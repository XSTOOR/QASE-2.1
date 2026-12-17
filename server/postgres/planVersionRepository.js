/**
 * DAE Part 17 (#24689): PostgreSQL repository for versioned AI test plans.
 * Follows the recordingRepository (076) template: frozen trusted tenant
 * context, RLS via set_config on every borrowed client, fully
 * parameterized queries, no dynamic SQL.
 *
 * Versioning contract: a plan version row is IMMUTABLE once written. A new
 * snapshot for the same (project, site_origin, source_run_id) allocates the
 * next version number inside the INSERT; earlier versions are never updated
 * or deleted. The engine saves a snapshot at initial planning and at every
 * recorded plan revision (revisePlan returning a revision).
 */
const MAX_PLAN_BYTES = 1_000_000;
const clampText = (value, max) => value == null ? null : String(value).slice(0, max);
const RUN_MODES = Object.freeze(['qa', 'sqa', 'founder']);

const ensureTenant = (tenant) => {
	if (!tenant || typeof tenant !== 'object') throw new Error('plan versions repository requires a trusted tenant context');
	if (!tenant.organizationId || !tenant.projectId) throw new Error('plan versions repository tenant context misses organization/project');
};

export function createPostgresPlanVersionRepository({ pool, tenantContext }) {
	if (!pool || typeof pool.connect !== 'function') throw new Error('plan versions repository requires a PostgreSQL pool');
	ensureTenant(tenantContext);
	const tenant = Object.freeze({ organizationId: tenantContext.organizationId, projectId: tenantContext.projectId });
	const clamp = (value, max) => clampText(value, max);

	async function withClient(work) {
		const client = await pool.connect();
		try {
			await client.query("SELECT set_config('qase.organization_id', $1, true), set_config('qase.project_id', $2, true)", [tenant.organizationId, tenant.projectId]);
			return await work(client);
		} finally {
			client.release();
		}
	}

	/**
	 * Insert a NEW plan version (never overwrite). `plan` is the engine's
	 * plan object ({ scenarios, revisions, createdAt }); oversized evidence
	 * arrays are trimmed to the same 3-item cap hybridStorage uses, and a
	 * plan still over the byte budget is rejected before it reaches SQL.
	 */
	async function savePlanVersion({ siteOrigin, sourceRunId, runMode = 'qa', revision = 0, trigger = null, plan, planSummary = {} }) {
		if (!siteOrigin || !sourceRunId) throw new Error('siteOrigin and sourceRunId are required');
		if (!RUN_MODES.includes(runMode)) throw new Error(`invalid run mode: ${runMode}`);
		if (plan == null || typeof plan !== 'object' || Array.isArray(plan)) throw new Error('plan must be a plan object');
		if (!Number.isSafeInteger(revision) || revision < 0) throw new Error('revision must be a non-negative integer');
		const scenarioCount = Array.isArray(plan.scenarios) ? plan.scenarios.length : 0;
		// Same trim convention as hybridStorage: scenario evidence capped at 3.
		const snapshot = {
			...plan,
			scenarios: (plan.scenarios ?? []).map(item => ({ ...item, evidence: (item.evidence ?? []).slice(0, 3) }))
		};
		const serialized = JSON.stringify(snapshot);
		if (Buffer.byteLength(serialized) > MAX_PLAN_BYTES) throw new Error('AI test plan snapshot exceeds its durable storage budget.');
		return withClient(async (client) => {
			// Next version under the same (project, site, run) — allocated
			// inside the insert so concurrent saves never reuse a number.
			const result = await client.query(`
				INSERT INTO qa_plan_versions
					(organization_id, project_id, site_origin, source_run_id,
					 run_mode, version, revision, trigger, scenario_count,
					 plan, plan_summary)
				VALUES ($1, $2, $3, $4, $5,
					COALESCE((
						SELECT max(version) + 1 FROM qa_plan_versions
						WHERE organization_id = $1 AND project_id = $2
							AND site_origin = $3 AND source_run_id = $4
					), 1),
					$6, $7, $8, $9::jsonb, $10::jsonb)
				RETURNING *`,
				[tenant.organizationId, tenant.projectId, clamp(siteOrigin, 300), clamp(sourceRunId, 80),
					runMode, revision, clamp(trigger, 200), scenarioCount,
					serialized, JSON.stringify(planSummary ?? {})]);
			return result.rows[0] ?? null;
		});
	}

	/** All versions for the project (optionally one site), newest first. */
	async function listPlanVersions({ siteOrigin, limit = 100 } = {}) {
		return withClient(async (client) => {
			const result = await client.query(`
				SELECT * FROM qa_plan_versions
				WHERE organization_id = $1 AND project_id = $2
					AND ($3::text IS NULL OR site_origin = $3)
				ORDER BY created_at DESC, version DESC
				LIMIT $4`,
				[tenant.organizationId, tenant.projectId, siteOrigin ?? null, Math.min(Number(limit) || 100, 500)]);
			return result.rows;
		});
	}

	async function getPlanVersion(id) {
		return withClient(async (client) => {
			const result = await client.query(
				'SELECT * FROM qa_plan_versions WHERE organization_id = $1 AND project_id = $2 AND id = $3',
				[tenant.organizationId, tenant.projectId, Number(id)]);
			return result.rows[0] ?? null;
		});
	}

	/** Version history for one (site, run) stream — never overwritten. */
	async function getPlanVersionHistory({ siteOrigin, sourceRunId }) {
		return withClient(async (client) => {
			const result = await client.query(`
				SELECT * FROM qa_plan_versions
				WHERE organization_id = $1 AND project_id = $2 AND site_origin = $3 AND source_run_id = $4
				ORDER BY version ASC`,
				[tenant.organizationId, tenant.projectId, clamp(siteOrigin, 300), clamp(sourceRunId, 80)]);
			return result.rows;
		});
	}

	return Object.freeze({
		savePlanVersion, listPlanVersions, getPlanVersion, getPlanVersionHistory,
		RUN_MODES
	});
}
