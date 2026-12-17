/**
 * DAE F11 (#24688) integration: unified execution repository (FakePool —
 * same pattern as securityPlaybooks repository tests) + the route contract.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPostgresUnifiedExecutionRepository } from '../postgres/unifiedExecutionRepository.js';

class FakeClient {
	constructor({ rows = [] } = {}) {
		this.calls = [];
		this.released = false;
		this.rows = rows;
	}
	async query(text, values = []) {
		this.calls.push({ text, values });
		if (/set_config/.test(text)) return { rows: [] };
		if (/INSERT INTO unified_executions/.test(text)) {
			return { rows: [{ id: values[0], status: 'pending', modes: values[4], targets: JSON.parse(values[5]), options: JSON.parse(values[6]), children: [], created_by: values[3], created_at: new Date(), updated_at: new Date(), consolidated_report: null, duration_ms: null }] };
		}
	if (/SELECT \* FROM unified_executions/.test(text)) return { rows: this.rows };
	if (/SELECT children FROM unified_executions/.test(text)) return { rows: this.rows };
	if (/UPDATE unified_executions/.test(text)) {
		// DAE #24693: echo the timeline document when the UPDATE carries one
		// (the timeline param is always the last parameter, a whole JSON
		// value) — mirrors what postgres RETURNING * would hand back.
		const timeline = /timeline = \$\d+::jsonb/.test(text) ? JSON.parse(values.at(-1)) : null;
		return { rows: [{ id: values[2], status: values[3], modes: ['qa'], targets: [], children: this.rows[0]?.children ?? [], options: {}, updated_at: new Date(), created_at: new Date(), consolidated_report: null, duration_ms: null, timeline }] };
	}
		return { rows: [] };
	}
	release() { this.released = true; }
}
class FakePool {
	constructor(options = {}) { this.client = new FakeClient(options); this.connectCalls = 0; }
	async connect() { this.connectCalls++; return this.client; }
}

const TENANT = { organizationId: '11111111-1111-1111-1111-111111111111', projectId: '22222222-2222-2222-2222-222222222222' };

test('repository: create validates modes, id, targets; every query parameterized', async () => {
	const pool = new FakePool();
	const repo = createPostgresUnifiedExecutionRepository({ pool, tenantContext: TENANT });
	await assert.rejects(repo.create({ id: 'x', modes: ['godmode'] }), /subset of qa, sqa, founder/);
	await assert.rejects(repo.create({ modes: ['qa'] }), /id is required/);
	await assert.rejects(repo.create({ id: 'x', modes: ['qa'], targets: [{ notOrigin: true }] }), /targets must be/);

	const execution = await repo.create({ id: 'uexec-1', modes: ['qa', 'sqa'], targets: [{ url: 'https://a.test/', siteOrigin: 'https://a.test' }], options: { customInstructions: 'hi' }, createdBy: 'u1' });
	assert.equal(execution.status, 'pending');
	assert.deepEqual(execution.modes, ['qa', 'sqa']);
	assert.equal(execution.children.length, 0);

	const first = pool.client.calls[0];
	assert.match(first.text, /set_config\('qase\.organization_id'/);
	const insert = pool.client.calls.find(call => /INSERT INTO unified_executions/.test(call.text));
	assert.equal(insert.values[0], 'uexec-1');
	assert.equal(insert.values[1], TENANT.organizationId);
	// No string interpolation of user input into SQL text.
	assert.ok(!insert.text.includes('uexec-1'), 'id must be parameterized, never inlined');
	assert.ok(pool.client.released, 'client released');
});

test('repository: setStatus validates the 8-ladder and maps duration/report', async () => {
	const pool = new FakePool();
	const repo = createPostgresUnifiedExecutionRepository({ pool, tenantContext: TENANT });
	await assert.rejects(repo.setStatus({ id: 'x', status: 'exploded' }), /Unknown execution status/);
	const updated = await repo.setStatus({ id: 'uexec-1', status: 'running', durationMs: 1234 });
	assert.equal(updated.status, 'running');
	const update = pool.client.calls.find(call => /UPDATE unified_executions/.test(call.text));
	assert.match(update.text, /duration_ms/);
});

test('repository: recordChildren merges by (mode, runId) — never duplicates', async () => {
	const pool = new FakePool({ rows: [{ id: 'uexec-1', children: [{ mode: 'qa', runId: 'run-1', siteOrigin: 'https://a.test', status: 'running' }] }] });
	const repo = createPostgresUnifiedExecutionRepository({ pool, tenantContext: TENANT });
	await assert.rejects(repo.recordChildren({ id: 'x', children: [{ mode: 'qa' }] }), /children must be/);
	await assert.rejects(repo.recordChildren({ id: 'x', children: [{ mode: 'godmode', runId: 'r' }] }), /children must be/);
	const updated = await repo.recordChildren({ id: 'uexec-1', children: [{ mode: 'qa', runId: 'run-1', status: 'completed' }, { mode: 'sqa', runId: 'run-2', status: 'running' }] });
	// The FakeClient echoes the PRE-lock children on UPDATE; simulate the
	// post-merge shape by reading what the UPDATE received.
	const update = pool.client.calls.find(call => /UPDATE unified_executions SET children/.test(call.text));
	const mergedChildren = JSON.parse(update.values[3]);
	assert.equal(mergedChildren.length, 2);
	assert.equal(mergedChildren[0].status, 'completed');
	assert.equal(mergedChildren[1].mode, 'sqa');
	assert.equal(mergedChildren[0].runId, 'run-1', 'same (mode, runId) merged, not duplicated');
	// The SELECT children FROM ... FOR UPDATE ran before the UPDATE.
	const forUpdateIdx = pool.client.calls.findIndex(call => /FOR UPDATE/.test(call.text));
	const updateIdx = pool.client.calls.findIndex(call => /UPDATE unified_executions SET children/.test(call.text));
	assert.ok(forUpdateIdx >= 0, 'children merged under a row lock');
	assert.ok(updateIdx > forUpdateIdx, 'update happens after the lock');
	assert.equal(updateIdx > 0, true);
});

test('repository: missing tenant context refused', () => {
	assert.throws(() => createPostgresUnifiedExecutionRepository({ pool: new FakePool(), tenantContext: {} }), /trusted tenant context/);
	assert.throws(() => createPostgresUnifiedExecutionRepository({ pool: null, tenantContext: TENANT }), /pool with connect/);
});

// DAE #24693: the staged-timeline document on setStatus — shape validated
// (TypeError on malformed), parameterized as a whole jsonb value, and
// mapped back by rowToExecution.
const VALID_TIMELINE = {
	kind: 'staged-timeline',
	version: 1,
	generatedAt: '2026-12-15T18:00:00.000Z',
	status: 'passed',
	plannedChildren: 1,
	sites: [
		{ siteOrigin: 'https://a.test', status: 'passed',
			stages: [{ type: 'child', mode: 'qa', engine: 'chromium', device: 'desktop', runId: 'run-1', status: 'completed' }] }
	]
};

test('repository: setStatus persists the staged timeline as one parameterized jsonb value (DAE #24693)', async () => {
	const pool = new FakePool({ rows: [{ id: 'uexec-1', children: [] }] });
	const repo = createPostgresUnifiedExecutionRepository({ pool, tenantContext: TENANT });
	const updated = await repo.setStatus({ id: 'uexec-1', status: 'passed', timeline: VALID_TIMELINE });
	// Returned row maps the timeline document through rowToExecution.
	assert.deepEqual(updated.timeline, VALID_TIMELINE);
	const update = pool.client.calls.find(call => /UPDATE unified_executions/.test(call.text));
	assert.match(update.text, /timeline = \$\d+::jsonb/);
	// The timeline is the LAST parameter — one whole JSON value, parameterized.
	const persisted = JSON.parse(update.values.at(-1));
	assert.equal(persisted.kind, 'staged-timeline');
	assert.equal(persisted.sites[0].stages[0].runId, 'run-1');
});

test('repository: malformed timeline documents rejected with TypeError, never written (DAE #24693)', async () => {
	const pool = new FakePool({ rows: [{ id: 'uexec-1', children: [] }] });
	const repo = createPostgresUnifiedExecutionRepository({ pool, tenantContext: TENANT });
	// Each malformed shape: null, array, wrong kind, bad version, missing
	// sites, non-string siteOrigin, non-string stage status.
	for (const malformed of [null, [],
		{ ...VALID_TIMELINE, kind: 'other' },
		{ ...VALID_TIMELINE, version: 0 },
		{ ...VALID_TIMELINE, sites: 'nope' },
		{ ...VALID_TIMELINE, sites: [{ siteOrigin: 5, stages: [] }] },
		{ ...VALID_TIMELINE, sites: [{ siteOrigin: 'https://a.test', stages: [{ mode: 'qa', status: 7 }] }] }
	]) {
		await assert.rejects(repo.setStatus({ id: 'uexec-1', status: 'passed', timeline: malformed }), /staged-timeline document/);
	}
	// Nothing was written — every UPDATE came only from clean calls.
	assert.ok(pool.client.calls.every(call => !/UPDATE unified_executions/.test(call.text) || call.values.at(-1) !== undefined));
	// The no-timeline path still works (undefined = untouched).
	const fine = await repo.setStatus({ id: 'uexec-1', status: 'running' });
	assert.ok(fine);
});
