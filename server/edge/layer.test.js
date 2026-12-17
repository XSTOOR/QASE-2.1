/**
 * PHASE 02 (#24437) — composed Edge layer + /api/edge route tests
 * (EDGE-LYR-*, EDGE-API-*). Unit-level with a fake Express app + fake
 * adapter/browser; plus the API role-gating and honesty contract.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createEdgeConnectionRoutes } from './api.js';
import { createEdgeLayer } from './layer.js';

/** Minimal fake Express app capturing route registrations. */
function fakeApp() {
	const routes = new Map();
	return {
		routes,
		get: (path, handler) => routes.set(`GET ${path}`, handler),
		post: (path, handler) => routes.set(`POST ${path}`, handler),
	};
}

function fakeResponse() {
	const res = {
		statusCode: 200,
		body: null,
		headers: {},
		status(code) { this.statusCode = code; return this; },
		json(payload) { this.body = payload; return this; },
		set(name, value) { this.headers[name] = value; return this; },
		get headersSent() { return this._sent ?? false; },
	};
	return res;
}

const OWNER = { auth: { role: 'owner', userId: 'u-owner', email: 'owner@test' } };
const DEV = { auth: { role: 'developer', userId: 'u-dev', email: 'dev@test' } };
const VIEWER = { auth: { role: 'viewer', userId: 'u-view', email: 'view@test' } };
const ANON = { auth: null };

/** Fake playwright chromium + registry for the layer. */
function fakeDeps({ registryPresent = true } = {}) {
	const browsers = [];
	return {
		registryEntry: async () => registryPresent
			? { status: 'present', executablePath: '/workspace/.local-browsers/edge/opt/microsoft/msedge/microsoft-edge', version: '124.0.2478.67' }
			: { status: 'absent' },
		playwright: {
			chromium: {
				launch: async ({ executablePath, channel }) => {
					// Model the real host: the Playwright 'msedge' channel does NOT
					// resolve to real Edge here — only the explicit executable launch
					// succeeds (the resolver falls through honestly).
					if (channel) throw new Error(`channel ${channel} not found`);
					const browser = {
						_launchedFrom: executablePath,
						isConnected: () => true,
						version: async () => '124.0.2478.67',
						newContext: async (options = {}) => ({
							options,
							newPage: async () => ({
								setDefaultNavigationTimeout() {}, setDefaultTimeout() {},
								evaluate: async () => true,
								goto: async () => ({}),
								close: async () => {},
								isClosed: () => false,
								context: () => ({ newCDPSession: async () => fakeCdp() }),
							}),
							close: async () => {},
						}),
						close: async () => { browsers.closed = true; },
					};
					browsers.push(browser);
					return browser;
				},
			},
		},
		browsers,
	};
}

function fakeCdp() {
	const sessionDetached = { detached: false };
	return {
		send: async (method) => {
			if (/\.enable$/.test(method)) return { ok: true };
			if (method === 'DOM.definitelyNotAMethod') throw new Error("DOM.definitelyNotAMethod wasn't found");
			return { ok: true, result: { ok: true } };
		},
		detach: async () => { sessionDetached.detached = true; },
		_detached: sessionDetached,
	};
}

async function buildLayer(env = {}, deps = fakeDeps()) {
	return createEdgeLayer({
		env: { QASE_EDGE_ENABLED: 'true', ...env },
		canExecute: file => file === '/workspace/.local-browsers/edge/opt/microsoft/msedge/microsoft-edge',
		registryEntry: deps.registryEntry,
		playwright: deps.playwright,
		logger: { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} },
	});
}

// ---------------------------------------------------------------- layer

test('EDGE-LYR-001 status() is launch-free and honest when the layer is disabled', async () => {
	const layer = await createEdgeLayer({ env: {}, registryEntry: async () => ({ status: 'present', executablePath: '/edge', version: '124' }), playwright: { chromium: { launch: async () => { throw new Error('must not launch'); } } } });
	const status = await layer.status();
	assert.equal(status.enabled, false);
	assert.equal(status.browser.status, 'NOT_CONFIGURED');
	assert.equal(status.sessions.active, 0);
	assert.equal(status.connection.status, 'initialized');
});

test('EDGE-LYR-002 status() reports real Edge executable availability (launch-free)', async () => {
	const layer = await buildLayer();
	const status = await layer.status();
	assert.equal(status.enabled, true);
	assert.equal(status.browser.name, 'Microsoft Edge');
	assert.equal(status.browser.status, 'AVAILABLE');
	assert.equal(status.browser.evidenceTier, 'executable_detected');
	assert.equal(status.browser.version, '124.0.2478.67');
	assert.equal(status.browser.executablePath, '/workspace/.local-browsers/edge/opt/microsoft/msedge/microsoft-edge');
});

