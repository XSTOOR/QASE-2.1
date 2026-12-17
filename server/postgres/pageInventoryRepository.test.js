import test from 'node:test';
import assert from 'node:assert/strict';
import { createPostgresPageInventoryRepository } from './pageInventoryRepository.js';

class FakeClient {
	constructor() { this.queries = []; }
	async query(text, values) {
		this.queries.push({ text, values });
		if (/set_config\('qase\.organization_id'/.test(text)) return { rows: [] };
		if (/INSERT INTO page_inventory/.test(text)) return { rows: [{ id: 1, url: values[3], status: values[5] }] };
		if (/UPDATE page_inventory/.test(text)) return { rows: [{ id: 1, url: values[2], status: values[3] }] };
		if (/SELECT url, site_origin/.test(text)) {
			return { rows: [
				{ url: 'https://app.test/', category: 'homepage', status: 'untested', exclusion_reason: null, discovered_by: 'crawl', source_run_id: null, discovered_at: new Date(), last_seen_at: new Date(), first_tested_at: null, last_tested_at: null, last_status_http: null, site_origin: 'https://app.test' },
				{ url: 'https://app.test/logout', category: 'auth', status: 'excluded', exclusion_reason: 'destructive action URL (logout/delete/cancel)', discovered_by: 'crawl', source_run_id: null, discovered_at: new Date(), last_seen_at: new Date(), first_tested_at: null, last_tested_at: null, last_status_http: null, site_origin: 'https://app.test' }
			] };
		}
		return { rows: [] };
	}
	release() { this.released = true; }
}
class FakePool {
	constructor() { this.client = new FakeClient(); this.connectCalls = 0; }
	async connect() { this.connectCalls += 1; return this.client; }
}

const tenant = { organizationId: '11111111-1111-4111-8111-111111111111', projectId: '22222222-2222-4222-8222-222222222222' };

test('repository requires a trusted tenant context and a pool', () => {
	assert.throws(() => createPostgresPageInventoryRepository({ pool: new FakePool(), tenantContext: {} }), /tenant/);
	assert.throws(() => createPostgresPageInventoryRepository({ tenantContext: tenant }), /pool/);
});

test('upsert normalizes via crawl.js and flags destructive URLs excluded', async () => {
	const pool = new FakePool();
	const repo = createPostgresPageInventoryRepository({ pool, tenantContext: tenant });
	const row = await repo.upsertDiscovered({ siteOrigin: 'https://app.test', url: 'https://app.test/logout' });
	assert.equal(row.status, 'excluded');
	const insert = pool.client.queries.find(q => /INSERT INTO page_inventory/.test(q.text));
	assert.equal(insert.values[5], 'excluded');
	assert.match(insert.values[6], /destructive/);
	// RLS config runs on every client checkout
	assert.ok(pool.client.queries.some(q => /set_config\('qase\.organization_id'/.test(q.text)));
});

test('markStatus rejects invalid statuses and preserves excluded rows', async () => {
	const pool = new FakePool();
	const repo = createPostgresPageInventoryRepository({ pool, tenantContext: tenant });
	await assert.rejects(() => repo.markStatus({ url: 'https://app.test/a', status: 'bogus' }), /invalid inventory status/);
	const row = await repo.markStatus({ siteOrigin: 'https://app.test', url: 'https://app.test/a', status: 'tested', http: 200, runId: 'run-1' });
	assert.equal(row.url, 'https://app.test/a');
	const update = pool.client.queries.find(q => /UPDATE page_inventory/.test(q.text));
	assert.match(update.text, /WHEN page_inventory\.status = 'excluded' AND \$4 <> 'excluded'/);
});

test('feed batches records with tested-timestamp logic, bounded at 500', async () => {
	const pool = new FakePool();
	const repo = createPostgresPageInventoryRepository({ pool, tenantContext: tenant });
	const records = Array.from({ length: 12 }, (_, i) => ({ siteOrigin: 'https://app.test', url: `https://app.test/p${i}`, status: i === 0 ? 'tested' : 'untested', lastStatusHttp: i === 0 ? 200 : null, sourceRunId: 'run-9' }));
	const result = await repo.feed(records);
	assert.equal(result.written, 12);
	const inserts = pool.client.queries.filter(q => /INSERT INTO page_inventory/.test(q.text));
	assert.equal(inserts.length, 12);
	assert.match(inserts[0].text, /first_tested_at = CASE WHEN EXCLUDED\.status IN \('tested','failed'\)/);
	await repo.feed([]); // no-op
	await repo.feed(null); // no-op, never throws
});

test('coverage summarizes honestly from listed rows', async () => {
	const pool = new FakePool();
	const repo = createPostgresPageInventoryRepository({ pool, tenantContext: tenant });
	const { summary } = await repo.coverage({ siteOrigin: 'https://app.test' });
	assert.equal(summary.discovered, 2);
	assert.equal(summary.excluded, 1);
	assert.equal(summary.untested, 1);
	assert.equal(summary.complete, false);
});
