/**
 * PostgreSQL persistence for unified executions (DAE F11, #24688).
 *
 * Same convention as securityGrantRepository.js / pageInventoryRepository.js:
 * trusted tenant context (RLS set_config on every borrowed client), all
 * queries parameterized, append-only children history on the parent JSON
 * (children/targets updated as whole documents — last writer wins on the
 * parent row, guarded by status transitions).
 */
function trustTenant({ organizationId, projectId }) {
	if (!organizationId || !projectId) throw new TypeError('Unified executions require a trusted tenant context.');
	return { organizationId: String(organizationId).toLowerCase(), projectId: String(projectId).toLowerCase() };
}

const EXECUTION_STATUSES = Object.freeze(['pending', 'running', 'passed', 'failed', 'blocked', 'cancelled', 'skipped', 'error']);
const MODES = Object.freeze(['qa', 'sqa', 'founder']);

const rowToExecution = row => row && {
	id: row.id,
	status: row.status,
	modes: Array.isArray(row.modes) ? [...row.modes] : [],
	targets: row.targets ?? [],
	children: row.children ?? [],
	options: row.options ?? {},
	consolidatedReport: row.consolidated_report ?? null,
	timeline: row.timeline ?? null,
	durationMs: row.duration_ms == null ? null : Number(row.duration_ms),
	createdBy: row.created_by ?? null,
	createdAt: row.created_at?.toISOString?.() ?? row.created_at ?? null,
	updatedAt: row.updated_at?.toISOString?.() ?? row.updated_at ?? null
};

