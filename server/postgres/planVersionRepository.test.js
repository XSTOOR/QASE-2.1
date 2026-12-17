import test from 'node:test';
import assert from 'node:assert/strict';
import { createPostgresPlanVersionRepository } from './planVersionRepository.js';

class FakeClient {
	constructor() { this.queries = []; }
	async query(text, values) {
		this.queries.push({ text, values });
		if (/set_config\('qase\.organization_id'/.test(text)) return { rows: [] };
		if (/INSERT INTO qa_plan_versions/.test(text)) return { rows: [{ id: 1, site_origin: values[2], source_run_id: values[3], run_mode: values[4], version: 1, revision: values[5], trigger: values[6], scenario_count: values[7], plan: JSON.parse(values[8]) }] };
		if (/SELECT \* FROM qa_plan_versions/.test(text)) return { rows: [{ id: 1, site_origin: 'https://app.test', version: 1 }] };
		return { rows: [] };
	}
	release() { this.released = true; }
}
class FakePool {
	constructor() { this.client = new FakeClient(); this.connectCalls = 0; }
	async connect() { this.connectCalls += 1; return this.client; }
}

const tenant = { organizationId: '11111111-1111-4111-8111-111111111111', projectId: '22222222-2222-4222-8222-222222222222' };

const plan = () => ({
	scenarios: [
		{ id: 'page_audit:/', unit: 'page_audit', state: 'pending', evidence: [1, 2, 3, 4, 5] },
		{ id: 'forms:/login', unit: 'forms', state: 'pending', evidence: [] }
	],
	revisions: [{ revision: 1, ts: 1, trigger: 'Initial plan', added: ['page_audit:/'] }],
	createdAt: 1
});

test('repository requires a trusted tenant context and a pool', () => {
	assert.throws(() => createPostgresPlanVersionRepository({ pool: new FakePool(), tenantContext: {} }), /tenant/);
	assert.throws(() => createPostgresPlanVersionRepository({ tenantContext: tenant }), /pool/);
});

test('savePlanVersion validates its inputs', async () => {
	const repo = createPostgresPlanVersionRepository({ pool: new FakePool(), tenantContext: tenant });
	await assert.rejects(() => repo.savePlanVersion({ sourceRunId: 'r1', plan: plan() }), /siteOrigin and sourceRunId are required/);
	await assert.rejects(() => repo.savePlanVersion({ siteOrigin: 'https://a.test', plan: plan() }), /siteOrigin and sourceRunId are required/);
	await assert.rejects(() => repo.savePlanVersion({ siteOrigin: 'https://a.test', sourceRunId: 'r1', runMode: 'bogus', plan: plan() }), /invalid run mode/);
	await assert.rejects(() => repo.savePlanVersion({ siteOrigin: 'https://a.test', sourceRunId: 'r1', revision: -1, plan: plan() }), /revision/);
	await assert.rejects(() => repo.savePlanVersion({ siteOrigin: 'https://a.test', sourceRunId: 'r1', plan: [1, 2] }), /plan must be a plan object/);
	await assert.rejects(() => repo.savePlanVersion({ siteOrigin: 'https://a.test', sourceRunId: 'r1', plan: null }), /plan must be a plan object/);
});

test('savePlanVersion allocates the next version inside the insert and trims evidence', async () => {
	const pool = new FakePool();
	const repo = createPostgresPlanVersionRepository({ pool, tenantContext: tenant });
	const row = await repo.savePlanVersion({ siteOrigin: 'https://app.test', sourceRunId: 'run-9', revision: 1, trigger: 'Initial plan', plan: plan(), planSummary: { total: 2 } });
	assert.equal(row.version, 1);
	assert.equal(row.scenario_count, 2);
	const insert = pool.client.queries.find(q => /INSERT INTO qa_plan_versions/.test(q.text));
	assert.match(insert.text, /COALESCE\(\(\s*SELECT max\(version\) \+ 1 FROM qa_plan_versions/, 'version allocated in the INSERT');
	assert.match(insert.text, /WHERE organization_id = \$1 AND project_id = \$2\s+AND site_origin = \$3 AND source_run_id = \$4/);
	assert.equal(insert.values[0], tenant.organizationId);
	assert.equal(insert.values[1], tenant.projectId);
	assert.equal(insert.values[2], 'https://app.test');
	assert.equal(insert.values[3], 'run-9');
	assert.equal(insert.values[5], 1); // revision
	// Evidence trimmed to the 3-item cap (hybridStorage convention) in the snapshot.
	const stored = JSON.parse(insert.values[8]);
	assert.equal(stored.scenarios[0].evidence.length, 3);
	assert.equal(stored.scenarios[1].evidence.length, 0);
	assert.deepEqual(stored.revisions, plan().revisions);
	// RLS config runs on every client checkout.
	assert.ok(pool.client.queries.some(q => /set_config\('qase\.organization_id'/.test(q.text)));
});

test('savePlanVersion rejects an oversized plan before reaching SQL', async () => {
	const pool = new FakePool();
	const repo = createPostgresPlanVersionRepository({ pool, tenantContext: tenant });
	const huge = { scenarios: [{ id: 'x', blob: 'x'.repeat(600_000) }, { id: 'y', blob: 'y'.repeat(600_000) }], revisions: [] };
	await assert.rejects(() => repo.savePlanVersion({ siteOrigin: 'https://a.test', sourceRunId: 'r1', plan: huge }), /storage budget/);
	assert.ok(!pool.client.queries.some(q => /INSERT INTO qa_plan_versions/.test(q.text)), 'no insert attempted');
});

test('list filters by site, reads by id, and history is scoped to (site, run)', async () => {
	const pool = new FakePool();
	const repo = createPostgresPlanVersionRepository({ pool, tenantContext: tenant });
	await repo.listPlanVersions({ siteOrigin: 'https://app.test', limit: 10 });
	await repo.listPlanVersions({});
	await repo.getPlanVersion(7);
	await repo.getPlanVersionHistory({ siteOrigin: 'https://app.test', sourceRunId: 'run-9' });
	const listQuery = pool.client.queries.find(q => /ORDER BY created_at DESC, version DESC/.test(q.text));
	assert.match(listQuery.text, /AND \(\$3::text IS NULL OR site_origin = \$3\)/);
	assert.equal(listQuery.values[2], 'https://app.test');
	assert.equal(listQuery.values[3], 10, 'limit is passed through');
	const unfiltered = pool.client.queries.filter(q => /ORDER BY created_at DESC, version DESC/.test(q.text))[1];
	assert.equal(unfiltered.values[2], null);
	const historyQuery = pool.client.queries.find(q => /ORDER BY version ASC/.test(q.text));
	assert.match(historyQuery.text, /site_origin = \$3 AND source_run_id = \$4/);
	assert.equal(historyQuery.values[3], 'run-9');
});

test('the repository exposes no update or delete path (immutability contract)', () => {
	const repo = createPostgresPlanVersionRepository({ pool: new FakePool(), tenantContext: tenant });
	const methods = Object.keys(repo);
	assert.ok(!methods.some(name => /update|delete|drop|alter/i.test(name)), `mutable methods found: ${methods.join(', ')}`);
	assert.deepEqual([...methods].sort(), ['RUN_MODES', 'getPlanVersion', 'getPlanVersionHistory', 'listPlanVersions', 'savePlanVersion']);
});
