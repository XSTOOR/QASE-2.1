/**
 * PostgreSQL per-case execution-history repository (migration 089, P13-5,
 * ticket #24993).
 *
 * Contract:
 *  - append(record)            INSERT-only append of a stamped execution row.
 *                              ON CONFLICT (execution_id) DO NOTHING so a
 *                              resumed run that replays the same (case, run)
 *                              execution never double-writes history.
 *  - listForCase(caseNumber)   newest-first bounded history for one case.
 *  - listForRun(runId)         newest-first bounded history for one run.
 *  - readRerunLineage(...)     the original↔rerun chain for an execution id
 *                              (walks rerun_of_execution_id backward).
 *  - countForCase(caseNumber)  history length (duplicate-prevention check).
 *
 * Rows carry the Table A mapped status (case_execution_status.js) plus the
 * RAW module status (14-value vocabulary) for traceability; generated ≠
 * executed is preserved by construction — only stamped executions become
 * rows (qa/testCaseExecution.js buildCaseExecutionRecord shape).
 */

const MAX_LIST_LIMIT = 200;
const DEFAULT_LIST_LIMIT = 50;

function boundedLimit(raw, fallback, max) {
	const n = Number(raw);
	if (!Number.isFinite(n) || n <= 0) return fallback;
	return Math.min(max, Math.floor(n));
}

function isoOrNull(value) {
	if (value === undefined || value === null) return null;
	return value instanceof Date ? value.toISOString() : String(value);
}

function mapRow(row) {
	if (!row) return null;
	return {
		id: row.id,
		caseNumber: row.case_number,
		executionId: row.execution_id,
		runId: row.run_id ?? null,
		executionStatus: row.execution_status,
		moduleStatus: row.module_status ?? null,
		source: row.source,
		detail: row.detail ?? null,
		expected: row.expected ?? null,
		actual: row.actual ?? null,
		error: row.error ?? null,
		browser: row.browser ?? null,
		browserVersion: row.browser_version ?? null,
		browserChannel: row.browser_channel ?? null,
		domModule: row.dom_module ?? null,
		os: row.os ?? null,
		url: row.url ?? null,
		findingsCount: row.findings_count ?? 0,
		fingerprint: row.fingerprint ?? null,
		rerunOfExecutionId: row.rerun_of_execution_id ?? null,
		executedAt: isoOrNull(row.executed_at),
		createdAt: isoOrNull(row.created_at),
	};
}

export function createPostgresCaseExecutionHistoryRepository(pool) {

	const withClient = async (fn) => {
		const client = await pool.connect();
		try {
			return await fn(client);
		} finally {
			client.release();
		}
	};

	async function append(record) {
		return withClient(async (client) => {
			const result = await client.query(
				`INSERT INTO test_case_executions
					(organization_id, project_id, case_number, execution_id, run_id,
					 execution_status, module_status, source, detail, expected, actual, error,
					 browser, browser_version, browser_channel, dom_module, os, url,
					 findings_count, fingerprint, rerun_of_execution_id)
				 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
					 $13, $14, $15, $16, $17, $18, $19, $20, $21)
				 ON CONFLICT (execution_id) DO NOTHING
				 RETURNING id`,
				[
					record.organizationId, record.projectId, record.caseNumber, record.executionId,
					record.runId ?? null,
					record.executionStatus, record.moduleStatus ?? null,
					record.source ?? 'qa-run', record.detail ?? null, record.expected ?? null,
					record.actual ?? null, record.error ?? null,
					record.browser ?? null, record.browserVersion ?? null,
					record.browserChannel ?? null, record.domModule ?? null,
					record.os ?? null, record.url ?? null,
					record.findingsCount ?? 0, record.fingerprint ?? null,
					record.rerunOfExecutionId ?? null,
				]
			);
			return result.rows[0]
				? { created: true, id: result.rows[0].id }
				: { created: false, reason: 'duplicate' };
		});
	}

	async function listForCase({ organizationId, projectId, caseNumber, limit } = {}) {
		const bound = boundedLimit(limit, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT);
		return withClient(async (client) => {
			const result = await client.query(
				`SELECT * FROM test_case_executions
				 WHERE organization_id = $1 AND project_id = $2 AND case_number = $3
				 ORDER BY executed_at DESC, id DESC LIMIT $4`,
				[organizationId, projectId, caseNumber, bound]
			);
			return result.rows.map(mapRow);
		});
	}

	async function listForRun({ organizationId, projectId, runId, limit } = {}) {
		const bound = boundedLimit(limit, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT);
		return withClient(async (client) => {
			const result = await client.query(
				`SELECT * FROM test_case_executions
				 WHERE organization_id = $1 AND project_id = $2 AND run_id = $3
				 ORDER BY executed_at DESC, id DESC LIMIT $4`,
				[organizationId, projectId, runId, bound]
			);
			return result.rows.map(mapRow);
		});
	}

	/**
	 * Original↔rerun linkage: walk rerun_of_execution_id backward from the
	 * given execution id. Bounded by MAX_LIST_LIMIT so a pathological chain
	 * can never loop unboundedly; the chain stops at the first missing row
	 * (honest null rather than fabricated history).
	 */
	async function readRerunLineage({ organizationId, projectId, executionId } = {}) {
		return withClient(async (client) => {
			const chain = [];
			let currentId = executionId;
			for (let hop = 0; hop < MAX_LIST_LIMIT && currentId; hop += 1) {
				const result = await client.query(
					`SELECT * FROM test_case_executions
					 WHERE organization_id = $1 AND project_id = $2 AND execution_id = $3`,
					[organizationId, projectId, currentId]
				);
				const row = mapRow(result.rows[0] ?? null);
				if (!row) break;
				chain.push(row);
				currentId = row.rerunOfExecutionId;
			}
			// chain[0] is the newest (or the given execution itself); the
			// ORIGINAL is the last element with no further rerunOfExecutionId.
			const original = chain.length ? chain[chain.length - 1] : null;
			return {
				chain,
				original,
				depth: chain.length,
				rerunOfExecutionId: chain.length > 1 ? chain[0].rerunOfExecutionId : null,
			};
		});
	}

	async function countForCase({ organizationId, projectId, caseNumber } = {}) {
		return withClient(async (client) => {
			const result = await client.query(
				`SELECT count(*)::int AS total FROM test_case_executions
				 WHERE organization_id = $1 AND project_id = $2 AND case_number = $3`,
				[organizationId, projectId, caseNumber]
			);
			return result.rows[0]?.total ?? 0;
		});
	}

	return {
		append,
		listForCase,
		listForRun,
		readRerunLineage,
		countForCase,
	};
}
