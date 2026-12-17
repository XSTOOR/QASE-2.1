/**
 * DAE F7 (#24626): PostgreSQL repository for versioned QA recordings and
 * their replay executions. Follows the auditRepository / pageInventoryRepository
 * pattern: frozen trusted tenant context, RLS via set_config on every
 * borrowed client, fully parameterized queries, no dynamic SQL.
 *
 * Versioning contract: a recording row is IMMUTABLE once written. A new
 * capture under the same (project, site_origin, label) allocates the next
 * version number; earlier versions are never updated or deleted by this
 * repository. Replay executions are separate rows referencing a version.
 */
const clampText = (value, max) => value == null ? null : String(value).slice(0, max);

const RECORDING_STATUSES = Object.freeze(['not_started', 'in_progress', 'passed', 'failed', 'blocked', 'skipped', 'inconclusive', 'requires_revalidation']);
const VERDICTS = Object.freeze(['valid', 'minor', 'major']);

const ensureTenant = (tenant) => {
	if (!tenant || typeof tenant !== 'object') throw new Error('recordings repository requires a trusted tenant context');
	if (!tenant.organizationId || !tenant.projectId) throw new Error('recordings repository tenant context misses organization/project');
};

export function createPostgresRecordingRepository({ pool, tenantContext }) {
	if (!pool || typeof pool.connect !== 'function') throw new Error('recordings repository requires a PostgreSQL pool');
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

	/** Insert a NEW recording version (never overwrite). */
	async function createRecording({ siteOrigin, label, steps, engine, device, testPlanVersion, evidenceRefs = [], sourceRunId, status = 'not_started' }) {
		if (!siteOrigin || !label) throw new Error('siteOrigin and label are required');
		if (!Array.isArray(steps) || steps.length === 0) throw new Error('steps must be a non-empty array');
		if (!RECORDING_STATUSES.includes(status)) throw new Error(`invalid recording status: ${status}`);
		return withClient(async (client) => {
			// Next version under the same (project, site, label) — allocated inside
			// the insert so concurrent captures can never reuse a version number.
			const result = await client.query(`
				INSERT INTO qa_recordings
					(organization_id, project_id, site_origin, label, version,
					 steps, engine, device, test_plan_version, evidence_refs,
					 source_run_id, status)
				VALUES ($1, $2, $3, $4,
					COALESCE((
						SELECT max(version) + 1 FROM qa_recordings
						WHERE organization_id = $1 AND project_id = $2
							AND site_origin = $3 AND label = $4
					), 1),
					$5::jsonb, $6, $7, $8, $9::jsonb, $10, $11)
				RETURNING *`,
				[tenant.organizationId, tenant.projectId, clamp(siteOrigin, 300), clamp(label, 200),
					JSON.stringify(steps), clamp(engine, 40), clamp(device, 40), clamp(testPlanVersion, 80),
					JSON.stringify(evidenceRefs ?? []), clamp(sourceRunId, 80), status]);
			return result.rows[0] ?? null;
		});
	}

	/** Latest version of every recording (the active replay targets). */
	async function listRecordings({ siteOrigin, limit = 100 } = {}) {
		return withClient(async (client) => {
			const result = await client.query(`
				SELECT r.* FROM qa_recordings r
				JOIN (
					SELECT site_origin, label, max(version) AS version
					FROM qa_recordings
					WHERE organization_id = $1 AND project_id = $2
						AND ($3::text IS NULL OR site_origin = $3)
					GROUP BY site_origin, label
				) latest
					ON r.site_origin = latest.site_origin AND r.label = latest.label AND r.version = latest.version
				WHERE r.organization_id = $1 AND r.project_id = $2
				ORDER BY r.updated_at DESC
				LIMIT $4`,
				[tenant.organizationId, tenant.projectId, siteOrigin ?? null, Math.min(Number(limit) || 100, 500)]);
			return result.rows;
		});
	}

	async function getRecording(id) {
		return withClient(async (client) => {
			const result = await client.query(
				'SELECT * FROM qa_recordings WHERE organization_id = $1 AND project_id = $2 AND id = $3',
				[tenant.organizationId, tenant.projectId, Number(id)]);
			return result.rows[0] ?? null;
		});
	}

	/** Version history for one recording stream — never overwritten. */
	async function getRecordingHistory({ siteOrigin, label }) {
		return withClient(async (client) => {
			const result = await client.query(`
				SELECT * FROM qa_recordings
				WHERE organization_id = $1 AND project_id = $2 AND site_origin = $3 AND label = $4
				ORDER BY version ASC`,
				[tenant.organizationId, tenant.projectId, clamp(siteOrigin, 300), clamp(label, 200)]);
			return result.rows;
		});
	}

	/**
	 * Status-only update (replay outcome). The steps snapshot itself is
	 * immutable; only status/last-execution linkage may change.
	 */
	async function updateRecordingStatus({ id, status, lastExecutionId = null }) {
		if (!RECORDING_STATUSES.includes(status)) throw new Error(`invalid recording status: ${status}`);
		return withClient(async (client) => {
			const result = await client.query(`
				UPDATE qa_recordings SET status = $4, last_execution_id = $5, updated_at = now()
				WHERE organization_id = $1 AND project_id = $2 AND id = $3
				RETURNING *`,
				[tenant.organizationId, tenant.projectId, Number(id), status, lastExecutionId === null ? null : Number(lastExecutionId)]);
			return result.rows[0] ?? null;
		});
	}

	/** Record one replay execution (verdict + step repairs + evidence). */
	async function recordExecution({ recordingId, verdict, status = 'in_progress', stepRepairs = [], evidenceRefs = [], approvalRequested = false, detail = null, finished = false }) {
		if (!VERDICTS.includes(verdict)) throw new Error(`invalid replay verdict: ${verdict}`);
		if (!RECORDING_STATUSES.includes(status)) throw new Error(`invalid execution status: ${status}`);
		return withClient(async (client) => {
			const result = await client.query(`
				INSERT INTO qa_recording_executions
					(organization_id, project_id, recording_id, verdict,
					 step_repairs, status, evidence_refs, approval_requested,
					 detail, started_at, finished_at)
				VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7::jsonb, $8, $9, now(), CASE WHEN $10 THEN now() ELSE NULL END)
				RETURNING *`,
				[tenant.organizationId, tenant.projectId, Number(recordingId), verdict,
					JSON.stringify(stepRepairs ?? []), status, JSON.stringify(evidenceRefs ?? []),
					Boolean(approvalRequested), clamp(detail, 1000), Boolean(finished)]);
			return result.rows[0] ?? null;
		});
	}

	/** Update an execution row (status/detail/evidence; repairs are immutable). */
	async function updateExecution(id, { status, detail = undefined, evidenceRefs = undefined, finished = false }) {
		if (status && !RECORDING_STATUSES.includes(status)) throw new Error(`invalid execution status: ${status}`);
		return withClient(async (client) => {
			const result = await client.query(`
				UPDATE qa_recording_executions SET
					status = COALESCE($4, status),
					detail = COALESCE($5, detail),
					evidence_refs = COALESCE($6::jsonb, evidence_refs),
					finished_at = CASE WHEN $7 THEN now() ELSE finished_at END
				WHERE organization_id = $1 AND project_id = $2 AND id = $3
				RETURNING *`,
				[tenant.organizationId, tenant.projectId, Number(id),
					status ?? null, detail === undefined ? null : clamp(detail, 1000),
					evidenceRefs === undefined ? null : JSON.stringify(evidenceRefs), Boolean(finished)]);
			return result.rows[0] ?? null;
		});
	}

	async function listExecutions(recordingId, { limit = 20 } = {}) {
		return withClient(async (client) => {
			const result = await client.query(`
				SELECT * FROM qa_recording_executions
				WHERE organization_id = $1 AND project_id = $2 AND recording_id = $3
				ORDER BY started_at DESC LIMIT $4`,
				[tenant.organizationId, tenant.projectId, Number(recordingId), Math.min(Number(limit) || 20, 100)]);
			return result.rows;
		});
	}

	return Object.freeze({
		createRecording, listRecordings, getRecording, getRecordingHistory,
		updateRecordingStatus, recordExecution, updateExecution, listExecutions,
		RECORDING_STATUSES, VERDICTS
	});
}