test('EDGE-LYR-003 connect() launches through bounded retry; status upgrades to connection_established', async () => {
	const deps = fakeDeps();
	const layer = await buildLayer({}, deps);
	const connected = await layer.connect();
	assert.equal(connected.status, 'ready_for_next_phase');
	assert.equal(connected.attempts, 1);
	const status = await layer.status();
	assert.equal(status.connection.status, 'ready_for_next_phase');
	assert.equal(status.browser.evidenceTier, 'connection_established');
	assert.equal(status.browser.version, '124.0.2478.67');
	// Launched from the REAL registry executable, never Chromium.
	assert.equal(deps.browsers[0]._launchedFrom, '/workspace/.local-browsers/edge/opt/microsoft/msedge/microsoft-edge');
	await layer.disconnect();
});

test('EDGE-LYR-004 session lifecycle through the layer: create → health → close', async () => {
	const deps = fakeDeps();
	const layer = await buildLayer({}, deps);
	await layer.connect();
	const created = await layer.createSession({ sessionKey: 'lyr-004', phaseId: 'edge-dom-02', ownerUserId: 'u-dev' });
	assert.equal(created.ok, true);
	const record = layer.session(created.data.sessionId);
	assert.equal(record.ownerUserId, 'u-dev');
	assert.equal(record.phaseId, 'edge-dom-02');

	const health = await layer.health(created.data.sessionId);
	assert.equal(health.status, 'HEALTHY');
	assert.equal(layer.session(created.data.sessionId).healthStatus, 'HEALTHY');

	const sessions = layer.sessions();
	assert.equal(sessions.length, 1);
	await layer.disconnect();
	assert.equal(layer.sessions().every(s => ['CLOSED', 'FAILED'].includes(s.status)), true);
});

test('EDGE-LYR-005 capabilities(): browser + channels + honest CDP (none attached)', async () => {
	const layer = await buildLayer({ QASE_EDGE_CHANNELS: 'stable,beta,dev,canary' });
	const caps = await layer.capabilities();
	assert.equal(caps.browser.status, 'AVAILABLE');
	const stable = caps.channels.find(c => c.name === 'stable');
	assert.equal(stable.status, 'AVAILABLE');
	const beta = caps.channels.find(c => c.name === 'beta');
	assert.equal(beta.status, 'NOT_INSTALLED');
	assert.deepEqual(caps.cdp, {});
});

test('EDGE-LYR-006 attachCdp creates a capability-aware CDP service per session', async () => {
	const deps = fakeDeps();
	const layer = await buildLayer({}, deps);
	await layer.connect();
	const created = await layer.createSession({ sessionKey: 'cdp-attach' });
	const attach = await layer.attachCdp(created.data.sessionId);
	assert.equal(attach.ok, true);
	const service = layer.cdpFor(created.data.sessionId);
	assert.ok(service);
	const caps = service.capabilities();
	assert.ok(caps.supported.includes('DOM'));
	// Idempotent: second attach returns the same service.
	const again = await layer.attachCdp(created.data.sessionId);
	assert.equal(again.alreadyInitialized, true);
	assert.equal(again.service, service);
	await layer.disconnect();
});

// ---------------------------------------------------------------- routes

test('EDGE-API-001 routes registered: status/connect/disconnect/sessions/session/health/capabilities', async () => {
	const layer = await buildLayer();
	const routes = new Map();
	createEdgeConnectionRoutes({ edgeLayer: layer, onError: () => {} })(fakeRoutesApp(routes));
	const expected = [
		'GET /api/edge/status', 'POST /api/edge/connect', 'POST /api/edge/disconnect',
		'GET /api/edge/sessions', 'GET /api/edge/sessions/:id', 'POST /api/edge/sessions/:id/health',
		'GET /api/edge/capabilities',
	];
	for (const route of expected) assert.ok(routes.has(route), route);
});

function fakeRoutesApp(routes) {
	return {
		get: (path, handler) => routes.set(`GET ${path}`, handler),
		post: (path, handler) => routes.set(`POST ${path}`, handler),
	};
}

test('EDGE-API-002 status: viewer can read; anonymous gets 401', async () => {
	const layer = await buildLayer();
	const routes = new Map();
	createEdgeConnectionRoutes({ edgeLayer: layer, onError: () => {} })(fakeRoutesApp(routes));

	const resViewer = fakeResponse();
	await routes.get('GET /api/edge/status')(VIEWER, resViewer);
	assert.equal(resViewer.statusCode, 200);
	assert.equal(resViewer.body.code, 'EDGE_STATUS');
	assert.equal(resViewer.headers['Cache-Control'], 'no-store');

	const resAnon = fakeResponse();
	await routes.get('GET /api/edge/status')(ANON, resAnon);
	assert.equal(resAnon.statusCode, 401);
});

