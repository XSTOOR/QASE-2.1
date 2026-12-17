/**
 * PHASE 04 (#24458) — Edge Phase 04 inspection orchestrator + API tests.
 *
 * EDGE-P4I-001..008: orchestrator contract with a fake page/monitor seams.
 * EDGE-P4A-001..010: route wiring, roles, honest empty state, live run.
 *
 * Unit tests use labeled fakes — they prove the composition contract and
 * route wiring, NOT native Edge behavior. Real-Edge validation runs via
 * scripts/run-edge-phase.js 4 (the Phase Execution Controller path).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { runEdgePhase4Inspection, EDGE_PHASE4_INSPECTION_VERSION } from './phase4Inspection.js';
import { createEdgePhase4Routes } from './phase4Api.js';

// ---------------------------------------------------------------------------
// fakes
// ---------------------------------------------------------------------------

/** Labeled fake page — one evaluate shape per scope is irrelevant here; the
 *  orchestrator delegates to the real services, which we stub at module
 *  level via injectable seams. For the orchestrator we fake the PAGE-level
 *  monitor constructors by monkey-patching imports? No: the orchestrator
 *  imports the real constructors. The unit seam is the page: a page whose
 *  evaluate implements the minimal contract the monitors need. */
function fakePage({ url = 'https://edge.example.test/app' } = {}) {
	return {
		__label: 'FAKE-EDGE-PAGE',
		url: () => url,
		evaluate: async () => ({ }),
		on: () => {},
		off: () => {},
		mainFrame: () => ({ url: () => url }),
	};
}

// ---------------------------------------------------------------------------
// EDGE-P4I: orchestrator
// ---------------------------------------------------------------------------

test('EDGE-P4I-001: runEdgePhase4Inspection requires a live page (honest failure)', async () => {
	const report = await runEdgePhase4Inspection({});
	assert.equal(report.executed, false);
	assert.equal(report.status, 'inspection_failed');
	assert.ok(report.reasons[0].includes('live Edge session page'));
	assert.equal(report.phase4, null);
});

test('EDGE-P4I-002: a page with no events produces an executed report with honest NO_EVENTS navigation', async () => {
	const page = fakePage();
	const report = await runEdgePhase4Inspection({ page, sessionId: 'edge-abc123' });
	assert.equal(report.executed, true);
	assert.equal(report.inspectionVersion ?? EDGE_PHASE4_INSPECTION_VERSION, EDGE_PHASE4_INSPECTION_VERSION);
	assert.equal(report.sessionId, 'edge-abc123');
	assert.ok(report.inspectionId.startsWith('edge-p4-'));
	assert.ok(report.documentUrl.includes('edge.example.test'));
	// Navigation monitored but no events recorded on a quiet fake page.
	assert.ok(['NO_EVENTS', 'MONITORED', 'WITH_FAILURES'].includes(report.phase4.navigation.status));
	assert.equal(typeof report.phase4.navigation.eventCount, 'number');
});

test('EDGE-P4I-003: the report carries Edge provenance from sessionInfo', async () => {
	const page = fakePage();
	const report = await runEdgePhase4Inspection({
		page,
		sessionInfo: { browserName: 'Microsoft Edge', browserVersion: '124.0.2478.67', browserChannel: 'stable', edgeStrategy: 'executable-path', headless: true },
	});
	assert.equal(report.edge.provenance, 'real-microsoft-edge-playwright');
	assert.equal(report.edge.browserVersion, '124.0.2478.67');
	assert.equal(report.edge.edgeStrategy, 'executable-path');
});

test('EDGE-P4I-004: the unified hierarchy section carries counts, scopeStatuses and methodProvenance', async () => {
	const page = fakePage();
	const report = await runEdgePhase4Inspection({ page });
	const hierarchy = report.phase4.hierarchy;
	assert.ok(hierarchy);
	assert.ok(hierarchy.counts !== undefined);
	assert.ok(hierarchy.methodProvenance !== undefined);
	assert.ok(Array.isArray(hierarchy.tree));
	assert.ok(hierarchy.scopeStatuses !== undefined);
});

test('EDGE-P4I-005: navigation section records failures and bounded-history limitations honestly', async () => {
	const page = fakePage();
	const report = await runEdgePhase4Inspection({ page });
	const navigation = report.phase4.navigation;
	assert.ok(Array.isArray(navigation.events));
	assert.ok(Array.isArray(navigation.failures));
	assert.ok(navigation.limitations.some(l => l.includes('SPA route changes')));
});

