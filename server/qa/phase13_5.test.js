/**
 * Phase 13.5 — Historical DOM execution records + cross-run comparison.
 *
 * Matrix:
 *  A · compatible-configuration guard: different target URLs → 409 (never
 *    compared as equivalent); self-comparison → 409; unknown run → 404.
 *  B · auto-selection: most recent prior run of the SAME target with DOM
 *    module records; none → honest 'comparable: false' with reason.
 *  C · module transitions: new / gone / unchanged / changed, check and
 *    finding deltas, honest nulls when a side lacks data.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDomAnalyticsRoutes } from '../domAnalyticsApi.js';

function buildApp() {
	const routes = {};
	const app = {
		get(path, handler) { routes[path] = handler; }
	};
	return { app, routes };
}

function makeResponse() {
	const state = { statusCode: 200, bodies: [] };
	return {
		status(code) { state.statusCode = code; return this; },
		set() { return this; },
		json(body) { state.bodies.push(body); },
		get statusCode() { return state.statusCode; },
		get body() { return state.bodies[0]; }
	};
}

const domRun = (id, target, modules, startedAt = 1000) => ({
	id, targetUrl: target, startedAt,
	domIntelligence: { modules: modules.map(([id2, status, checks, findings]) => ({ id: id2, status, checks, findings })) }
});

function servicesWith(runs, list) {
	return {
		runs: {
			getAny: async id => runs.find(r => r.id === id) ?? null,
			list: async () => list ?? runs
		}
	};
}

async function compare(routes, id, query = {}) {
	const response = makeResponse();
	await routes['/api/sessions/:id/dom-analytics/compare']({ params: { id }, query }, response);
	return { status: response.statusCode, body: response.body };
}

test('A · different target URLs are never compared as equivalent (409 with reason)', async () => {
	const current = domRun('r1', 'https://x/app', [['snapshot', 'completed', { passed: 10, failed: 0 }, 0]]);
	const other = domRun('r2', 'https://y/different', [['snapshot', 'completed', { passed: 8, failed: 2 }, 1]]);
	const { app, routes } = buildApp();
	createDomAnalyticsRoutes({ services: servicesWith([current, other]), repository: null, onError: null })(app);
	const out = await compare(routes, 'r1', { with: 'r2' });
	assert.equal(out.status, 409);
	assert.match(out.body.error, /different URLs/);
});

test('A · self-comparison is rejected', async () => {
	const current = domRun('r1', 'https://x/app', [['snapshot', 'completed', { passed: 10, failed: 0 }, 0]]);
	const { app, routes } = buildApp();
	createDomAnalyticsRoutes({ services: servicesWith([current]), repository: null, onError: null })(app);
	const out = await compare(routes, 'r1', { with: 'r1' });
	assert.equal(out.status, 409);
	assert.match(out.body.error, /itself/);
});

test('A · current run without DOM module records → 409 honest reason', async () => {
	const plain = { id: 'r1', targetUrl: 'https://x/', startedAt: 1 };
	const { app, routes } = buildApp();
	createDomAnalyticsRoutes({ services: servicesWith([plain]), repository: null, onError: null })(app);
	const out = await compare(routes, 'r1', {});
	assert.equal(out.status, 409);
	assert.match(out.body.error, /no DOM module records/);
});

test('B · auto-selection picks the most recent prior compatible run of the same target', async () => {
	const current = domRun('r1', 'https://x/app', [['snapshot', 'completed', { passed: 12, failed: 0 }, 0]], 3000);
	const newerPrior = domRun('r2', 'https://x/app', [['snapshot', 'completed', { passed: 10, failed: 1 }, 1]], 2000);
	const olderPrior = domRun('r3', 'https://x/app', [['snapshot', 'completed', { passed: 5, failed: 2 }, 2]], 1000);
	const unrelated = domRun('r4', 'https://z/', [['snapshot', 'completed', { passed: 1, failed: 0 }, 0]], 2500);
	const { app, routes } = buildApp();
	createDomAnalyticsRoutes({ services: servicesWith([current, olderPrior, newerPrior, unrelated]), repository: null, onError: null })(app);
	const out = await compare(routes, 'r1', {});
	assert.equal(out.status, 200);
	assert.equal(out.body.comparable, true);
	assert.equal(out.body.autoSelected, true);
	assert.equal(out.body.previousRun.id, 'r2', 'most recent prior same-target run selected');
	assert.equal(out.body.currentRun.id, 'r1');
});

test('B · no prior compatible run → comparable: false with an honest reason (never fabricated)', async () => {
	const current = domRun('r1', 'https://x/app', [['snapshot', 'completed', { passed: 12, failed: 0 }, 0]]);
	const noDom = { id: 'r2', targetUrl: 'https://x/app', startedAt: 2000 };
	const { app, routes } = buildApp();
	createDomAnalyticsRoutes({ services: servicesWith([current, noDom]), repository: null, onError: null })(app);
	const out = await compare(routes, 'r1', {});
	assert.equal(out.status, 200);
	assert.equal(out.body.comparable, false);
	assert.match(out.body.reason, /nothing to compare/);
	assert.deepEqual(out.body.modules, []);
});

test('C · module transitions and deltas: new / unchanged / changed / gone', async () => {
	const current = domRun('r1', 'https://x/app', [
		['snapshot', 'completed', { passed: 10, failed: 2 }, 2],
		['layout', 'completed', { passed: 4, failed: 0 }, 0]
	]);
	const previous = domRun('r2', 'https://x/app', [
		['snapshot', 'completed', { passed: 8, failed: 1 }, 1],
		['dynamic', 'skipped', null, 0]
	]);
	const { app, routes } = buildApp();
	createDomAnalyticsRoutes({ services: servicesWith([current, previous]), repository: null, onError: null })(app);
	const out = await compare(routes, 'r1', { with: 'r2' });
	assert.equal(out.status, 200);
	const byId = new Map(out.body.modules.map(m => [m.moduleId, m]));
	const snapshot = byId.get('snapshot');
	assert.equal(snapshot.transition, 'unchanged');
	assert.deepEqual(snapshot.checks, { passed: 2, failed: 1 });
	assert.equal(snapshot.findings, 1);
	const layout = byId.get('layout');
	assert.equal(layout.transition, 'new');
	assert.equal(layout.checks.passed, null, 'new module has no before-side delta');
	const dynamic = byId.get('dynamic');
	assert.equal(dynamic.transition, 'gone');
	assert.equal(dynamic.statusAfter, 'absent');
});

test('A · comparison run with no DOM records → 409 with reason', async () => {
	const current = domRun('r1', 'https://x/app', [['snapshot', 'completed', { passed: 10, failed: 0 }, 0]]);
	const plain = { id: 'r2', targetUrl: 'https://x/app', startedAt: 2000 };
	const { app, routes } = buildApp();
	createDomAnalyticsRoutes({ services: servicesWith([current, plain]), repository: null, onError: null })(app);
	const out = await compare(routes, 'r1', { with: 'r2' });
	assert.equal(out.status, 409);
	assert.match(out.body.error, /no DOM module records/);
});
