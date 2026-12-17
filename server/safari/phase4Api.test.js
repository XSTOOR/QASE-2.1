/**
 * Safari DOM Phase 04 · API surface tests (ticket #23657).
 *
 * HONESTY CONTRACT: unit tests with labeled fakes (fake express app, fake
 * inspectionStore, fake auth). They prove route wiring, authorization,
 * honest empty states and pagination — NOT native Safari behavior. Live
 * validation is deferred (deviation authorized 2026-12-08).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createSafariPhase4Routes } from './phase4Api.js';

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
	createSafariPhase4Routes({ inspectionStore: store, onError })(app);
	return app;
}

function fakePhase4Data() {
	return {
		inspectionId: 'insp-p4-1',
		status: 'initialized',
		documentUrl: 'https://app.example.test/page',
		extractedAt: '2026-12-08T10:00:00.000Z',
		phase4: {
			reportVersion: 1,
			hierarchy: { rootId: 'doc-main', nodeCount: 3, tree: 'doc-main\n  iframe-a → Cross-Origin Boundary (Content Not Accessible)' },
			shadowDom: { hosts: [{ hostElementId: 'el-3', tagName: 'my-widget', status: 'open' }], closedBoundaries: [], summary: { hostCount: 1 } },
			frames: { results: [], summary: null, registrySummary: null },
			navigation: { initialUrl: 'https://app.example.test/page', finalUrl: 'https://app.example.test/page', eventCount: 1, events: [{ type: 'initial', url: 'https://app.example.test/page', at: '2026-12-08T10:00:00.000Z' }], limitations: ['WebDriver has no navigation events — URL-sampling only.'] },
			changes: { eventCount: 1, counts: { 'element-added': 1 }, events: [{ kind: 'element-added', at: '2026-12-08T10:00:01.000Z' }] }
		}
	};
}

function fakeStore({ data = fakePhase4Data() } = {}) {
	return {
		__label: 'FAKE-INSPECTION-STORE',
		phase4: async () => data,
		phase4Navigation: async ({ page = 1, pageSize = 50 } = {}) => {
			if (!data) return null;
			const events = data.phase4?.navigation?.events ?? [];
			return {
				inspectionId: data.inspectionId,
				navigation: { ...data.phase4.navigation, events: events.slice((page - 1) * pageSize, page * pageSize), total: events.length }
			};
		},
		phase4Changes: async ({ page = 1, pageSize = 50 } = {}) => {
			if (!data) return null;
			const events = data.phase4?.changes?.events ?? [];
			return {
				inspectionId: data.inspectionId,
				changes: { ...data.phase4.changes, events: events.slice((page - 1) * pageSize, page * pageSize), total: events.length }
			};
		}
	};
}

// ---------------------------------------------------------------------------
// Route wiring + read-only contract
// ---------------------------------------------------------------------------

test('routes registered under /api/safari/dom-inspection/phase4 (read-only)', () => {
	const app = wire(fakeStore());
	assert.ok(app.routes.has('GET /api/safari/dom-inspection/phase4'));
	assert.ok(app.routes.has('GET /api/safari/dom-inspection/phase4/navigation'));
	assert.ok(app.routes.has('GET /api/safari/dom-inspection/phase4/changes'));
	assert.equal([...app.routes.keys()].filter(k => k.startsWith('POST')).length, 0, 'no mutation routes — execution stays behind the controller API');
});

// ---------------------------------------------------------------------------
// Honest empty states + populated states
// ---------------------------------------------------------------------------

test('GET /phase4: latest report returned with executed:true + no-store', async () => {
	const app = wire(fakeStore());
	const response = fakeResponse();
	await app.routes.get('GET /api/safari/dom-inspection/phase4')(fakeRequest(), response);
	assert.equal(response.state.statusCode, 200);
	assert.equal(response.state.body.executed, true);
	assert.equal(response.state.body.inspectionId, 'insp-p4-1');
	assert.ok(response.state.body.phase4.hierarchy.nodeCount >= 1);
	assert.equal(response.state.headers['Cache-Control'], 'no-store');
});

test('GET /phase4: no data on record → honest empty state, never fabricated', async () => {
	const app = wire(fakeStore({ data: null }));
	const response = fakeResponse();
	await app.routes.get('GET /api/safari/dom-inspection/phase4')(fakeRequest(), response);
	assert.equal(response.state.statusCode, 200);
	assert.equal(response.state.body.executed, false);
	assert.match(response.state.body.reason, /No Safari Phase 04 advanced inspection/);
});

test('GET /phase4: 503 when the store is unwired', async () => {
	const app = wire(null);
	const response = fakeResponse();
	await app.routes.get('GET /api/safari/dom-inspection/phase4')(fakeRequest(), response);
	assert.equal(response.state.statusCode, 503);
	assert.equal(response.state.body.code, 'SAFARI_INSPECTION_UNAVAILABLE');
});

test('GET /phase4/navigation: paginated events with limitations disclosed', async () => {
	const app = wire(fakeStore());
	const response = fakeResponse();
	await app.routes.get('GET /api/safari/dom-inspection/phase4/navigation')(fakeRequest({ query: { page: '1', pageSize: '100' } }), response);
	assert.equal(response.state.statusCode, 200);
	assert.equal(response.state.body.executed, true);
	assert.equal(response.state.body.total, 1);
	assert.ok(Array.isArray(response.state.body.limitations));
});

test('GET /phase4/navigation: honest empty state when nothing on record', async () => {
	const app = wire(fakeStore({ data: null }));
	const response = fakeResponse();
	await app.routes.get('GET /api/safari/dom-inspection/phase4/navigation')(fakeRequest(), response);
	assert.equal(response.state.statusCode, 200);
	assert.equal(response.state.body.executed, false);
});

test('GET /phase4/changes: paginated change ledger with counts', async () => {
	const app = wire(fakeStore());
	const response = fakeResponse();
	await app.routes.get('GET /api/safari/dom-inspection/phase4/changes')(fakeRequest({ query: { page: '1', pageSize: '100' } }), response);
	assert.equal(response.state.statusCode, 200);
	assert.equal(response.state.body.executed, true);
	assert.equal(response.state.body.eventCount, 1);
	assert.equal(response.state.body.events.length, 1);
	assert.deepEqual(response.state.body.counts, { 'element-added': 1 });
});

// ---------------------------------------------------------------------------
// Authorization
// ---------------------------------------------------------------------------

test('auth: 401 without a session', async () => {
	const app = wire(fakeStore());
	const response = fakeResponse();
	await app.routes.get('GET /api/safari/dom-inspection/phase4')(fakeRequest({ userId: null }), response);
	assert.equal(response.state.statusCode, 401);
});

test('auth: 403 for a role outside owner/admin/developer/viewer', async () => {
	const app = wire(fakeStore());
	const response = fakeResponse();
	await app.routes.get('GET /api/safari/dom-inspection/phase4')(fakeRequest({ role: 'agent' }), response);
	assert.equal(response.state.statusCode, 403);
	assert.equal(response.state.body.code, 'SAFARI_FORBIDDEN');
});
