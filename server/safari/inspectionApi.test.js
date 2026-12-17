'use strict';
/**
 * Safari DOM Phase 03 · inspection API tests (ticket #23535).
 *
 * HONESTY CONTRACT: unit tests with labeled fakes (fake express app, fake
 * inspectionStore, fake auth). They prove route wiring, authorization,
 * honest empty states and pagination — NOT native Safari behavior. Live
 * validation is deferred (deviation authorized 2026-12-08).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createSafariInspectionRoutes } from './inspectionApi.js';
import { createSafariInspectionStore } from './inspectionStore.js';

/** Labeled fake express app capturing handler registrations. */
function fakeApp() {
	const routes = new Map();
	return {
		__label: 'FAKE-EXPRESS-APP',
		routes,
		get(path, handler) { routes.set('GET ' + path, handler); },
		post(path, handler) { routes.set('POST ' + path, handler); }
	};
}

function fakeRequest({ role = 'developer', userId = 'user-1', query = {} } = {}) {
	return { auth: { role, userId }, query };
}

function fakeResponse() {
	const state = { statusCode: 200, body: null, headers: {} };
	return {
		state,
		status(code) { state.statusCode = code; return this; },
		json(body) { state.body = body; return this; },
		set(name, value) { state.headers[name] = value; return this; }
	};
}

const onError = (request, response) => response.status(500).json({ error: 'safe error' });

function wire(store) {
	const app = fakeApp();
	createSafariInspectionRoutes({ inspectionStore: store, onError })(app);
	return app;
}

// ---------------------------------------------------------------------------
// Route wiring + honest empty states
// ---------------------------------------------------------------------------

test('routes registered under /api/safari/dom-inspection (read-only)', () => {
	const app = wire({ latest: async () => null, elements: async () => null, restrictions: async () => null });
	assert.ok(app.routes.has('GET /api/safari/dom-inspection'));
	assert.ok(app.routes.has('GET /api/safari/dom-inspection/elements'));
	assert.ok(app.routes.has('GET /api/safari/dom-inspection/restrictions'));
	assert.equal([...app.routes.keys()].filter(k => k.startsWith('POST')).length, 0, 'no mutation routes — execution stays behind the controller API');
});

test('no inspection on record → honest empty state (executed:false, never fabricated)', async () => {
	const app = wire({ latest: async () => null, elements: async () => null, restrictions: async () => null });
	const res = fakeResponse();
	await app.routes.get('GET /api/safari/dom-inspection')(fakeRequest(), res);
	assert.equal(res.state.statusCode, 200);
	assert.equal(res.state.body.executed, false);
	assert.equal(res.state.body.status, 'not_executed');
	assert.match(res.state.body.reason, /macOS WebDriver endpoint/);
	assert.ok(!('inspection' in res.state.body));
});

test('elements endpoint empty state carries pagination echo', async () => {
	const app = wire({ latest: async () => null, elements: async () => null, restrictions: async () => null });
	const res = fakeResponse();
	await app.routes.get('GET /api/safari/dom-inspection/elements')(fakeRequest({ query: { page: 3, pageSize: 25 } }), res);
	assert.equal(res.state.statusCode, 200);
	assert.equal(res.state.body.executed, false);
	assert.equal(res.state.body.page, 3);
	assert.equal(res.state.body.pageSize, 25);
});

test('populated store surfaces real records (labeled fake data)', async () => {
	const elements = [{ elementId: 'safari-el-0', tagName: 'div' }, { elementId: 'safari-el-1', tagName: 'button' }];
	const app = wire({
		latest: async () => ({ inspectionId: 'insp-1', documentUrl: 'https://example.com/target', extractedAt: '2026-12-08T00:00:00.000Z', elementCount: 2, restrictionCount: 1, summary: { inspectionStatus: 'partially completed' }, selectorSummary: { 'valid-unique': 2 } }),
		elements: async ({ page, pageSize }) => ({ inspectionId: 'insp-1', status: 'initialized', elements: elements.slice(0, pageSize), total: 2, page, pageSize }),
		restrictions: async () => ({ inspectionId: 'insp-1', status: 'initialized', restrictions: [{ contextId: 'ctx-frame-1', reason: 'cross-origin iframe: access restricted by browser security policy' }] })
	});
	const summaryRes = fakeResponse();
	await app.routes.get('GET /api/safari/dom-inspection')(fakeRequest(), summaryRes);
	assert.equal(summaryRes.state.body.executed, true);
	assert.equal(summaryRes.state.body.inspection.inspectionId, 'insp-1');
	assert.equal(summaryRes.state.body.inspection.elementCount, 2);
	assert.equal(summaryRes.state.body.inspection.summary.inspectionStatus, 'partially completed');

	const elementsRes = fakeResponse();
	await app.routes.get('GET /api/safari/dom-inspection/elements')(fakeRequest({ query: { page: 1, pageSize: 1 } }), elementsRes);
	assert.equal(elementsRes.state.body.elements.length, 1);
	assert.equal(elementsRes.state.body.total, 2);

	const restrictionsRes = fakeResponse();
	await app.routes.get('GET /api/safari/dom-inspection/restrictions')(fakeRequest(), restrictionsRes);
	assert.equal(restrictionsRes.state.body.count, 1);
	assert.match(restrictionsRes.state.body.restrictions[0].reason, /cross-origin/);
});