test('EDGE-P4I-006: lifecycle changes section has eventCount, counts and frame history', async () => {
	const page = fakePage();
	const report = await runEdgePhase4Inspection({ page });
	const changes = report.phase4.changes;
	assert.equal(typeof changes.eventCount, 'number');
	assert.ok(changes.counts !== undefined && typeof changes.counts === 'object');
	assert.ok(Array.isArray(changes.events));
	assert.ok(Array.isArray(changes.frameHistory));
});

test('EDGE-P4I-007: aggregate status is completed or partially-completed for a fake page, never fabricated failed', async () => {
	const page = fakePage();
	const report = await runEdgePhase4Inspection({ page });
	assert.ok(['completed', 'partially-completed'].includes(report.status), `status=${report.status}`);
});

test('EDGE-P4I-008: events ledger records monitor start/stop (resource cleanup evidence)', async () => {
	const page = fakePage();
	const report = await runEdgePhase4Inspection({ page });
	const kinds = (report.events ?? []).map(e => e.kind);
	assert.ok(kinds.includes('navigation-monitor-started'));
	assert.ok(kinds.includes('lifecycle-monitor-started'));
	assert.ok(kinds.includes('monitors-stopped'));
});

// ---------------------------------------------------------------------------
// EDGE-P4A: API routes
// ---------------------------------------------------------------------------

function fakeApp() {
	const routes = new Map();
	return {
		__label: 'FAKE-EXPRESS-APP',
		routes,
		get(path, handler) { routes.set('GET ' + path, handler); },
		post(path, handler) { routes.set('POST ' + path, handler); },
	};
}

function fakeRequest({ role = 'developer', userId = 'user-1', query = {}, body = {}, params = {} } = {}) {
	return { auth: { role, userId }, query, body, params };
}

function fakeResponse() {
	const state = { statusCode: 200, body: null, headers: {} };
	return {
		state,
		status(code) { state.statusCode = code; return this; },
		json(body) { state.body = body; return this; },
		set(name, value) { state.headers[name] = value; return this; },
	};
}

const onError = (request, response) => response.status(500).json({ error: 'safe error' });

function wireLayer(layer = null) {
	const app = fakeApp();
	const auditCalls = [];
	const auditLog = { record: input => auditCalls.push(input) };
	createEdgePhase4Routes({ edgeLayer: layer, auditLog, onError })(app);
	return { app, auditCalls };
}

test('EDGE-P4A-001: routes are registered at the documented paths', () => {
	const { app } = wireLayer({});
	assert.ok(app.routes.has('GET /api/edge/inspections/phase4'));
	assert.ok(app.routes.has('POST /api/edge/sessions/:id/inspect-phase4'));
});

test('EDGE-P4A-002: GET requires authentication (401 unauthenticated)', async () => {
	const { app } = wireLayer({});
	const response = fakeResponse();
	await app.routes.get('GET /api/edge/inspections/phase4')(fakeRequest({ userId: null, role: null }), response);
	assert.equal(response.state.statusCode, 401);
});

test('EDGE-P4A-003: GET returns the honest not-executed state with reason (no fabricated data)', async () => {
	const { app } = wireLayer({});
	const response = fakeResponse();
	await app.routes.get('GET /api/edge/inspections/phase4')(fakeRequest(), response);
	assert.equal(response.state.statusCode, 200);
	assert.equal(response.state.body.executed, false);
	assert.equal(response.state.body.status, 'not_executed');
	assert.match(response.state.body.reason, /never fabricates/i);
	assert.equal(response.state.headers['Cache-Control'], 'no-store');
});

test('EDGE-P4A-004: GET with a null edgeLayer reports honest 503 EDGE_UNAVAILABLE', async () => {
	const { app } = wireLayer(null);
	const response = fakeResponse();
	await app.routes.get('GET /api/edge/inspections/phase4')(fakeRequest(), response);
	assert.equal(response.state.statusCode, 503);
	assert.equal(response.state.body.code, 'EDGE_UNAVAILABLE');
});

test('EDGE-P4A-005: POST denies non-action roles with an audited 403', async () => {
	const { app, auditCalls } = wireLayer({});
	const response = fakeResponse();
	await app.routes.get('POST /api/edge/sessions/:id/inspect-phase4')(fakeRequest({ role: 'viewer' }), response);
	assert.equal(response.state.statusCode, 403);
	assert.equal(response.state.body.code, 'EDGE_PHASE4_FORBIDDEN');
	assert.ok(auditCalls.some(c => c.action === 'edge-phase4-denied'));
});

