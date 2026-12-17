/**
 * Edge orchestration repository tests (PROMPT A · O5, ticket #24974).
 * Fake-pool pattern of phaseExecutionRepository.test.js: verify the SQL
 * shape (INSERT ON CONFLICT DO NOTHING, UPDATE COALESCE, newest-first
 * bounded reads, INSERT-only events). Migration-file content checks
 * (idempotency vocabulary, CHECK constraints) cover 084 structurally.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { createPostgresEdgeOrchestrationRepository } from './edgeOrchestrationRepository.js';

class FakeClient {
	constructor(routes = []) {
		this.routes = [...routes];
		this.calls = [];
	}
	async query(text, values) {
		this.calls.push({ text, values });
		for (const route of this.routes) {
			const hit = typeof route.match === 'function' ? route.match(text) : route.match.test(text);
			if (hit) {
				if (route.once !== false) this.routes.splice(this.routes.indexOf(route), 1);
				return { rows: route.rows ?? [] };
			}
		}
		return { rows: [] };
	}
	release() { this.released = true; }
}

class FakePool {
	constructor(routes) {
		this.client = new FakeClient(routes);
		this.connectCalls = 0;
	}
	async connect() { this.connectCalls += 1; return this.client; }
}

const EXECUTION = {
	executionId: 'edge-orch-abc',
	runId: 'run-42',
	requestedBy: 'qa@example.com',
	mode: 'hybrid',
	selectedModules: ['EDGE-01', 'EDGE-02'],
	moduleStates: { 'EDGE-01': { status: 'Passed' } },
	overallState: 'running-modules',
};

test('EDGE-REPO-001 create: INSERT with ON CONFLICT DO NOTHING, all fields parameterized', async () => {
	const pool = new FakePool([{ match: /INSERT INTO edge_orchestrations/, rows: [{ execution_id: 'edge-orch-abc' }] }]);
	const repo = createPostgresEdgeOrchestrationRepository(pool);
	const out = await repo.create(EXECUTION);
	assert.equal(out.created, true);
	const call = pool.client.calls[0];
	assert.match(call.text, /ON CONFLICT \(execution_id\) DO NOTHING/);
	assert.equal(call.values[0], 'edge-orch-abc');
	assert.equal(call.values[1], 'run-42');
	assert.equal(call.values[4], 'edge');
	assert.equal(call.values[6], 'hybrid');
	assert.deepEqual(JSON.parse(call.values[7]), ['EDGE-01', 'EDGE-02']);
	assert.equal(pool.client.released, true);
});

test('EDGE-REPO-002 create duplicate row: honest created=false', async () => {
	const pool = new FakePool([{ match: /INSERT INTO edge_orchestrations/, rows: [] }]);
	const repo = createPostgresEdgeOrchestrationRepository(pool);
	const out = await repo.create(EXECUTION);
	assert.equal(out.created, false);
	assert.equal(out.reason, 'duplicate');
});

test('EDGE-REPO-003 update: COALESCE-preserving, parameterized, row returned', async () => {
	const pool = new FakePool([{ match: /UPDATE edge_orchestrations/, rows: [{ execution_id: 'edge-orch-abc', overall_state: 'failed' }] }]);
	const repo = createPostgresEdgeOrchestrationRepository(pool);
	const out = await repo.update('edge-orch-abc', { overallState: 'failed', endedAt: '2026-12-16T15:00:00Z', durationMs: 1234, reportAvailable: true });
	assert.equal(out.updated, true);
	const call = pool.client.calls[0];
	assert.match(call.text, /COALESCE\(\$2, overall_state\)/);
	assert.equal(call.values[0], 'edge-orch-abc');
	assert.equal(call.values[1], 'failed');
	assert.equal(call.values[5], 1234);
	assert.equal(call.values[6], true);
});

test('EDGE-REPO-004 update of unknown execution: honest updated=false', async () => {
	const pool = new FakePool([{ match: /UPDATE edge_orchestrations/, rows: [] }]);
	const repo = createPostgresEdgeOrchestrationRepository(pool);
	const out = await repo.update('nope', {});
	assert.equal(out.updated, false);
});

test('EDGE-REPO-005 read maps snake_case to camelCase with ISO timestamps', async () => {
	const pool = new FakePool([{
		match: /SELECT \* FROM edge_orchestrations WHERE execution_id/,
		rows: [{
			execution_id: 'e1', run_id: 'r1', project_id: null, requested_by: 'a@b.c',
			browser: 'edge', edge_version: '131.0.2903.86', mode: 'hybrid',
			selected_modules: ['EDGE-02'], plan: { waves: 1 }, module_states: { 'EDGE-02': { status: 'Passed' } },
			overall_state: 'completed', started_at: new Date('2026-12-16T10:00:00Z'), ended_at: new Date('2026-12-16T10:01:00Z'),
			duration_ms: 60000, report_available: true, issues: [], interrupted_note: null,
			created_at: new Date('2026-12-16T10:00:00Z'), updated_at: new Date('2026-12-16T10:01:00Z'),
		}],
	}]);
	const repo = createPostgresEdgeOrchestrationRepository(pool);
	const row = await repo.read('e1');
	assert.equal(row.executionId, 'e1');
	assert.equal(row.overallState, 'completed');
	assert.equal(row.durationMs, 60000);
	assert.equal(row.startedAt, '2026-12-16T10:00:00.000Z');
	assert.deepEqual(row.selectedModules, ['EDGE-02']);
	assert.equal(row.reportAvailable, true);
});

test('EDGE-REPO-006 listForRun: newest-first, bounded limit, run-scoped', async () => {
	const pool = new FakePool([{ match: /WHERE run_id = \$1/, once: false, rows: [] }]);
	const repo = createPostgresEdgeOrchestrationRepository(pool);
	await repo.listForRun('r1', { limit: 10 });
	const call = pool.client.calls[0];
	assert.match(call.text, /ORDER BY started_at DESC LIMIT \$2/);
	assert.equal(call.values[0], 'r1');
	assert.equal(call.values[1], 10);
	// limit bounded to MAX 200
	await repo.listForRun('r1', { limit: 99999 });
	assert.equal(pool.client.calls[1].values[1], 200);
	// invalid → default 50
	await repo.listForRun('r1', { limit: 'abc' });
	assert.equal(pool.client.calls[2].values[1], 50);
});

test('EDGE-REPO-007 appendEvent: INSERT-only, detail jsonb, at parameterized', async () => {
	const pool = new FakePool([{ match: /INSERT INTO edge_orchestration_events/, rows: [{ id: 7 }] }]);
	const repo = createPostgresEdgeOrchestrationRepository(pool);
	const out = await repo.appendEvent({ executionId: 'e1', moduleId: 'EDGE-02', state: 'module-finished', detail: { status: 'Passed' } });
	assert.equal(out.id, 7);
	const call = pool.client.calls[0];
	assert.equal(call.values[0], 'e1');
	assert.equal(call.values[1], 'EDGE-02');
	assert.equal(call.values[2], 'module-finished');
	assert.deepEqual(JSON.parse(call.values[3]), { status: 'Passed' });
});

test('EDGE-REPO-008 readEvents: newest-first bounded (at DESC, id DESC)', async () => {
	const pool = new FakePool([{ match: /FROM edge_orchestration_events/, once: false, rows: [] }]);
	const repo = createPostgresEdgeOrchestrationRepository(pool);
	await repo.readEvents('e1', { limit: 25 });
	const call = pool.client.calls[0];
	assert.match(call.text, /ORDER BY at DESC, id DESC LIMIT \$2/);
	assert.equal(call.values[0], 'e1');
	assert.equal(call.values[1], 25);
	await repo.readEvents('e1', {});
	assert.equal(pool.client.calls[1].values[1], 100, 'default limit 100');
});

test('EDGE-REPO-009 migration 084: idempotent CREATE IF NOT EXISTS, honest CHECK vocab, indexes, append-only events', () => {
	const sql = readFileSync(new URL('./migrations/084_edge_orchestrations.sql', import.meta.url), 'utf8');
	assert.match(sql, /CREATE TABLE IF NOT EXISTS edge_orchestrations/);
	assert.match(sql, /CREATE TABLE IF NOT EXISTS edge_orchestration_events/);
	// overall state CHECK uses the coarse terminal vocabulary
	assert.match(sql, /'completed', 'partially-completed', 'failed', 'cancelled'\)\)/);
	// modes from §5.3
	assert.match(sql, /'sequential', 'parallel', 'hybrid', 'selective', 'conditional'/);
	// browser locked to edge — never a Chromium row
	assert.match(sql, /CHECK \(browser = 'edge'\)/);
	// events reference executions with ON DELETE CASCADE and have indexes
	assert.match(sql, /REFERENCES edge_orchestrations \(execution_id\) ON DELETE CASCADE/);
	assert.match(sql, /CREATE INDEX IF NOT EXISTS edge_orchestration_events_execution_idx/);
	// transaction-wrapped
	assert.match(sql, /BEGIN;/);
	assert.match(sql, /COMMIT;/);
	// non-destructive: no DROP TABLE / TRUNCATE / DELETE
	assert.ok(!/DROP TABLE/i.test(sql.replace(/DROP CONSTRAINT IF EXISTS/g, '')));
	assert.ok(!/TRUNCATE/i.test(sql));
	assert.ok(!/DELETE FROM/i.test(sql));
});
