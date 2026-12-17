/**
 * PostgreSQL Edge-orchestration repository (migration 084, Prompt A · O5,
 * ticket #24974).
 *
 * Contract:
 *  - create(execution)          INSERT one edge_orchestrations row on start.
 *  - update(executionId, patch) UPDATE progress (overallState, moduleStates,
 *                               endedAt, durationMs, reportAvailable, issues,
 *                               interruptedNote). Never deletes; never
 *                               fabricates a terminal state.
 *  - read(executionId)          full row (module_states parsed).
 *  - listForRun(runId, {limit}) newest-first bounded history for a run.
 *  - listRecent({limit})        newest-first bounded global history.
 *  - appendEvent(...)           INSERT-only progress event.
 *  - readEvents(executionId, {limit}) newest-first bounded events.
 *
 * Local store modes never construct this repository; the orchestration
 * service then answers 503 honestly on persistence-backed routes (never
 * fake rows).
 */

const MAX_EVENT_LIMIT = 500;
const DEFAULT_EVENT_LIMIT = 100;
const MAX_LIST_LIMIT = 200;
const DEFAULT_LIST_LIMIT = 50;

function boundedLimit(raw, fallback, max) {
	const n = Number(raw);
	if (!Number.isFinite(n) || n <= 0) return fallback;
	return Math.min(max, Math.floor(n));
}

function jsonOrNull(value) {
	return value === undefined || value === null ? null : JSON.stringify(value);
}

export function createPostgresEdgeOrchestrationRepository(pool) {

	const withClient = async (fn) => {
		const client = await pool.connect();
		try {
			return await fn(client);
		} finally {
			client.release();
		}
	};

	async function create(execution) {
		const row = {
			executionId: execution.executionId,
			runId: execution.runId,
			projectId: execution.projectId ?? null,
			requestedBy: execution.requestedBy ?? null,
			browser: 'edge',
			edgeVersion: execution.edgeVersion ?? null,
			mode: execution.mode ?? 'hybrid',
			selectedModules: execution.selectedModules ?? [],
			plan: execution.plan ?? null,
			moduleStates: execution.moduleStates ?? {},
			overallState: execution.overallState ?? 'created',
			reportAvailable: execution.reportAvailable === true,
			issues: execution.issues ?? [],
		};
		return withClient(async (client) => {
			const result = await client.query(
				`INSERT INTO edge_orchestrations
					(execution_id, run_id, project_id, requested_by, browser, edge_version, mode,
					 selected_modules, plan, module_states, overall_state, report_available, issues)
				 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
				 ON CONFLICT (execution_id) DO NOTHING
				 RETURNING execution_id`,
				[
					row.executionId, row.runId, row.projectId, row.requestedBy, row.browser,
					row.edgeVersion, row.mode, jsonOrNull(row.selectedModules), jsonOrNull(row.plan),
					jsonOrNull(row.moduleStates), row.overallState, row.reportAvailable, jsonOrNull(row.issues),
				]
			);
			return result.rows[0] ? { created: true, executionId: row.executionId } : { created: false, executionId: row.executionId, reason: 'duplicate' };
		});
	}

	async function update(executionId, patch = {}) {
		return withClient(async (client) => {
			const result = await client.query(
				`UPDATE edge_orchestrations SET
					overall_state = COALESCE($2, overall_state),
					module_states = COALESCE($3, module_states),
					plan = COALESCE($4, plan),
					ended_at = COALESCE($5, ended_at),
					duration_ms = COALESCE($6, duration_ms),
					report_available = COALESCE($7, report_available),
					issues = COALESCE($8, issues),
					edge_version = COALESCE($9, edge_version),
					interrupted_note = COALESCE($10, interrupted_note),
					updated_at = CURRENT_TIMESTAMP
				 WHERE execution_id = $1
				 RETURNING execution_id, overall_state`,
				[
					executionId,
					patch.overallState ?? null,
					jsonOrNull(patch.moduleStates),
					jsonOrNull(patch.plan),
					patch.endedAt ?? null,
					patch.durationMs ?? null,
					patch.reportAvailable === undefined ? null : (patch.reportAvailable === true),
					jsonOrNull(patch.issues),
					patch.edgeVersion ?? null,
					patch.interruptedNote ?? null,
				]
			);
			return result.rows[0] ? { updated: true } : { updated: false };
		});
	}

	function mapRow(row) {
		if (!row) return null;
		return {
			executionId: row.execution_id,
			runId: row.run_id,
			projectId: row.project_id,
			requestedBy: row.requested_by,
			browser: row.browser,
			edgeVersion: row.edge_version,
			mode: row.mode,
			selectedModules: row.selected_modules ?? [],
			plan: row.plan ?? null,
			moduleStates: row.module_states ?? {},
			overallState: row.overall_state,
			startedAt: row.started_at instanceof Date ? row.started_at.toISOString() : row.started_at,
			endedAt: row.ended_at instanceof Date ? row.ended_at.toISOString() : row.ended_at,
			durationMs: row.duration_ms,
			reportAvailable: row.report_available === true,
			issues: row.issues ?? [],
			interruptedNote: row.interrupted_note ?? null,
			createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
			updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
		};
	}

	async function read(executionId) {
		return withClient(async (client) => {
			const result = await client.query(
				`SELECT * FROM edge_orchestrations WHERE execution_id = $1`,
				[executionId]
			);
			return mapRow(result.rows[0] ?? null);
		});
	}

	async function listForRun(runId, { limit } = {}) {
		const bound = boundedLimit(limit, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT);
		return withClient(async (client) => {
			const result = await client.query(
				`SELECT * FROM edge_orchestrations WHERE run_id = $1
				 ORDER BY started_at DESC LIMIT $2`,
				[runId, bound]
			);
			return result.rows.map(mapRow);
		});
	}

	async function listRecent({ limit } = {}) {
		const bound = boundedLimit(limit, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT);
		return withClient(async (client) => {
			const result = await client.query(
				`SELECT * FROM edge_orchestrations ORDER BY started_at DESC LIMIT $1`,
				[bound]
			);
			return result.rows.map(mapRow);
		});
	}

	async function appendEvent({ executionId, moduleId = null, state, detail = null, at }) {
		return withClient(async (client) => {
			const result = await client.query(
				`INSERT INTO edge_orchestration_events
					(execution_id, module_id, state, detail, at)
				 VALUES ($1, $2, $3, $4, COALESCE($5, CURRENT_TIMESTAMP))
				 RETURNING id`,
				[executionId, moduleId, state, jsonOrNull(detail), at ?? null]
			);
			return { id: result.rows[0]?.id ?? null };
		});
	}

	async function readEvents(executionId, { limit } = {}) {
		const bound = boundedLimit(limit, DEFAULT_EVENT_LIMIT, MAX_EVENT_LIMIT);
		return withClient(async (client) => {
			const result = await client.query(
				`SELECT id, execution_id, module_id, state, detail, at
				 FROM edge_orchestration_events
				 WHERE execution_id = $1
				 ORDER BY at DESC, id DESC LIMIT $2`,
				[executionId, bound]
			);
			return result.rows.map(row => ({
				id: Number(row.id),
				executionId: row.execution_id,
				moduleId: row.module_id ?? null,
				state: row.state,
				detail: row.detail ?? null,
				at: row.at instanceof Date ? row.at.toISOString() : row.at,
			}));
		});
	}

	return {
		create,
		update,
		read,
		listForRun,
		listRecent,
		appendEvent,
		readEvents,
	};
}