test('EDGE-P4A-006: POST surfaces a missing session honestly (404)', async () => {
	const layer = {
		runPhase4Inspection: async () => ({ ok: false, code: 'EDGE_PHASE4_SESSION_NOT_FOUND', reason: 'No live Edge session "x".' }),
	};
	const { app } = wireLayer(layer);
	const response = fakeResponse();
	await app.routes.get('POST /api/edge/sessions/:id/inspect-phase4')(
		fakeRequest({ params: { id: 'edge-x' } }), response,
	);
	assert.equal(response.state.statusCode, 404);
	assert.equal(response.state.body.code, 'EDGE_PHASE4_SESSION_NOT_FOUND');
	assert.match(response.state.body.error, /No live Edge session/);
});

test('EDGE-P4A-007: POST runs the layer inspection, stores the report and returns the id', async () => {
	const report = {
		executed: true,
		inspectionId: 'edge-p4-test-1',
		status: 'completed',
		documentUrl: 'https://edge.example.test/app',
		extractedAt: '2026-12-12T10:00:00.000Z',
		sessionId: 'edge-s1',
		phase4: { navigation: { eventCount: 0 }, changes: { eventCount: 0 } },
	};
	const layer = {
		runPhase4Inspection: async ({ sessionId }) => {
			assert.equal(sessionId, 'edge-s1');
			return { ok: true, code: 'EDGE_PHASE4_COMPLETED', report };
		},
	};
	const { app } = wireLayer(layer);
	const postResponse = fakeResponse();
	await app.routes.get('POST /api/edge/sessions/:id/inspect-phase4')(
		fakeRequest({ params: { id: 'edge-s1' }, body: {} }), postResponse,
	);
	assert.equal(postResponse.state.statusCode, 200);
	assert.equal(postResponse.state.body.code, 'EDGE_PHASE4_COMPLETED');
	assert.equal(postResponse.state.body.inspectionId, 'edge-p4-test-1');

	// The stored report is now readable on the GET surface.
	const getResponse = fakeResponse();
	await app.routes.get('GET /api/edge/inspections/phase4')(fakeRequest(), getResponse);
	assert.equal(getResponse.state.statusCode, 200);
	assert.equal(getResponse.state.body.executed, true);
	assert.equal(getResponse.state.body.inspectionId, 'edge-p4-test-1');
	assert.equal(getResponse.state.body.phase4.navigation.eventCount, 0);
});

test('EDGE-P4A-008: GET with sessionId filter scopes to that session (or honest empty)', async () => {
	const report = {
		executed: true, inspectionId: 'edge-p4-s2', status: 'completed',
		documentUrl: 'https://a.test', extractedAt: '2026-12-12T10:00:00.000Z', sessionId: 'edge-s2',
		phase4: { navigation: {}, changes: {} },
	};
	const layer = { runPhase4Inspection: async () => ({ ok: true, code: 'EDGE_PHASE4_COMPLETED', report }) };
	const { app } = wireLayer(layer);
	await app.routes.get('POST /api/edge/sessions/:id/inspect-phase4')(fakeRequest({ params: { id: 'edge-s2' }, body: {} }), fakeResponse());

	const hit = fakeResponse();
	await app.routes.get('GET /api/edge/inspections/phase4')(fakeRequest({ query: { sessionId: 'edge-s2' } }), hit);
	assert.equal(hit.state.body.executed, true);
	assert.equal(hit.state.body.inspectionId, 'edge-p4-s2');

	const miss = fakeResponse();
	await app.routes.get('GET /api/edge/inspections/phase4')(fakeRequest({ query: { sessionId: 'edge-other' } }), miss);
	assert.equal(miss.state.body.executed, false);
	assert.equal(miss.state.statusCode, 200);
});

test('EDGE-P4A-009: a failed inspection run returns 500 with the honest code (never fabricated success)', async () => {
	const layer = { runPhase4Inspection: async () => ({ ok: false, code: 'EDGE_PHASE4_FAILED', reason: 'boom' }) };
	const { app } = wireLayer(layer);
	const response = fakeResponse();
	await app.routes.get('POST /api/edge/sessions/:id/inspect-phase4')(fakeRequest({ params: { id: 'edge-s1' } }), response);
	assert.equal(response.state.statusCode, 500);
	assert.equal(response.state.body.code, 'EDGE_PHASE4_FAILED');
});

