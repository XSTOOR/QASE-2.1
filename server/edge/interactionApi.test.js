/**
 * Edge DOM Phase 08 · interaction API tests (ticket #24494).
 *
 * EDGE-API-001..012 unit tests run against a LABELED FAKE HTTP surface
 * (fakeApp/fakeRequest/fakeResponse, the phase4Api test pattern) with a
 * fake run service — they prove role gating, honest unavailable states,
 * bounded run lists and body handling. They do NOT hit a live server.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEdgeInteractionRoutes } from './interactionApi.js';
import { EDGE_INTERACTION_CATEGORIES, EDGE_INTERACTION_MODES } from './interactionVocabulary.js';

const CONFIG = { enabled: true, screenshotMode: 'failures', actionTimeoutMs: 500, stepTimeoutMs: 2000, maxSteps: 50, retries: 1 };

function fakeApp() {
	const routes = [];
	return {
		routes,
		get(path, handler) { routes.push(['GET', path, handler]); },
		post(path, handler) { routes.push(['POST', path, handler]); },
	};
}

function fakeResponse() {
	const captured = { statusCode: null, headers: {}, body: null, jsonPayload: null };
	return {
		get statusCode() { return captured.statusCode; },
		set(name, value) { captured.headers[name] = value; },
		status(code) { captured.statusCode = code; return this; },
		json(payload) { captured.jsonPayload = payload; captured.body = JSON.stringify(payload); return this; },
		get __captured() { return captured; },
	};
}

function fakeRequest({ method = 'GET', path = '/', body = null, auth = null, params = {} }) {
	const chunks = body !== null ? [Buffer.from(JSON.stringify(body))] : [];
	return {
		method, url: path, auth, params,
		[Symbol.asyncIterator]: async function* () { for (const chunk of chunks) yield chunk; },
	};
}

function fakeRunService({ runResult } = {}) {
	const runCalls = [];
	return {
		modes: EDGE_INTERACTION_MODES,
		run: async (params) => {
			runCalls.push(params);
			return runResult ?? {
				ok: true, status: 'initialized', data: {
					runId: params.identity.runId, mode: params.mode, status: 'completed',
					summary: { total: 0, byStatus: {} }, stepRecords: [],
					startedAt: Date.now(), finishedAt: Date.now(),
					browser: { browser: 'Microsoft Edge' }, notes: [],
				},
			};
		},
		reportFor: () => null,
		runCalls,
	};
}

function mount({ runService = fakeRunService(), auditLog = null, config = CONFIG } = {}) {
	const app = fakeApp();
	createEdgeInteractionRoutes({ interactionRunService: runService, auditLog, onError: null, config })(app);
	return app;
}

function route(app, method, path) {
	const entry = app.routes.find(([m, p]) => m === method && p === path);
	if (!entry) return null;
	return entry[2];
}

async function call(app, method, path, { body = null, auth = null } = {}) {
	const handler = route(app, method, path);
	const request = fakeRequest({ method, path, body, auth });
	const response = fakeResponse();
	if (!handler) return { handled: false, response };
	await handler(request, response);
	return { handled: true, response };
}

const VIEWER = { userId: 'u1', role: 'viewer', email: 'v@example.com' };
const DEVELOPER = { userId: 'u2', role: 'developer', email: 'd@example.com' };

test('EDGE-API-001: config read requires any authenticated role', async () => {
	const app = mount();
	const anon = await call(app, 'GET', '/api/edge/interactions/config', { auth: null });
	assert.equal(anon.response.statusCode, 403);
	const viewer = await call(app, 'GET', '/api/edge/interactions/config', { auth: VIEWER });
	assert.equal(viewer.response.statusCode, 200);
	assert.equal(viewer.response.__captured.jsonPayload.config.enabled, true);
	assert.deepEqual(viewer.response.__captured.jsonPayload.modes, [...EDGE_INTERACTION_MODES]);
});

test('EDGE-API-002: unavailable service ⇒ honest 503, never fabricated', async () => {
	const app = mount({ runService: null });
	const result = await call(app, 'GET', '/api/edge/interactions/config', { auth: VIEWER });
	assert.equal(result.response.statusCode, 503);
	assert.equal(result.response.__captured.jsonPayload.code, 'EDGE_INTERACTION_UNAVAILABLE');
	assert.match(result.response.__captured.jsonPayload.error, /No results are fabricated/);
});

test('EDGE-API-003: categories route returns the 17 subcategories', async () => {
	const app = mount();
	const result = await call(app, 'GET', '/api/edge/interactions/categories', { auth: VIEWER });
	assert.equal(result.response.statusCode, 200);
	assert.equal(result.response.__captured.jsonPayload.categories.length, 17);
	assert.ok(result.response.__captured.jsonPayload.categories.some(c => c.id === 'buttons'));
});

test('EDGE-API-004: runs list starts honest-empty', async () => {
	const app = mount();
	const result = await call(app, 'GET', '/api/edge/interactions/runs', { auth: VIEWER });
	assert.equal(result.response.statusCode, 200);
	assert.equal(result.response.__captured.jsonPayload.count, 0);
	assert.deepEqual(result.response.__captured.jsonPayload.runs, []);
});

test('EDGE-API-005: run POST requires owner/admin/developer', async () => {
	const app = mount();
	const viewerDenied = await call(app, 'POST', '/api/edge/interactions/run', { body: { mode: 'steps' }, auth: VIEWER });
	assert.equal(viewerDenied.response.statusCode, 403);
	assert.equal(viewerDenied.response.__captured.jsonPayload.code, 'EDGE_INTERACTION_FORBIDDEN');
	const developer = await call(app, 'POST', '/api/edge/interactions/run', { body: { mode: 'steps', steps: [] }, auth: DEVELOPER });
	assert.equal(developer.response.statusCode, 200);
});

test('EDGE-API-006: run POST passes mode, steps, category, policy to the service', async () => {
	const runService = fakeRunService();
	const app = mount({ runService });
	await call(app, 'POST', '/api/edge/interactions/run', { body: { mode: 'category', category: 'buttons', steps: [{ test_case_id: 't1' }], policy: { failurePolicy: 'abort' } }, auth: DEVELOPER });
	assert.equal(runService.runCalls.length, 1);
	assert.equal(runService.runCalls[0].mode, 'category');
	assert.equal(runService.runCalls[0].category, 'buttons');
	assert.equal(runService.runCalls[0].steps.length, 1);
	assert.equal(runService.runCalls[0].policy.failurePolicy, 'abort');
	assert.match(runService.runCalls[0].identity.runId, /^edge-ir-/);
});

test('EDGE-API-007: run POST indexes the report for the runs list', async () => {
	const app = mount();
	await call(app, 'POST', '/api/edge/interactions/run', { body: { mode: 'steps', steps: [] }, auth: DEVELOPER });
	const list = await call(app, 'GET', '/api/edge/interactions/runs', { auth: VIEWER });
	assert.equal(list.response.__captured.jsonPayload.count, 1);
	assert.equal(list.response.__captured.jsonPayload.runs[0].mode, 'steps');
	assert.equal(list.response.__captured.jsonPayload.runs[0].browser.browser, 'Microsoft Edge');
});

test('EDGE-API-008: invalid JSON body ⇒ honest 400', async () => {
	const app = mount();
	const handler = route(app, 'POST', '/api/edge/interactions/run');
	const request = fakeRequest({ method: 'POST', path: '/api/edge/interactions/run', auth: DEVELOPER });
	// Corrupt the body stream.
	request[Symbol.asyncIterator] = async function* () { yield Buffer.from('{not json'); };
	const response = fakeResponse();
	await handler(request, response);
	assert.equal(response.statusCode, 400);
	assert.equal(response.__captured.jsonPayload.code, 'EDGE_INTERACTION_BAD_REQUEST');
});

test('EDGE-API-009: blocked run result maps to 503 with the honest reason', async () => {
	const runService = fakeRunService({ runResult: { ok: false, status: 'blocked', reason: 'Edge interaction testing is disabled', data: null } });
	const app = mount({ runService });
	const result = await call(app, 'POST', '/api/edge/interactions/run', { body: {}, auth: DEVELOPER });
	assert.equal(result.response.statusCode, 503);
	assert.match(result.response.__captured.jsonPayload.reason, /disabled/);
});

test('EDGE-API-010: unknown run id ⇒ honest 404', async () => {
	const app = mount();
	const handler = route(app, 'GET', '/api/edge/interactions/runs/:runId');
	const request = fakeRequest({ method: 'GET', path: '/api/edge/interactions/runs/no-such-run', auth: VIEWER, params: { runId: 'no-such-run' } });
	const response = fakeResponse();
	await handler(request, response);
	assert.equal(response.statusCode, 404);
	assert.equal(response.__captured.jsonPayload.code, 'EDGE_INTERACTION_RUN_NOT_FOUND');
});

test('EDGE-API-011: role denials are audited; audit failures never break the request', async () => {
	const records = [];
	const auditLog = { record: (entry) => { records.push(entry); } };
	const app = mount({ auditLog });
	await call(app, 'POST', '/api/edge/interactions/run', { body: {}, auth: VIEWER });
	assert.equal(records.length, 1);
	assert.equal(records[0].outcome, 'denied');
	// Broken audit does not break the request path.
	const broken = { record: () => { throw new Error('audit store down'); } };
	const app2 = mount({ auditLog: broken });
	const denied = await call(app2, 'GET', '/api/edge/interactions/config', { auth: null });
	assert.equal(denied.response.statusCode, 403);
});

test('EDGE-API-012: runs list is bounded (max 10)', async () => {
	const app = mount();
	for (let i = 0; i < 12; i += 1) {
		await call(app, 'POST', '/api/edge/interactions/run', { body: { mode: 'steps', steps: [] }, auth: DEVELOPER });
	}
	const list = await call(app, 'GET', '/api/edge/interactions/runs', { auth: VIEWER });
	assert.equal(list.response.__captured.jsonPayload.count, 10);
});
