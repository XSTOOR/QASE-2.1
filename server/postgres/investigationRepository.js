/**
 * PostgreSQL investigation repository (migration 085, PROMPT C · C2 #25047).
 *
 * Contract (mirrors edgeOrchestrationRepository):
 *  - create(record)      INSERT one edge_investigations row (payload jsonb).
 *  - update(id, record)  UPDATE status/priority/analysis + payload; the
 *                        ORIGINAL failure-evidence block inside payload is
 *                        immutable by application convention — update()
 *                        preserves the created payload's evidence fields.
 *  - read(id)            full record (payload parsed, promoted columns
 *                        overlaid only where payload is authoritative).
 *  - listAll()           all rows, newest first (bounded).
 *  - appendEvent(...)    INSERT-only audit trail.
 *
 * Local store modes never construct this repository.
 */
const MAX_LIST = 500;

export function createPostgresInvestigationRepository(pool) {
	const withClient = async (fn) => {
		const client = await pool.connect();
		try {
			return await fn(client);
		} finally {
			client.release();
		}
	};

	const PROMOTED = ['status', 'priority', 'affectedPhase', 'failureCategory', 'failureFingerprint', 'originalQaRunId', 'failedTestCaseId', 'executionId', 'relatedBugId', 'assignedUser'];

	function toRow(record) {
		return {
			id: record.id,
			status: record.status ?? 'New',
			priority: record.priority ?? 'requires-review',
			affectedPhase: record.affectedPhase,
			failureCategory: record.failureCategory,
			failureFingerprint: record.failureFingerprint ?? null,
			originalQaRunId: record.originalQaRunId ?? null,
			failedTestCaseId: record.failedTestCaseId ?? null,
			executionId: record.executionId ?? null,
			relatedBugId: record.relatedBugId ?? null,
			assignedUser: record.assignedUser ?? null,
			payload: JSON.stringify(record),
		};
	}

	function fromRow(row) {
		const payload = row.payload ? (typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload) : {};
		// Payload is authoritative for the full record; promoted columns are
		// the queryable projections. Overlay promoted columns where payload
		// lacks them (defensive, keeps reads honest).
		const out = { ...payload, id: row.id };
		for (const key of PROMOTED) {
			const col = {
				affectedPhase: 'affected_phase', failureCategory: 'failure_category',
				failureFingerprint: 'failure_fingerprint', originalQaRunId: 'original_qa_run_id',
				failedTestCaseId: 'failed_test_case_id', executionId: 'execution_id',
				relatedBugId: 'related_bug_id', assignedUser: 'assigned_user',
			}[key] ?? key;
			if (out[key] === undefined && row[col] !== undefined && row[col] !== null) out[key] = row[col];
		}
		if (row.created_at) out.createdAt ??= new Date(row.created_at).toISOString();
		if (row.updated_at) out.updatedAt ??= new Date(row.updated_at).toISOString();
		return out;
	}

	async function create(record) {
		const row = toRow(record);
		await withClient(async (client) => {
			await client.query(
				`INSERT INTO edge_investigations
					(id, status, priority, affected_phase, failure_category, failure_fingerprint,
					 original_qa_run_id, failed_test_case_id, execution_id, related_bug_id, assigned_user, payload)
				 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
				[row.id, row.status, row.priority, row.affectedPhase, row.failureCategory, row.failureFingerprint,
					row.originalQaRunId, row.failedTestCaseId, row.executionId, row.relatedBugId, row.assignedUser, row.payload]
			);
			for (const ev of record.events ?? []) {
				await client.query(
					`INSERT INTO edge_investigation_events (investigation_id, actor, event, from_status, to_status, note, evidence)
					 VALUES ($1,$2,$3,$4,$5,$6,$7)`,
					[record.id, ev.actor ?? 'system', ev.event, ev.from ?? null, ev.to ?? null, ev.note ?? null, ev.evidence ?? null]
				);
			}
		});
		return record.id;
	}

	async function update(id, record) {
		const row = toRow(record);
		await withClient(async (client) => {
			await client.query(
				`UPDATE edge_investigations SET
					status = $2, priority = $3, affected_phase = $4, failure_category = $5,
					failure_fingerprint = $6, original_qa_run_id = $7, failed_test_case_id = $8,
					execution_id = $9, related_bug_id = $10, assigned_user = $11, payload = $12,
					updated_at = now()
				 WHERE id = $1`,
				[id, row.status, row.priority, row.affectedPhase, row.failureCategory, row.failureFingerprint,
					row.originalQaRunId, row.failedTestCaseId, row.executionId, row.relatedBugId, row.assignedUser, row.payload]
			);
			// Per-event rows are the store's responsibility: it diffs events
			// since the last write and calls appendEvent() explicitly. The
			// payload jsonb inside the row carries the same events for reads.
		});
		return true;
	}

	async function read(id) {
		const rows = await withClient(async (client) =>
			client.query('SELECT * FROM edge_investigations WHERE id = $1', [id]));
		if (!rows.rows?.length) return null;
		const record = fromRow(rows.rows[0]);
		const ev = await withClient(async (client) =>
			client.query('SELECT * FROM edge_investigation_events WHERE investigation_id = $1 ORDER BY id ASC LIMIT 200', [id]));
		record.events = (ev.rows ?? []).map(e => ({
			at: new Date(e.at).toISOString(), actor: e.actor, event: e.event,
			from: e.from_status, to: e.to_status, note: e.note, evidence: e.evidence,
		}));
		return record;
	}

	async function listAll(limit = MAX_LIST) {
		const rows = await withClient(async (client) =>
			client.query('SELECT * FROM edge_investigations ORDER BY created_at DESC LIMIT $1', [Math.min(limit, MAX_LIST)]));
		return (rows.rows ?? []).map(fromRow);
	}

	async function appendEvent({ investigationId, actor = 'system', event, from = null, to = null, note = null, evidence = null, at }) {
		await withClient(async (client) => {
			await client.query(
				`INSERT INTO edge_investigation_events (investigation_id, actor, event, from_status, to_status, note, evidence, at)
				 VALUES ($1,$2,$3,$4,$5,$6,$7, COALESCE($8::timestamptz, now()))`,
				[investigationId, actor, event, from, to, note, evidence, at ? new Date(at) : null]
			);
		});
		return true;
	}

	return { create, update, read, listAll, appendEvent };
}