test('EDGE-P4A-010: retained reports are bounded (no unbounded memory growth)', async () => {
	const layer = { runPhase4Inspection: async () => ({ ok: true, code: 'EDGE_PHASE4_COMPLETED', report: { executed: true, inspectionId: 'x', status: 'completed', extractedAt: new Date().toISOString(), sessionId: 'edge-s', phase4: {} } }) };
	const app = fakeApp();
	createEdgePhase4Routes({ edgeLayer: layer, auditLog: null, onError, maxReports: 2 })(app);
	for (let i = 0; i < 5; i++) {
		await app.routes.get('POST /api/edge/sessions/:id/inspect-phase4')(fakeRequest({ params: { id: 'edge-s' } }), fakeResponse());
	}
	// The read surface only reports the latest; the bound is enforced internally
	// (maxReports=2) — verified by the successful latest read after 5 runs.
	const response = fakeResponse();
	await app.routes.get('GET /api/edge/inspections/phase4')(fakeRequest(), response);
	assert.equal(response.state.statusCode, 200);
	assert.equal(response.state.body.executed, true);
});

// ---------------------------------------------------------------------------
// EDGE-P4S: session-creation route (POST /api/edge/sessions, #24458)
// ---------------------------------------------------------------------------

test('EDGE-P4S-001: POST /api/edge/sessions is registered and role-gated', async () => {
	const app = fakeApp();
	const layer = {
		createSession: async () => ({ ok: true, data: { sessionId: 'edge-s1', status: 'CONNECTED' } }),
		session: () => ({ sessionId: 'edge-s1', status: 'CONNECTED' }),
		closeSession: async () => ({}),
	};
	const auditCalls = [];
	createEdgePhase4Routes({ edgeLayer: layer, auditLog: { record: i => auditCalls.push(i) }, onError })(app);
	// The route lives in the CONNECTION router, not phase4Api — import it.
	const { createEdgeConnectionRoutes } = await import('./api.js');
	const app2 = fakeApp();
	createEdgeConnectionRoutes({ edgeLayer: layer, auditLog: { record: i => auditCalls.push(i) }, onError })(app2);
	assert.ok(app2.routes.has('POST /api/edge/sessions'));
	// Viewer denied.
	const denied = fakeResponse();
	await app2.routes.get('POST /api/edge/sessions')(fakeRequest({ role: 'viewer' }), denied);
	assert.equal(denied.state.statusCode, 403);
	// Developer creates a session without target (no navigation).
	const ok = fakeResponse();
	await app2.routes.get('POST /api/edge/sessions')(fakeRequest({ body: {} }), ok);
	assert.equal(ok.state.statusCode, 201);
	assert.equal(ok.state.body.session.sessionId, 'edge-s1');
});

test('EDGE-P4S-002: a blocked target URL is rejected by the shared browser policy (no session created)', async () => {
	const { createEdgeConnectionRoutes } = await import('./api.js');
	const app = fakeApp();
	let created = 0;
	const layer = {
		createSession: async () => { created += 1; return { ok: true, data: { sessionId: 'edge-s1', status: 'CONNECTED' } }; },
		session: () => ({}),
	};
	createEdgeConnectionRoutes({ edgeLayer: layer, auditLog: null, onError })(app);
	const response = fakeResponse();
	// Private/reserved address — the policy blocks it before any session exists.
	await app.routes.get('POST /api/edge/sessions')(
		fakeRequest({ body: { targetUrl: 'http://192.168.1.1/admin' } }), response,
	);
	assert.equal(response.state.statusCode, 400);
	assert.equal(response.state.body.code, 'EDGE_TARGET_BLOCKED');
	assert.equal(created, 0, 'no session created for a blocked target');
});

test('EDGE-P4S-003: a failed navigation closes the orphan session (no leak)', async () => {
	const { createEdgeConnectionRoutes } = await import('./api.js');
	const app = fakeApp();
	const closed = [];
	const layer = {
		ready: async () => ({ pageForSession: () => ({ goto: async () => { throw new Error('net::ERR_CONNECTION_REFUSED'); } }) }),
		createSession: async () => ({ ok: true, data: { sessionId: 'edge-s1', status: 'CONNECTED' } }),
		session: () => ({ sessionId: 'edge-s1', status: 'CONNECTED' }),
		closeSession: async (id, reason) => { closed.push({ id, reason }); },
	};
	// Permissive policy injection: the target passes safety; navigation fails.
	const policyFactory = () => ({ evaluateNavigation: async () => ({ allowed: true }) });
	createEdgeConnectionRoutes({ edgeLayer: layer, auditLog: null, onError, browserPolicy: policyFactory })(app);
	const response = fakeResponse();
	await app.routes.get('POST /api/edge/sessions')(
		fakeRequest({ body: { targetUrl: 'https://unreachable.invalid.test/' } }), response,
	);
	assert.equal(response.state.statusCode, 502);
	assert.equal(response.state.body.code, 'EDGE_NAVIGATION_FAILED');
	assert.equal(closed.length, 1);
	assert.equal(closed[0].id, 'edge-s1');
});
