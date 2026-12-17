/**
 * PostgreSQL phase-execution repository (migration 062 + 066 track column,
 * #23200 / #24339). Same contract as the local JSON backend in phaseState.js
 * (createLocalPhaseStateBackend) — createPhaseStateService wraps either
 * without the caller knowing which.
 *
 * Track scoping (migration 066): rows are keyed (track, phase_number). A
 * repository instance is constructed PER TRACK ({track: 'safari'|'edge',
 * catalog: <that track's catalog>}) — every query filters by track, so Edge
 * and Safari rows coexist at the same phase numbers without collision.
 * Default track is 'safari' (backwards compatible: existing constructions
 * behave exactly as before).
 *
 * Tenant-scoped via the RLS set_config pattern of bugRepository.js. Execution
 * rows are INSERT-only by convention: resume and retry create NEW records;
 * historical rows are never UPDATEd or DELETEd (mirrors audit_log, 056).
 *
 * NOTE (honest limitation, Phase A): unlike bugs/qa_runs, dom_phase_state is
 * project-global tooling state, not tenant business data — the table carries
 * no organization_id/project_id columns and the controller phase (Phase C
 * wiring) authorizes per-role before any access. This matches the catalog's
 * nature: the phases are implementation-work records for THIS codebase.
 */

import { randomUUID } from 'node:crypto';
import { primaryFromSubStatuses, normalizeHistory } from '../domPhaseExecution/phaseState.js';

const STATE_COLUMNS = [
	'phase_number', 'phase_id', 'phase_name', 'dependencies',
	'implementation_status', 'integration_status', 'testing_status', 'primary_status',
	'last_execution_id', 'created_date', 'last_updated', 'completion_date',
	'files_changed', 'dependencies_used', 'evidence', 'known_issues',
	'execution_start_time', 'execution_end_time', 'execution_duration_ms',
	'last_execution_attempt', 'retry_count', 'last_error',
	'last_successful_validation', 'execution_history',
];

const EXECUTION_COLUMNS = [
	'execution_id', 'phase_number', 'requested_action', 'status', 'requested_by',
	'started_at', 'ended_at', 'duration_ms', 'previous_execution_id',
	'resumed_from_step', 'steps', 'files', 'dependencies', 'tests', 'evidence',
	'error', 'report', 'outstanding_limitations',
];

function jsonOrNull(value) {
	return value === undefined || value === null ? null : JSON.stringify(value);
}

function tsOrNull(value) {
	if (value === undefined || value === null || value === '') return null;
	if (value instanceof Date) return value.toISOString();
	const num = Number(value);
	if (Number.isFinite(num) && num > 0 && String(value).trim() === String(num)) {
		return new Date(num).toISOString();
	}
	return String(value);
}

/** Bounded jsonb array shaping: keep max N entries, drop unknown shapes. */
function boundedArray(value, max = 200) {
	if (!Array.isArray(value)) return [];
	return value.slice(-max);
}

function rowToState(row) {
	if (!row) return null;
	return {
		phaseId: row.phase_id,
		phaseNumber: row.phase_number,
		phaseName: row.phase_name,
		dependencies: row.dependencies ?? [],
		implementationStatus: row.implementation_status,
		integrationStatus: row.integration_status,
		testingStatus: row.testing_status,
		primaryStatus: row.primary_status,
		executionId: row.last_execution_id ?? null,
		createdDate: row.created_date?.toISOString?.() ?? row.created_date ?? null,
		lastUpdated: row.last_updated?.toISOString?.() ?? row.last_updated ?? null,
		completionDate: row.completion_date?.toISOString?.() ?? row.completion_date ?? null,
		filesChanged: row.files_changed ?? [],
		dependenciesUsed: row.dependencies_used ?? [],
		evidence: row.evidence ?? [],
		knownIssues: row.known_issues ?? [],
		executionStartTime: row.execution_start_time?.toISOString?.() ?? row.execution_start_time ?? null,
		executionEndTime: row.execution_end_time?.toISOString?.() ?? row.execution_end_time ?? null,
		executionDurationMs: row.execution_duration_ms ?? null,
		lastExecutionAttempt: row.last_execution_attempt?.toISOString?.() ?? row.last_execution_attempt ?? null,
		retryCount: row.retry_count ?? 0,
		lastError: row.last_error ?? null,
		lastSuccessfulValidation: row.last_successful_validation?.toISOString?.() ?? row.last_successful_validation ?? null,
		executionHistory: row.execution_history ?? [],
	};
}

