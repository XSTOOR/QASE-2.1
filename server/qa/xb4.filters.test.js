import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Phase XB4 (#23156) — engine / category / URL filters on the finding
 * aggregate (the /api/findings surface the review queue reads). Uses a real
 * isolated on-disk store so the normalization and persistence paths run.
 */

function freshStore() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xb4-'));
	const prev = process.cwd();
	process.chdir(dir);
	return import('../store.js').then(m => ({ m, restore: () => process.chdir(prev), dir }));
}

const sessionIds = { a: '11111111-2222-4333-8444-555555555555', b: '21111111-2222-4333-8444-555555555555', c: '31111111-2222-4333-8444-555555555555' };
const sessionBase = {
	id: '11111111-2222-4333-8444-555555555555', mode: 'qa', ownerUserId: 'u1', targetUrl: 'http://x/',
	status: 'done', messages: [], activity: []
};

function finding(id, over = {}) {
	return { id, ts: 1, fingerprint: `fp-${id}`, title: `bug ${id}`, severity: 'high', category: 'functional', url: 'http://x/login', ...over };
}

test('engine/category/url filters narrow the aggregate (real store)', async () => {
	const { m, restore } = await freshStore();
	try {
		m.createSession('XB4 run', { ...sessionBase, id: sessionIds.a, findings: [
			finding('a', { engine: 'chromium' }),
			finding('b', { engine: 'firefox' }),
			finding('c', { engine: 'chromium', category: 'layout' }),
			finding('legacy', {}) // no engine stamp
		] });
		const all = m.aggregateFindings({ ownerUserId: 'u1' });
		assert.equal(all.length, 4);
		assert.equal(m.aggregateFindings({ ownerUserId: 'u1', engine: 'chromium' }).length, 2);
		assert.equal(m.aggregateFindings({ ownerUserId: 'u1', engine: 'firefox' }).length, 1);
		assert.equal(m.aggregateFindings({ ownerUserId: 'u1', engine: 'chromium', category: 'layout' }).length, 1);
		assert.equal(m.aggregateFindings({ ownerUserId: 'u1', url: '/login' }).length, 4);
		// rows carry the engine dimension
		const rows = m.aggregateFindings({ ownerUserId: 'u1', engine: 'chromium' });
		assert.ok(rows.every(r => r.engine === 'chromium'), 'engine projected onto rows');
		// correlated unions
		const union = m.aggregateFindings({ ownerUserId: 'u1', engine: 'firefox' });
		assert.equal(union.length, 1);
	} finally { restore(); }
});

test('engine filter validates against the registry and throws QASE_FINDING_ENGINE_INVALID', async () => {
	const { m, restore } = await freshStore();
	try {
		m.createSession('XB4 run', { ...sessionBase, id: sessionIds.b, findings: [finding('a', { engine: 'chromium' })] });
		assert.throws(() => m.aggregateFindings({ ownerUserId: 'u1', engine: 'netscape' }), err => err.code === 'QASE_FINDING_ENGINE_INVALID');
	} finally { restore(); }
});

test('data.engines unions count for every engine they were observed on', async () => {
	const { m, restore } = await freshStore();
	try {
		m.createSession('XB4 run', { ...sessionBase, id: sessionIds.c, findings: [finding('union-1', { engine: 'chromium', engines: ['chromium', 'firefox'] })] });
		// Isolated session: ONLY the union finding exists for this owner in
		// this fresh store — firefox membership comes from the union.
		const onFirefox = m.aggregateFindings({ ownerUserId: 'u1', runId: sessionIds.c, engine: 'firefox' });
		assert.equal(onFirefox.length, 1, 'union membership counts for firefox');
		const row = onFirefox[0];
		assert.deepEqual(row.engines, ['chromium', 'firefox']);
	} finally { restore(); }
});