test('pagination caps at MAX_PAGE_SIZE and clamps page', async () => {
	let captured = null;
	const app = wire({
		latest: async () => null,
		elements: async ({ page, pageSize }) => { captured = { page, pageSize }; return { elements: [], total: 0, page, pageSize }; },
		restrictions: async () => null
	});
	const res = fakeResponse();
	await app.routes.get('GET /api/safari/dom-inspection/elements')(fakeRequest({ query: { page: '-2', pageSize: '99999' } }), res);
	assert.equal(captured.page, 1, 'negative page clamps to 1');
	assert.equal(captured.pageSize, 200, 'oversized page size caps at 200');
});

// ---------------------------------------------------------------------------
// Authorization
// ---------------------------------------------------------------------------

test('unauthenticated requests get 401; unknown roles 403', async () => {
	const app = wire({ latest: async () => null, elements: async () => null, restrictions: async () => null });
	const noAuth = fakeResponse();
	await app.routes.get('GET /api/safari/dom-inspection')(fakeRequest({ role: null, userId: null }), noAuth);
	assert.equal(noAuth.state.statusCode, 401);

	const badRole = fakeResponse();
	await app.routes.get('GET /api/safari/dom-inspection')(fakeRequest({ role: 'guest' }), badRole);
	assert.equal(badRole.state.statusCode, 403);
	assert.equal(badRole.state.body.code, 'SAFARI_FORBIDDEN');
});

test('viewer can read Safari inspection data', async () => {
	const app = wire({ latest: async () => null, elements: async () => null, restrictions: async () => null });
	const res = fakeResponse();
	await app.routes.get('GET /api/safari/dom-inspection')(fakeRequest({ role: 'viewer' }), res);
	assert.equal(res.state.statusCode, 200, 'viewer read allowed (honest empty state)');
});

test('missing store → 503 SAFARI_INSPECTION_UNAVAILABLE (never fake data)', async () => {
	const app = wire(null);
	const res = fakeResponse();
	await app.routes.get('GET /api/safari/dom-inspection')(fakeRequest(), res);
	assert.equal(res.state.statusCode, 503);
	assert.equal(res.state.body.code, 'SAFARI_INSPECTION_UNAVAILABLE');
});

// ---------------------------------------------------------------------------
// Store provider (labeled fake runs store)
// ---------------------------------------------------------------------------

function fakeRunsStore({ sessions = [] } = {}) {
	return {
		__label: 'FAKE-RUNS-STORE',
		listAll: () => sessions.map((s, i) => ({ id: s.id ?? 'run-' + i })),
		getAny: async (id) => sessions.find(s => (s.id ?? '') === id) ?? null
	};
}

test('store surfaces only Safari-tagged payloads — Chrome inspections excluded', async () => {
	const chromeSession = {
		id: 'run-chrome',
		domInspections: [{ inspectionId: 'chrome-insp' }],
		domIntelInspections: { 'chrome-insp': { inspectionId: 'chrome-insp', elements: [{ elementId: 'chrome-el' }], identity: { browser: 'Chrome', launchedEngine: 'chromium' } } }
	};
	const safariSession = {
		id: 'run-safari',
		domInspections: [{ inspectionId: 'safari-insp' }],
		domIntelInspections: { 'safari-insp': { inspectionId: 'safari-insp', elements: [{ elementId: 'safari-el-0' }], restrictions: [], status: { inspectionStatus: 'completed' }, identity: { browser: 'Safari', launchedEngine: 'safari' } } }
	};
	const store = createSafariInspectionStore({ runs: fakeRunsStore({ sessions: [chromeSession, safariSession] }) });
	const latest = await store.latest();
	assert.equal(latest.inspectionId, 'safari-insp', 'Chrome payload never surfaced through the Safari API');
	const elements = await store.elements({ page: 1, pageSize: 10 });
	assert.equal(elements.total, 1);
	assert.equal(elements.elements[0].elementId, 'safari-el-0');
});

test('store with no Safari inspections resolves null (honest empty state)', async () => {
	const store = createSafariInspectionStore({ runs: fakeRunsStore({ sessions: [] }) });
	assert.equal(await store.latest(), null);
	assert.equal(await store.elements({ page: 1, pageSize: 10 }), null);
	assert.equal(await store.restrictions(), null);
});
