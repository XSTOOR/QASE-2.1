/**
 * Case execution history repository tests (P13-5 · #24993).
 * Fake-pool pattern of edgeOrchestrationRepository.test.js: verify SQL shape
 * (INSERT ON CONFLICT DO NOTHING, newest-first bounded reads, bounded
 * lineage walk) and honest camelCase row mapping. Migration 089 content
 * checks (vocab, RLS, linkage index) cover the schema structurally.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { createPostgresCaseExecutionHistoryRepository } from './caseExecutionHistoryRepository.js';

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

const ORG = 'org-1';
const PROJ = 'proj-1';

const RECORD = {
	organizationId: ORG,
	projectId: PROJ,
	caseNumber: 'TC-0001',
	executionId: 'exec-001',
	runId: 'run-9',
	executionStatus: 'Failed',
	moduleStatus: 'Timed Out',
	source: 'qa-run',
	detail: 'module timed out: Timed Out (EDGE-04)',
	expected: 'checkout completes',
	actual: 'spinner never resolved',
	error: 'timeout',
	browser: 'edge',
	browserVersion: '142.0.3595.94',
	browserChannel: 'stable',
	domModule: 'EDGE-04',
	os: 'Linux',
	url: 'https://example.com/',
	findingsCount: 2,
	fingerprint: 'abc123',
	rerunOfExecutionId: null,
};

test('CEH-REPO-001 append: INSERT ON CONFLICT (execution_id) DO NOTHING, all 21 fields parameterized', async () => {
	const pool = new FakePool([{ match: /INSERT INTO test_case_executions/, rows: [{ id: 1 }] }]);
	const repo = createPostgresCaseExecutionHistoryRepository(pool);
	const out = await repo.append(RECORD);
	assert.equal(out.created, true);
	assert.equal(out.id, 1);
	const call = pool.client.calls[0];
	assert.match(call.text, /ON CONFLICT \(execution_id\) DO NOTHING/);
	assert.deepEqual(call.values, [
		ORG, PROJ, 'TC-0001', 'exec-001', 'run-9',
		'Failed', 'Timed Out', 'qa-run', 'module timed out: Timed Out (EDGE-04)',
		'checkout completes', 'spinner never resolved', 'timeout',
		'edge', '142.0.3595.94', 'stable', 'EDGE-04', 'Linux', 'https://example.com/',
		2, 'abc123', null,
	]);
	assert.equal(pool.client.released, true);
});

test('CEH-REPO-002 append duplicate execution: honest created=false', async () => {
	const pool = new FakePool([{ match: /INSERT INTO test_case_executions/, rows: [] }]);
	const repo = createPostgresCaseExecutionHistoryRepository(pool);
	const out = await repo.append(RECORD);
	assert.equal(out.created, false);
	assert.equal(out.reason, 'duplicate');
});

test('CEH-REPO-003 listForCase: case-scoped, newest-first bounded', async () => {
	const pool = new FakePool([{ match: /case_number = \$3/, once: false, rows: [] }]);
	const repo = createPostgresCaseExecutionHistoryRepository(pool);
	await repo.listForCase({ organizationId: ORG, projectId: PROJ, caseNumber: 'TC-0001', limit: 10 });
	const call = pool.client.calls[0];
	assert.match(call.text, /ORDER BY executed_at DESC, id DESC LIMIT \$4/);
	assert.deepEqual(call.values.slice(0, 4), [ORG, PROJ, 'TC-0001', 10]);
	// bounded to max 200, junk → default 50
	await repo.listForCase({ organizationId: ORG, projectId: PROJ, caseNumber: 'TC-0001', limit: 99999 });
	assert.equal(pool.client.calls[1].values[3], 200);
	await repo.listForCase({ organizationId: ORG, projectId: PROJ, caseNumber: 'TC-0001', limit: 'junk' });
	assert.equal(pool.client.calls[2].values[3], 50);
});

test('CEH-REPO-004 listForRun: run-scoped, newest-first bounded', async () => {
	const pool = new FakePool([{ match: /run_id = \$3/, once: false, rows: [] }]);
	const repo = createPostgresCaseExecutionHistoryRepository(pool);
	await repo.listForRun({ organizationId: ORG, projectId: PROJ, runId: 'run-9', limit: 25 });
	const call = pool.client.calls[0];
	assert.match(call.text, /ORDER BY executed_at DESC, id DESC LIMIT \$4/);
	assert.deepEqual(call.values, [ORG, PROJ, 'run-9', 25]);
});

test('CEH-REPO-005 mapRow: snake_case → camelCase, ISO timestamps, honest nulls', async () => {
	const pool = new FakePool([{
		match: /case_number = \$3/,
		rows: [{
			id: 3, case_number: 'TC-0001', execution_id: 'exec-003', run_id: 'run-9',
			execution_status: 'Cancelled', module_status: 'Interrupted', source: 'module-rerun',
			detail: 'interrupted by recovery action: Interrupted',
			expected: null, actual: null, error: null,
			browser: 'edge', browser_version: '142.0.3595.94', browser_channel: 'stable',
			dom_module: 'EDGE-07', os: 'Linux', url: 'https://example.com/',
			findings_count: 0, fingerprint: 'fp', rerun_of_execution_id: 'exec-001',
			executed_at: new Date('2026-12-17T01:00:00Z'), created_at: new Date('2026-12-17T01:00:00Z'),
		}],
	}]);
	const repo = createPostgresCaseExecutionHistoryRepository(pool);
	const rows = await repo.listForCase({ organizationId: ORG, projectId: PROJ, caseNumber: 'TC-0001' });
	assert.equal(rows.length, 1);
	const row = rows[0];
	assert.equal(row.executionStatus, 'Cancelled');
	assert.equal(row.moduleStatus, 'Interrupted');
	assert.equal(row.source, 'module-rerun');
	assert.equal(row.rerunOfExecutionId, 'exec-001');
	assert.equal(row.executedAt, '2026-12-17T01:00:00.000Z');
	assert.equal(row.expected, null);
	assert.equal(row.error, null);
	assert.equal(row.findingsCount, 0);
});

test('CEH-REPO-006 readRerunLineage: bounded backward walk, original = last link', async () => {
	// exec-003 reran exec-002; exec-002 reran exec-001; exec-001 is original.
	const rowsByExec = new Map([
		['exec-003', { id: 3, case_number: 'TC-0001', execution_id: 'exec-003', run_id: 'run-9', execution_status: 'Passed', module_status: null, source: 'qa-run', detail: null, expected: null, actual: null, error: null, browser: 'edge', browser_version: null, browser_channel: null, dom_module: null, os: null, url: null, findings_count: 0, fingerprint: null, rerun_of_execution_id: 'exec-002', executed_at: new Date('2026-12-17T03:00:00Z'), created_at: new Date('2026-12-17T03:00:00Z') }],
		['exec-002', { id: 2, case_number: 'TC-0001', execution_id: 'exec-002', run_id: 'run-10', execution_status: 'Failed', module_status: 'Errored', source: 'module-rerun', detail: null, expected: null, actual: null, error: 'boom', browser: 'edge', browser_version: null, browser_channel: null, dom_module: null, os: null, url: null, findings_count: 0, fingerprint: null, rerun_of_execution_id: 'exec-001', executed_at: new Date('2026-12-17T02:00:00Z'), created_at: new Date('2026-12-17T02:00:00Z') }],
		['exec-001', { id: 1, case_number: 'TC-0001', execution_id: 'exec-001', run_id: 'run-9', execution_status: 'Failed', module_status: 'Timed Out', source: 'qa-run', detail: null, expected: null, actual: null, error: null, browser: 'edge', browser_version: null, browser_channel: null, dom_module: null, os: null, url: null, findings_count: 1, fingerprint: null, rerun_of_execution_id: null, executed_at: new Date('2026-12-17T01:00:00Z'), created_at: new Date('2026-12-17T01:00:00Z') }],
	]);
	const pool = new FakePool([{
		match: /SELECT \* FROM test_case_executions\s+WHERE organization_id/,
		once: false,
		rows: [],
	}]);
	pool.client.query = async (text, values) => {
		pool.client.calls.push({ text, values });
		const execId = values[2];
		return { rows: rowsByExec.has(execId) ? [rowsByExec.get(execId)] : [] };
	};
	const repo = createPostgresCaseExecutionHistoryRepository(pool);
	const lineage = await repo.readRerunLineage({ organizationId: ORG, projectId: PROJ, executionId: 'exec-003' });
	assert.equal(lineage.depth, 3);
	assert.equal(lineage.original.executionId, 'exec-001');
	assert.deepEqual(lineage.chain.map(row => row.executionId), ['exec-003', 'exec-002', 'exec-001']);
	assert.equal(lineage.rerunOfExecutionId, 'exec-002');
	// exactly three SELECTs: walk stops when rerun_of_execution_id is null
	assert.equal(pool.client.calls.length, 3);
});

test('CEH-REPO-007 readRerunLineage: missing execution → empty honest chain', async () => {
	const pool = new FakePool([{ match: /SELECT \* FROM test_case_executions\s+WHERE organization_id/, once: false, rows: [] }]);
	const repo = createPostgresCaseExecutionHistoryRepository(pool);
	const lineage = await repo.readRerunLineage({ organizationId: ORG, projectId: PROJ, executionId: 'gone' });
	assert.equal(lineage.depth, 0);
	assert.equal(lineage.original, null);
	assert.deepEqual(lineage.chain, []);
});

test('CEH-REPO-008 countForCase: tenant-scoped count', async () => {
	const pool = new FakePool([{ match: /SELECT count\(\*\)::int/, rows: [{ total: 4 }] }]);
	const repo = createPostgresCaseExecutionHistoryRepository(pool);
	const total = await repo.countForCase({ organizationId: ORG, projectId: PROJ, caseNumber: 'TC-0001' });
	assert.equal(total, 4);
	const call = pool.client.calls[0];
	assert.match(call.text, /FROM test_case_executions/);
	assert.deepEqual(call.values, [ORG, PROJ, 'TC-0001']);
});

test('CEH-REPO-009 migration 089: idempotent, 6-value history ladder, raw module vocabulary, RLS, linkage index, no destructive SQL', () => {
	const sql = readFileSync(new URL('./migrations/089_case_execution_history.sql', import.meta.url), 'utf8');
	assert.match(sql, /CREATE TABLE IF NOT EXISTS test_case_executions/);
	// execution_status CHECK — 6-value ladder (Cancelled persisted as its own value)
	assert.match(sql, /execution_status IN \('Passed', 'Failed', 'Blocked', 'Skipped', 'Inconclusive', 'Cancelled'\)/);
	// module_status CHECK — the raw 14-value module vocabulary, nullable
	assert.match(sql, /'Partially Completed', 'Never Ran'\)/);
	// tenant RLS mirrors test_cases (025)
	assert.match(sql, /ENABLE ROW LEVEL SECURITY/);
	assert.match(sql, /CREATE POLICY test_case_executions_tenant_isolation/);
	// original↔rerun linkage column + partial index
	assert.match(sql, /rerun_of_execution_id text/);
	assert.match(sql, /CREATE INDEX IF NOT EXISTS test_case_executions_rerun_idx/);
	// source vocabulary: qa-run / module-rerun
	assert.match(sql, /source text NOT NULL DEFAULT 'qa-run' CHECK \(source IN \('qa-run', 'module-rerun'\)\)/);
	// FK cascade with the case
	assert.match(sql, /REFERENCES test_cases \(organization_id, project_id, case_number\) ON DELETE CASCADE/);
	// transaction-wrapped, additive-only
	assert.match(sql, /BEGIN;/);
	assert.match(sql, /COMMIT;/);
	assert.ok(!/DROP TABLE/i.test(sql));
	assert.ok(!/TRUNCATE/i.test(sql));
	assert.ok(!/DELETE FROM/i.test(sql));
});