test('EDGE-API-003 connect: role-gated — viewer denied with audit record; developer allowed', async () => {
	const audits = [];
	const auditLog = { record: (entry) => audits.push(entry) };
	const deps = fakeDeps();
	const layer = await buildLayer({}, deps);
	const routes = new Map();
	createEdgeConnectionRoutes({ edgeLayer: layer, auditLog, onError: () => {} })(fakeRoutesApp(routes));

	const resViewer = fakeResponse();
	await routes.get('POST /api/edge/connect')(VIEWER, resViewer);
	assert.equal(resViewer.statusCode, 403);
	assert.equal(resViewer.body.code, 'EDGE_FORBIDDEN');
	assert.equal(audits.filter(a => a.action === 'edge-denied').length, 1);

	const resDev = fakeResponse();
	await routes.get('POST /api/edge/connect')(DEV, resDev);
	assert.equal(resDev.statusCode, 200);
	assert.equal(resDev.body.status, 'ready_for_next_phase');
	await layer.disconnect();
});

test('EDGE-API-004 session reads are ownership-scoped; detail 404 for unknown ids', async () => {
	const audits = [];
	const deps = fakeDeps();
	const layer = await buildLayer({}, deps);
	const routes = new Map();
	createEdgeConnectionRoutes({ edgeLayer: layer, auditLog: { record: e => audits.push(e) }, onError: () => {} })(fakeRoutesApp(routes));
	await routes.get('POST /api/edge/connect')(OWNER, fakeResponse());

	const created = await layer.createSession({ sessionKey: 'api-004', ownerUserId: 'u-dev' });
	const sessionId = created.data.sessionId;
	const sessionDetailHandler = routes.get('GET /api/edge/sessions/:id');

	// Owner reads any session.
	const resOwner = fakeResponse();
	await sessionDetailHandler({ ...OWNER, params: { id: sessionId } }, resOwner);
	assert.equal(resOwner.statusCode, 200);
	// The owning developer reads it.
	const resDev = fakeResponse();
	await sessionDetailHandler({ ...DEV, params: { id: sessionId } }, resDev);
	assert.equal(resDev.statusCode, 200);
	// Unknown id → 404.
	const resUnknown = fakeResponse();
	await sessionDetailHandler({ auth: { role: 'owner', userId: 'u-owner' }, params: { id: 'edge-nope' } }, resUnknown);
	assert.equal(resUnknown.statusCode, 404);
	await layer.disconnect();
});

test('EDGE-API-005 honest 503 when the layer is unavailable', async () => {
	const routes = new Map();
	createEdgeConnectionRoutes({ edgeLayer: null, onError: () => {} })(fakeRoutesApp(routes));
	const res = fakeResponse();
	await routes.get('GET /api/edge/status')({ auth: { role: 'owner', userId: 'u-owner' } }, res);
	assert.equal(res.statusCode, 503);
	assert.equal(res.body.code, 'EDGE_UNAVAILABLE');
});

test('EDGE-API-006 health route: one bounded check against a live session', async () => {
	const deps = fakeDeps();
	const layer = await buildLayer({}, deps);
	const routes = new Map();
	createEdgeConnectionRoutes({ edgeLayer: layer, onError: () => {} })(fakeRoutesApp(routes));
	await routes.get('POST /api/edge/connect')(OWNER, fakeResponse());
	const created = await layer.createSession({ sessionKey: 'api-health' });

	const res = fakeResponse();
	await routes.get('POST /api/edge/sessions/:id/health')({ auth: { role: 'developer', userId: 'u-dev' }, params: { id: created.data.sessionId } }, res);
	assert.equal(res.statusCode, 200);
	assert.equal(res.body.status, 'HEALTHY');

	const res404 = fakeResponse();
	await routes.get('POST /api/edge/sessions/:id/health')({ auth: { role: 'owner', userId: 'u-owner' }, params: { id: 'edge-nope' } }, res404);
	assert.equal(res404.statusCode, 404);
	await layer.disconnect();
});

test('EDGE-API-007 capabilities route: real browser + channel discovery surface', async () => {
	const layer = await buildLayer({ QASE_EDGE_CHANNELS: 'stable,beta,dev,canary' });
	const routes = new Map();
	createEdgeConnectionRoutes({ edgeLayer: layer, onError: () => {} })(fakeRoutesApp(routes));
	const res = fakeResponse();
	await routes.get('GET /api/edge/capabilities')(VIEWER, res);
	assert.equal(res.statusCode, 200);
	assert.equal(res.body.browser.status, 'AVAILABLE');
	assert.equal(res.body.channels.length, 4);
});