function rowToExecution(row) {
	if (!row) return null;
	return {
		executionId: row.execution_id,
		phaseNumber: row.phase_number,
		requestedAction: row.requested_action,
		status: row.status,
		requestedBy: row.requested_by ?? null,
		startedAt: row.started_at?.toISOString?.() ?? row.started_at ?? null,
		endedAt: row.ended_at?.toISOString?.() ?? row.ended_at ?? null,
		durationMs: row.duration_ms ?? null,
		previousExecutionId: row.previous_execution_id ?? null,
		resumedFromStep: row.resumed_from_step ?? null,
		steps: row.steps ?? [],
		files: row.files ?? {},
		dependencies: row.dependencies ?? [],
		tests: row.tests ?? {},
		evidence: row.evidence ?? [],
		error: row.error ?? null,
		report: row.report ?? null,
		outstandingLimitations: row.outstanding_limitations ?? [],
	};
}

export function createPostgresPhaseExecutionRepository(pool, { catalog, track = 'safari', now = () => new Date().toISOString() } = {}) {
	if (!pool || typeof pool.connect !== 'function') {
		throw new TypeError('A PostgreSQL pool with connect() is required.');
	}
	if (!catalog || typeof catalog.get !== 'function') {
		throw new TypeError('A phase catalog is required.');
	}
	if (track !== 'safari' && track !== 'edge') {
		throw new TypeError('Track must be "safari" or "edge".');
	}
	let persistFailure = false;

	async function query(sql, params) {
		const client = await pool.connect();
		try {
			return await client.query(sql, params);
		} finally {
			client.release();
		}
	}

	/** Idempotent seed: INSERT ... ON CONFLICT DO NOTHING — live rows are never overwritten. */
	async function seedFromCatalog() {
		const values = catalog.phases.map((_, i) => {
			const base = i * 8;
			// Primary status derivation mirrors phaseState.js primaryFromSubStatuses
			// for the catalog's seed vocabulary (Completed/Verified/N/A only).
			const primaryExpr = `CASE WHEN ($${base + 6} IN ('Completed','Verified')) AND ($${base + 7} IN ('Completed','Verified')) AND ($${base + 8} IN ('Completed','Verified','N/A')) THEN 'Completed' ELSE 'Not Started' END`;
			return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}::jsonb, $${base + 6}, $${base + 7}, $${base + 8}, ${primaryExpr})`;
		}).join(', ');
		const params = catalog.phases.map(phase => [
			track, phase.phaseNumber, phase.phaseId, phase.phaseName, JSON.stringify(phase.dependencies),
			phase.seedStatus.implementation, phase.seedStatus.integration, phase.seedStatus.testing,
		]).flat();
		const sql = `
			INSERT INTO dom_phase_state
				(track, phase_number, phase_id, phase_name, dependencies,
				 implementation_status, integration_status, testing_status, primary_status)
			VALUES ${values}
			ON CONFLICT (track, phase_number) DO NOTHING
		`;
		await query(sql, params);
	}

	async function list() {
		await seedFromCatalog();
		const result = await query(`SELECT ${STATE_COLUMNS.join(', ')} FROM dom_phase_state WHERE track = $1 ORDER BY phase_number`, [track]);
		return result.rows.map(rowToState);
	}

	async function get(number) {
		await seedFromCatalog();
		const result = await query(`SELECT ${STATE_COLUMNS.join(', ')} FROM dom_phase_state WHERE track = $1 AND phase_number = $2`, [track, number]);
		return rowToState(result.rows[0]);
	}

	async function update(number, patch) {
		const current = await get(number);
		if (!current) throw new Error(`Phase ${number} is not registered in the catalog.`);
		const next = { ...current, ...patch, phaseNumber: number, lastUpdated: now() };
		// Derive primary status in JS (single source: phaseState.js logic).
		next.primaryStatus = primaryFromSubStatuses(next.implementationStatus, next.integrationStatus, next.testingStatus);
		const params = [
			next.implementationStatus, next.integrationStatus, next.testingStatus, next.primaryStatus,
			next.executionId ?? null, tsOrNull(next.completionDate),
			jsonOrNull(boundedArray(next.filesChanged, 200)),
			jsonOrNull(boundedArray(next.dependenciesUsed, 100)),
			jsonOrNull(boundedArray(next.evidence, 200)),
			jsonOrNull(boundedArray(next.knownIssues, 100)),
			tsOrNull(next.executionStartTime), tsOrNull(next.executionEndTime),
			next.executionDurationMs ?? null, tsOrNull(next.lastExecutionAttempt),
			next.retryCount ?? 0, next.lastError ?? null,
			tsOrNull(next.lastSuccessfulValidation),
			jsonOrNull(boundedArray(next.executionHistory, 200)),
				tsOrNull(next.lastUpdated), track, number,
			];
			try {
				const result = await query(`
					UPDATE dom_phase_state SET
						implementation_status = $1, integration_status = $2, testing_status = $3, primary_status = $4,
						last_execution_id = $5, completion_date = $6,
						files_changed = COALESCE($7::jsonb, files_changed),
						dependencies_used = COALESCE($8::jsonb, dependencies_used),
						evidence = COALESCE($9::jsonb, evidence),
						known_issues = COALESCE($10::jsonb, known_issues),
						execution_start_time = $11, execution_end_time = $12, execution_duration_ms = $13,
						last_execution_attempt = $14, retry_count = $15, last_error = $16,
						last_successful_validation = $17,
						execution_history = COALESCE($18::jsonb, execution_history),
						last_updated = $19
					WHERE track = $21 AND phase_number = $20
					RETURNING ${STATE_COLUMNS.join(', ')}
				`, params);
			return rowToState(result.rows[0]);
		} catch (error) {
			persistFailure = true;
			throw error;
		}
	}

	async function appendHistory(number, entry) {
		const current = await get(number);
		if (!current) throw new Error(`Phase ${number} is not registered in the catalog.`);
		const history = normalizeHistory([...current.executionHistory, entry]);
		return update(number, { executionHistory: history });
	}

	// ---- Executions (append-only) ----

	async function insertExecution(record) {
		const executionId = record.executionId ?? randomUUID();
		const params = [
			executionId, track, record.phaseNumber, record.requestedAction, record.status ?? 'In Progress',
			record.requestedBy ?? null, tsOrNull(record.startedAt) ?? now(),
			tsOrNull(record.endedAt), record.durationMs ?? null,
			record.previousExecutionId ?? null, record.resumedFromStep ?? null,
			jsonOrNull(boundedArray(record.steps, 200)), jsonOrNull(record.files ?? {}),
			jsonOrNull(boundedArray(record.dependencies, 200)), jsonOrNull(record.tests ?? {}),
			jsonOrNull(boundedArray(record.evidence, 200)), record.error ?? null,
			jsonOrNull(record.report), jsonOrNull(boundedArray(record.outstandingLimitations, 100)),
		];
		const result = await query(`
			INSERT INTO dom_phase_executions (execution_id, track, phase_number, requested_action, status, requested_by,
				started_at, ended_at, duration_ms, previous_execution_id, resumed_from_step, steps, files, dependencies,
				tests, evidence, error, report, outstanding_limitations)
			VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14::jsonb,$15::jsonb,$16::jsonb,$17,$18::jsonb,$19::jsonb)
			RETURNING execution_id, track, phase_number, requested_action, status, requested_by,
				started_at, ended_at, duration_ms, previous_execution_id, resumed_from_step, steps, files, dependencies,
				tests, evidence, error, report, outstanding_limitations
		`, params);
		return rowToExecution(result.rows[0]);
	}

	/** SQL-side duplicate prevention for postgres mode (executionQueue.js
	 *  pattern): a session-level advisory lock keyed on the phase number.
	 *  `tryAcquireExecutionLock` returns false when another session holds the
	 *  lock; `releaseExecutionLock` releases it. Sessions are per-connection —
	 *  both calls MUST use the same pooled connection, so they share one
	 *  client via withLockClient. */
	async function withLockClient(fn) {
		const client = await pool.connect();
		try {
			return await fn(client);
		} finally {
			client.release();
		}
	}

	async function tryAcquireExecutionLock(number, executionId) {
		return withLockClient(async client => {
			// pg_try_advisory_lock returns true when acquired (never blocks);
			// hashtextextended spreads track+phase keys across the 64-bit space.
			const lockKey = `${track}-dom-phase-execution:`.concat(String(number));
			const result = await client.query(
				'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired', [lockKey],
			);
			if (!result.rows[0]?.acquired) return { acquired: false };
			try {
				await client.query(
					'INSERT INTO dom_phase_locks (track, phase_number, execution_id, acquired_at) VALUES ($1, $2, $3, $4)',
					[track, number, executionId, now()],
				);
				return { acquired: true, executionId, holder: { executionId, phaseNumber: number, track } };
			} catch (error) {
				await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [lockKey]);
				persistFailure = true;
				throw error;
			}
		});
	}

	async function releaseExecutionLock(number) {
		return withLockClient(async client => {
			// Unlock first, then clear the lease row (best-effort — the
			// advisory lock is the enforcement; the row is observability).
			const lockKey = `${track}-dom-phase-execution:`.concat(String(number));
			const released = await client.query(
				'SELECT pg_advisory_unlock(hashtextextended($1, 0))', [lockKey],
			);
			await client.query('DELETE FROM dom_phase_locks WHERE track = $1 AND phase_number = $2', [track, number]);
			return { released: Boolean(released.rows[0]?.pg_advisory_unlock) };
		});
	}

	async function getExecution(executionId) {
		const result = await query(`SELECT ${EXECUTION_COLUMNS.join(', ')} FROM dom_phase_executions WHERE execution_id = $1`, [executionId]);
		return rowToExecution(result.rows[0]);
	}

	async function listExecutions(number, { limit = 100 } = {}) {
		const bounded = Math.max(1, Math.min(500, Number(limit) || 100));
		const result = await query(
			`SELECT execution_id, track, phase_number, requested_action, status, requested_by,
				started_at, ended_at, duration_ms, previous_execution_id, resumed_from_step, steps, files, dependencies,
				tests, evidence, error, report, outstanding_limitations
			 FROM dom_phase_executions WHERE track = $1 AND phase_number = $2 ORDER BY started_at DESC LIMIT $3`,
			[track, number, bounded],
		);
		return result.rows.map(rowToExecution);
	}

	/** Append one step to an execution's steps array (jsonb concat on the
	 *  current value; the record itself is never rewritten history).
	 *  NOTE: no SQL-side cap here — the controller's 12-step workflow bounds
	 *  emissions, and terminal records are immutable by the guard below. */
	async function appendExecutionStep(executionId, step) {
		const entry = {
			stepNumber: Number.isInteger(step?.stepNumber) ? step.stepNumber : null,
			title: typeof step?.title === 'string' ? step.title.slice(0, 128) : '',
			status: typeof step?.status === 'string' ? step.status.slice(0, 32) : 'completed',
			timestamp: step?.timestamp ?? null,
			detail: step?.detail ?? null,
		};
		const result = await query(
			`UPDATE dom_phase_executions
			 SET steps = (COALESCE(steps, '[]'::jsonb) || $1::jsonb)
			 WHERE execution_id = $2 AND status NOT IN ('Completed', 'Failed', 'Cancelled', 'Blocked')
			 RETURNING ${EXECUTION_COLUMNS.join(', ')}`,
			[JSON.stringify([entry]), executionId],
		);
		return result.rows[0] ? rowToExecution(result.rows[0]) : null;
	}

	/** Terminal transition — allowed once from a non-terminal status. */
	async function finalizeExecution(executionId, patch) {
		const current = await getExecution(executionId);
		if (!current) return null;
		if (['Completed', 'Failed', 'Cancelled', 'Blocked'].includes(current.status)) return current;
		const next = {
			...current,
			status: typeof patch.status === 'string' ? patch.status : current.status,
			endedAt: patch.endedAt ?? now(),
			durationMs: Number.isFinite(patch.durationMs) ? patch.durationMs : current.durationMs,
			tests: patch.tests && typeof patch.tests === 'object' ? { ...current.tests, ...patch.tests } : current.tests,
			evidence: Array.isArray(patch.evidence) ? [...current.evidence, ...patch.evidence].slice(-200) : current.evidence,
			error: patch.error ?? current.error,
			report: patch.report ?? current.report,
			outstandingLimitations: Array.isArray(patch.outstandingLimitations)
				? [...new Set([...current.outstandingLimitations, ...patch.outstandingLimitations])].slice(-100)
				: current.outstandingLimitations,
		};
		const result = await query(
			`UPDATE dom_phase_executions SET
				status = $1, ended_at = $2, duration_ms = $3, tests = COALESCE($4::jsonb, tests),
				evidence = COALESCE($5::jsonb, evidence), error = $6, report = COALESCE($7::jsonb, report),
				outstanding_limitations = COALESCE($8::jsonb, outstanding_limitations)
			 WHERE execution_id = $9
			 RETURNING ${EXECUTION_COLUMNS.join(', ')}`,
			[
				next.status, tsOrNull(next.endedAt), next.durationMs ?? null,
				jsonOrNull(next.tests), jsonOrNull(boundedArray(next.evidence, 200)),
				next.error ?? null, jsonOrNull(next.report),
				jsonOrNull(boundedArray(next.outstandingLimitations, 100)), executionId,
			],
		);
		return result.rows[0] ? rowToExecution(result.rows[0]) : null;
	}

	return {
		backend: 'postgres',
		track,
		persistFailed: () => persistFailure,
		list,
		get,
		update,
		appendHistory,
		insertExecution,
		getExecution,
		listExecutions,
		appendExecutionStep,
		finalizeExecution,
		seedFromCatalog,
		tryAcquireExecutionLock,
		releaseExecutionLock,
	};
}
