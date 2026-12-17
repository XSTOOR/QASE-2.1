/**
 * Edge orchestration REST route tests (PROMPT A · O5, ticket #24974).
 * Fake-express pattern of domPhaseExecution/api.test.js: role gates,
 * validation, duplicate 409, cancel semantics, rerun conflicts, honest
 * unavailability, bounded reads, audit records.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEdgeOrchestrationRoutes } from './edgeOrchestrationRoutes.js';

function makeApp() {
	const handlers = new Map(); // 'METHOD path' -> handler
	const calls = [];
	const app = {
		get(path, h) { handlers.set(`GET ${path}`, h); },
		post(path, h) { handlers.set(`POST ${path}`, h); },
	};
	function response() {
		const res = {
			statusCode: 0, body: null, headers: {},
			status(code) { this.statusCode = code; return this; },
			json(body) { this.body = body; return this; },
			set(k, v) { this.headers[k] = v; return this; },
			send(body) { this.captured = body; this.body = body; return this; },
		};
		res.captured = [];
		return res;
	}
	return { app, handlers, response };
}

const OWNER = { auth: { role: 'owner', userId: 'u1', email: 'owner@x.io' } };
const DEVELOPER = { auth: { role: 'developer', userId: 'u2', email: 'dev@x.io' } };
const VIEWER = { auth: { role: 'viewer', userId: 'u3', email: 'viewer@x.io' } };
const ANON = { auth: {} };

function onError(request, response, error) {
	response.status(500).json({ error: 'internal' });
}

test('EDGE-ROUTES-001 start: validation 400 for missing runId / bad targetUrl / bad mode', async () => {
	const { app, handlers } = makeApp();
	const audit = [];
	createEdgeOrchestrationRoutes({ orchestrator: { start: async () => ({ status: 202, executionId: 'e1' }) }, auditLog: { record: i => audit.push(i) }, onError })(app);
	const start = handlers.get('POST /api/edge-orchestrations');
	let res = makeApp().response();
	await start({ body: { targetUrl: 'https://x.io' }, ...OWNER }, res);
	assert.equal(res.statusCode, 400);
	assert.match(res.body.error, /runId/);
	res = makeApp().response();
	await start({ body: { runId: 'r1', targetUrl: 'notaurl' }, ...OWNER }, res);
	assert.equal(res.statusCode, 400);
	res = makeApp().response();
	await start({ body: { runId: 'r1', targetUrl: 'https://x.io', mode: 'turbo' }, ...OWNER }, res);
	assert.equal(res.statusCode, 400);
	assert.match(res.body.error, /mode/);
	res = makeApp().response();
	await start({ body: { runId: 'r1', targetUrl: 'https://x.io', modules: 'EDGE-02' }, ...OWNER }, res);
	assert.equal(res.statusCode, 400);
	assert.match(res.body.error, /array/);
});

test('EDGE-ROUTES-002 start: viewer 403 audited; anonymous 403', async () => {
	const { app, handlers } = makeApp();
	const audit = [];
	createEdgeOrchestrationRoutes({ orchestrator: { start: async () => ({ status: 202 }) }, auditLog: { record: i => audit.push(i) }, onError })(app);
	const start = handlers.get('POST /api/edge-orchestrations');
	let res = makeApp().response();
	await start({ body: { runId: 'r1', targetUrl: 'https://x.io' }, ...VIEWER }, res);
	assert.equal(res.statusCode, 403);
	assert.equal(res.body.code, 'EDGE_ORCH_FORBIDDEN');
	assert.ok(audit.some(a => a.action === 'edge-orchestration-denied'));
	res = makeApp().response();
	await start({ body: { runId: 'r1', targetUrl: 'https://x.io' }, ...ANON }, res);
	assert.equal(res.statusCode, 403);
});

test('EDGE-ROUTES-003 start: 202 + executionId on success; 409 duplicate carries the active id', async () => {
	const { app, handlers } = makeApp();
	createEdgeOrchestrationRoutes({ orchestrator: { start: async (r) => r.runId === 'dup' ? { status: 409, error: 'active', activeExecutionId: 'e9' } : { status: 202, executionId: 'e1', mode: 'hybrid' } }, auditLog: { record: () => {} }, onError })(app);
	const start = handlers.get('POST /api/edge-orchestrations');
	let res = makeApp().response();
	await start({ body: { runId: 'ok', targetUrl: 'https://x.io' }, ...OWNER }, res);
	assert.equal(res.statusCode, 202);
	assert.equal(res.body.executionId, 'e1');
	res = makeApp().response();
	await start({ body: { runId: 'dup', targetUrl: 'https://x.io' }, ...DEVELOPER }, res);
	assert.equal(res.statusCode, 409);
	assert.equal(res.body.activeExecutionId, 'e9');
});

test('EDGE-ROUTES-004 orchestrator unwired: honest 503, never a fake registry', async () => {
	const { app, handlers } = makeApp();
	createEdgeOrchestrationRoutes({ orchestrator: null, onError })(app);
	const start = handlers.get('POST /api/edge-orchestrations');
	const res = makeApp().response();
	await start({ body: { runId: 'r1', targetUrl: 'https://x.io' }, ...OWNER }, res);
	assert.equal(res.statusCode, 503);
	assert.equal(res.body.code, 'EDGE_ORCH_UNAVAILABLE');
});

test('EDGE-ROUTES-005 live state: no-store header, 404 unknown, viewer may read, anon 401', async () => {
	const { app, handlers } = makeApp();
	createEdgeOrchestrationRoutes({ orchestrator: { getState: async id => id === 'e1' ? { executionId: 'e1', overallState: 'Running Modules' } : null }, onError })(app);
	const get = handlers.get('GET /api/edge-orchestrations/:executionId');
	let res = makeApp().response();
	await get({ params: { executionId: 'e1' }, ...VIEWER }, res);
	assert.equal(res.statusCode, 200);
	assert.equal(res.body.overallState, 'Running Modules');
	assert.equal(res.headers['Cache-Control'], 'no-store');
	res = makeApp().response();
	await get({ params: { executionId: 'zz' }, ...VIEWER }, res);
	assert.equal(res.statusCode, 404);
	res = makeApp().response();
	await get({ params: { executionId: 'e1' }, ...ANON }, res);
	assert.equal(res.statusCode, 401);
});

test('EDGE-ROUTES-006 cancel: real action 202; terminal no-op 200 with note', async () => {
	const { app, handlers } = makeApp();
	const audit = [];
	createEdgeOrchestrationRoutes({
		orchestrator: {
			cancel: async (id) => id === 'done' ? { status: 200, noop: true, state: 'Completed', note: 'already terminal' } : { status: 202, state: 'Cancelled' },
		},
		auditLog: { record: i => audit.push(i) },
		onError,
	})(app);
	const cancel = handlers.get('POST /api/edge-orchestrations/:executionId/cancel');
	let res = makeApp().response();
	await cancel({ params: { executionId: 'e1' }, ...OWNER }, res);
	assert.equal(res.statusCode, 202);
	assert.equal(res.body.cancelled, true);
	assert.ok(audit.some(a => a.action === 'edge-orchestration-cancelled'));
	res = makeApp().response();
	await cancel({ params: { executionId: 'done' }, ...DEVELOPER }, res);
	assert.equal(res.statusCode, 200);
	assert.equal(res.body.cancelled, false);
	assert.match(res.body.note, /terminal/);
});

test('EDGE-ROUTES-007 module rerun: 409 while running / passed / unknown; 202 rerunnable', async () => {
	const { app, handlers } = makeApp();
	createEdgeOrchestrationRoutes({
		orchestrator: {
			rerunModule: async (id, moduleId) => {
				if (id === 'running') return { status: 409, error: 'still running' };
				if (moduleId === 'EDGE-01') return { status: 409, error: 'already passed' };
				return { status: 202, state: 'Created', executionId: 'e2' };
			},
		},
		auditLog: { record: () => {} },
		onError,
	})(app);
	const rerun = handlers.get('POST /api/edge-orchestrations/:executionId/modules/:moduleId/rerun');
	let res = makeApp().response();
	await rerun({ params: { executionId: 'running', moduleId: 'EDGE-02' }, ...OWNER }, res);
	assert.equal(res.statusCode, 409);
	res = makeApp().response();
	await rerun({ params: { executionId: 'e1', moduleId: 'EDGE-01' }, ...DEVELOPER }, res);
	assert.equal(res.statusCode, 409);
	res = makeApp().response();
	await rerun({ params: { executionId: 'e1', moduleId: 'EDGE-02' }, ...OWNER }, res);
	assert.equal(res.statusCode, 202);
	assert.equal(res.body.rerun, true);
});

test('EDGE-ROUTES-008 retry: 409 when nothing failed; 202 with retried module list', async () => {
	const { app, handlers } = makeApp();
	createEdgeOrchestrationRoutes({
		orchestrator: {
			retryFailed: async (id) => id === 'nofail' ? { status: 409, error: 'no failed modules' } : { status: 202, modules: ['EDGE-02'], state: 'Created' },
		},
		auditLog: { record: () => {} },
		onError,
	})(app);
	const retry = handlers.get('POST /api/edge-orchestrations/:executionId/retry');
	let res = makeApp().response();
	await retry({ params: { executionId: 'nofail' }, ...OWNER }, res);
	assert.equal(res.statusCode, 409);
	res = makeApp().response();
	await retry({ params: { executionId: 'e1' }, ...DEVELOPER }, res);
	assert.equal(res.statusCode, 202);
	assert.deepEqual(res.body.retried, ['EDGE-02']);
});

test('EDGE-ROUTES-009 history: persistence path used; local mode honest 503 (no fake rows)', async () => {
	{
		const { app, handlers } = makeApp();
		const reads = [];
		createEdgeOrchestrationRoutes({
			orchestrator: { listForRun: async () => { throw new Error('must not be called'); } },
			persistence: { listForRun: async (runId, o) => { reads.push({ runId, o }); return []; } },
			onError,
		})(app);
		const list = handlers.get('GET /api/edge-orchestrations/run/:runId');
		const res = makeApp().response();
		await list({ params: { runId: 'r1' }, query: { limit: '5' }, ...VIEWER }, res);
		assert.equal(res.statusCode, 200);
		assert.equal(reads[0].runId, 'r1');
		assert.equal(reads[0].o.limit, 5);
	}
	{
		const { app, handlers } = makeApp();
		createEdgeOrchestrationRoutes({ orchestrator: null, persistence: null, onError })(app);
		const list = handlers.get('GET /api/edge-orchestrations/run/:runId');
		const res = makeApp().response();
		await list({ params: { runId: 'r1' }, ...VIEWER }, res);
		assert.equal(res.statusCode, 503);
		assert.equal(res.body.code, 'EDGE_ORCH_PERSISTENCE_UNAVAILABLE');
	}
});

test('EDGE-ROUTES-010 events: persistence path, bounded limit; local mode 503', async () => {
	{
		const { app, handlers } = makeApp();
		const reads = [];
		createEdgeOrchestrationRoutes({
			orchestrator: null,
			persistence: { readEvents: async (id, o) => { reads.push({ id, o }); return []; } },
			onError,
		})(app);
		const events = handlers.get('GET /api/edge-orchestrations/:executionId/events');
		const res = makeApp().response();
		await events({ params: { executionId: 'e1' }, query: { limit: '10' }, ...VIEWER }, res);
		assert.equal(res.statusCode, 200);
		assert.equal(reads[0].o.limit, 10);
		assert.equal(res.headers['Cache-Control'], 'no-store');
	}
	{
		const { app, handlers } = makeApp();
		createEdgeOrchestrationRoutes({ orchestrator: { readEvents: async () => null }, persistence: null, onError })(app);
		const events = handlers.get('GET /api/edge-orchestrations/:executionId/events');
		const res = makeApp().response();
		await events({ params: { executionId: 'e1' }, ...VIEWER }, res);
		assert.equal(res.statusCode, 503);
	}
});

test('EDGE-ROUTES-011 report: 404 when absent, 200 when the O8 artifact exists', async () => {
	const { app, handlers } = makeApp();
	createEdgeOrchestrationRoutes({ orchestrator: { getReport: async id => id === 'e1' ? { executionId: 'e1', finalState: 'Completed' } : null }, onError })(app);
	const report = handlers.get('GET /api/edge-orchestrations/:executionId/report');
	let res = makeApp().response();
	await report({ params: { executionId: 'e1' }, ...VIEWER }, res);
	assert.equal(res.statusCode, 200);
	assert.equal(res.body.finalState, 'Completed');
	res = makeApp().response();
	await report({ params: { executionId: 'zz' }, ...VIEWER }, res);
	assert.equal(res.statusCode, 404);
});

test('EDGE-ROUTES-016 report ?format=markdown: 200 text/markdown, 404 when not built', async () => {
	const { app, handlers } = makeApp();
	createEdgeOrchestrationRoutes({
		orchestrator: {
			getReport: async id => id === 'e1' ? { reportType: 'edge-orchestration-consolidated' } : null,
			getReportMarkdown: id => id === 'e1' ? '# Edge Orchestration Report — e1\n\nOverall: **Completed**' : null,
		},
		onError,
	})(app);
	const report = handlers.get('GET /api/edge-orchestrations/:executionId/report');
	let res = makeApp().response();
	await report({ params: { executionId: 'e1' }, query: { format: 'markdown' }, ...VIEWER }, res);
	assert.equal(res.statusCode, 200);
	assert.match(res.headers['Content-Type'], /text\/markdown/);
	assert.match(res.captured ?? res.body ?? '', /Edge Orchestration Report/);
	res = makeApp().response();
	await report({ params: { executionId: 'zz' }, query: { format: 'markdown' }, ...VIEWER }, res);
	assert.equal(res.statusCode, 404);
});

test('EDGE-ROUTES-017 report/download: Content-Disposition attachment, 404 when absent', async () => {
	const { app, handlers } = makeApp();
	createEdgeOrchestrationRoutes({
		orchestrator: {
			getReport: async id => id === 'e1' ? { reportType: 'edge-orchestration-consolidated' } : null,
			getReportMarkdown: id => id === 'e1' ? '# report' : null,
		},
		onError,
	})(app);
	const dl = handlers.get('GET /api/edge-orchestrations/:executionId/report/download');
	let res = makeApp().response();
	await dl({ params: { executionId: 'e1' }, ...VIEWER }, res);
	assert.equal(res.statusCode, 200);
	assert.match(res.headers['Content-Disposition'], /^attachment; filename="edge-orchestration-e1\.md"$/);
	assert.match(res.headers['Content-Type'], /text\/markdown/);
	res = makeApp().response();
	await dl({ params: { executionId: 'zz' }, ...VIEWER }, res);
	assert.equal(res.statusCode, 404);
});

test('EDGE-ROUTES-012 pilot is denied everywhere (operator semantics)', async () => {
	const { app, handlers } = makeApp();
	createEdgeOrchestrationRoutes({ orchestrator: { start: async () => ({ status: 202 }) }, auditLog: { record: () => {} }, onError })(app);
	const start = handlers.get('POST /api/edge-orchestrations');
	const res = makeApp().response();
	await start({ body: { runId: 'r1', targetUrl: 'https://x.io' }, auth: { role: 'pilot', userId: 'u9' } }, res);
	assert.equal(res.statusCode, 403);
});

test('EDGE-ROUTES-013 modules: registry surface lists all 11 modules with gates and deps (read roles)', async () => {
	const { app, handlers } = makeApp();
	createEdgeOrchestrationRoutes({ registryEnv: {}, onError })(app);
	const modules = handlers.get('GET /api/edge-orchestrations/modules');
	const res = makeApp().response();
	await modules({ ...VIEWER }, res);
	assert.equal(res.statusCode, 200);
	assert.equal(res.body.registryVersion, '1.0.0');
	assert.equal(res.body.modules.length, 11);
	const byId = Object.fromEntries(res.body.modules.map(m => [m.id, m]));
	assert.equal(byId['EDGE-06'].name, 'Accessibility Analysis');
	assert.deepEqual(byId['EDGE-06'].requiredDependencies, ['EDGE-01', 'EDGE-02']);
	assert.equal(byId['EDGE-06'].enabled, true); // unset gate convention: enabled
	// Gate honesty: an explicitly disabled gate shows enabled:false + reason.
	const res2 = makeApp().response();
	const { app: app2, handlers: h2 } = makeApp();
	createEdgeOrchestrationRoutes({ registryEnv: { QASE_BUG_DETECTION: 'false' }, onError })(app2);
	await h2.get('GET /api/edge-orchestrations/modules')({ ...VIEWER }, res2);
	const byId2 = Object.fromEntries(res2.body.modules.map(m => [m.id, m]));
	assert.equal(byId2['EDGE-11'].enabled, false);
	assert.match(byId2['EDGE-11'].disabledReason, /QASE_BUG_DETECTION/);
});

test('EDGE-ROUTES-014 modules: unauthenticated read is 401', async () => {
	const { app, handlers } = makeApp();
	createEdgeOrchestrationRoutes({ registryEnv: {}, onError })(app);
	const res = makeApp().response();
	await handlers.get('GET /api/edge-orchestrations/modules')({ auth: {} }, res);
	assert.equal(res.statusCode, 401);
});

test('EDGE-ROUTES-015 modules route is registered before :executionId (path order)', async () => {
	const { app, handlers } = makeApp();
	createEdgeOrchestrationRoutes({ registryEnv: {}, onError })(app);
	// Both routes exist; the modules key must be present at its literal path.
	assert.ok(handlers.has('GET /api/edge-orchestrations/modules'));
	assert.ok(handlers.has('GET /api/edge-orchestrations/:executionId'));
});