export function createPostgresUnifiedExecutionRepository({ pool, tenantContext } = {}) {
	if (!pool || typeof pool.connect !== 'function') throw new TypeError('A PostgreSQL pool with connect() is required.');
	const tenant = trustTenant(tenantContext);

	async function withClient(work) {
		const client = await pool.connect();
		try {
			await client.query(
				"SELECT set_config('qase.organization_id', $1, true), set_config('qase.project_id', $2, true)",
				[tenant.organizationId, tenant.projectId]
			);
			return await work(client);
		} finally {
			client.release();
		}
	}

	/** Create a parent execution. modes validated against the engine set. */
	async function create({ id, modes, targets = [], options = {}, createdBy = null }) {
		const modeList = Array.isArray(modes) ? [...new Set(modes.map(String))] : [];
		if (!modeList.length || modeList.some(mode => !MODES.includes(mode))) throw new TypeError(`modes must be a non-empty subset of ${MODES.join(', ')}.`);
		if (!id || typeof id !== 'string') throw new TypeError('id is required.');
		if (!Array.isArray(targets) || !targets.every(t => t && typeof t.siteOrigin === 'string')) throw new TypeError('targets must be [{ siteOrigin, url }].');
		return withClient(async (client) => {
			const result = await client.query(`
				INSERT INTO unified_executions (id, organization_id, project_id, created_by, modes, targets, options)
				VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb)
				RETURNING *`,
				[id, tenant.organizationId, tenant.projectId, createdBy,
					modeList, JSON.stringify(targets), JSON.stringify(options)]);
			return rowToExecution(result.rows[0]);
		});
	}

	async function get(id) {
		return withClient(async (client) => {
			const result = await client.query(`
				SELECT * FROM unified_executions WHERE organization_id = $1 AND project_id = $2 AND id = $3`,
				[tenant.organizationId, tenant.projectId, String(id)]);
			return result.rows.length ? rowToExecution(result.rows[0]) : null;
		});
	}

	async function list({ limit = 100 } = {}) {
		return withClient(async (client) => {
			const result = await client.query(`
				SELECT * FROM unified_executions WHERE organization_id = $1 AND project_id = $2
				ORDER BY created_at DESC LIMIT $3`,
				[tenant.organizationId, tenant.projectId, Math.max(1, Math.min(500, Math.floor(Number(limit) || 100)))]);
			return result.rows.map(rowToExecution);
		});
	}

	/** Update status (8-ladder transitions). Returns the updated row or null.
	 * DAE #24693: optional `timeline` — the staged-timeline document
	 * (buildStagedTimeline shape) persisted as a whole JSON value. */
	async function setStatus({ id, status, durationMs = null, consolidatedReport = undefined, targets = undefined, timeline = undefined }) {
		if (!EXECUTION_STATUSES.includes(status)) throw new TypeError(`Unknown execution status '${String(status)}'.`);
		if (timeline !== undefined && !isValidTimeline(timeline)) throw new TypeError('timeline must be a staged-timeline document (kind, version, sites[] with stages[]).');
		return withClient(async (client) => {
			const params = [tenant.organizationId, tenant.projectId, String(id), status];
			const sets = ['status = $4', 'updated_at = now()'];
			if (durationMs != null) { params.push(Math.max(0, Math.floor(Number(durationMs)))); sets.push(`duration_ms = $${params.length}`); }
			if (consolidatedReport !== undefined) { params.push(JSON.stringify(consolidatedReport)); sets.push(`consolidated_report = $${params.length}::jsonb`); }
			if (targets !== undefined) {
				if (!Array.isArray(targets) || !targets.every(t => t && typeof t.siteOrigin === 'string')) {
					throw new TypeError('targets must be [{ siteOrigin, url, status }].');
				}
				params.push(JSON.stringify(targets)); sets.push(`targets = $${params.length}::jsonb`);
			}
			// DAE #24693: staged timeline — whole-document JSON update.
			if (timeline !== undefined) { params.push(JSON.stringify(timeline)); sets.push(`timeline = $${params.length}::jsonb`); }
			const result = await client.query(`
				UPDATE unified_executions SET ${sets.join(', ')}
				WHERE organization_id = $1 AND project_id = $2 AND id = $3
				RETURNING *`, params);
			return result.rows.length ? rowToExecution(result.rows[0]) : null;
		});
	}

	/**
	 * Append child run references (mode, runId, siteOrigin) and refresh the
	 * children's statuses from a provided snapshot. Children are keyed by
	 * (mode, runId) — a re-record updates the same child, never duplicates.
	 */
	async function recordChildren({ id, children }) {
		if (!Array.isArray(children) || !children.every(child => child && typeof child.runId === 'string' && MODES.includes(child.mode))) {
			throw new TypeError('children must be [{ mode, runId, siteOrigin?, status? }] with mode in qa|sqa|founder.');
		}
		return withClient(async (client) => {
			const current = await client.query(`
				SELECT children FROM unified_executions WHERE organization_id = $1 AND project_id = $2 AND id = $3 FOR UPDATE`,
				[tenant.organizationId, tenant.projectId, String(id)]);
			if (!current.rows.length) return null;
			const existing = current.rows[0].children ?? [];
			const keyOf = child => `${child.mode}:${child.runId}`;
			const byKey = new Map(existing.map(child => [keyOf(child), { ...child }]));
			for (const child of children) {
				byKey.set(keyOf(child), { ...(byKey.get(keyOf(child)) ?? {}), ...child });
			}
			const merged = [...byKey.values()];
			const result = await client.query(`
				UPDATE unified_executions SET children = $4::jsonb, updated_at = now()
				WHERE organization_id = $1 AND project_id = $2 AND id = $3
				RETURNING *`,
				[tenant.organizationId, tenant.projectId, String(id), JSON.stringify(merged)]);
			return result.rows.length ? rowToExecution(result.rows[0]) : null;
		});
	}

	return { create, get, list, setStatus, recordChildren, EXECUTION_STATUSES, MODES };
}

/**
 * DAE #24693: staged-timeline document validation (buildStagedTimeline
 * shape). Structural only — statuses/content stay the controller's
 * honesty contract, not this store's job.
 */
function isValidTimeline(timeline) {
	if (!timeline || typeof timeline !== 'object' || Array.isArray(timeline)) return false;
	if (timeline.kind !== 'staged-timeline') return false;
	if (!Number.isInteger(timeline.version) || timeline.version < 1) return false;
	if (!Array.isArray(timeline.sites)) return false;
	return timeline.sites.every(site => site && typeof site === 'object'
		&& typeof site.siteOrigin === 'string'
		&& Array.isArray(site.stages)
		&& site.stages.every(stage => stage && typeof stage === 'object'
			&& typeof stage.mode === 'string'
			&& typeof stage.status === 'string'));
}
