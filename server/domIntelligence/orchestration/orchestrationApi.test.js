/**
 * Orchestration history API tests (Prompt A O6 #23626).
 *
 * Verifies the three routes over a fake runs store carrying REAL-shaped
 * session.domIntelligence payloads: role gating, honest empty state,
 * newest-first ordering, filters, detail 404s, and no-fabrication when the
 * store has no orchestration data at all.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createOrchestrationApi } from './orchestrationApi.js';

function fakeSessions() {
	const now = Date.now();
	return [
		{
			id: 'run-1', projectId: 'p1', targetUrl: 'https://example.com/a',
			startedAt: now - 5000, completedAt: now - 1000,
			domIntelligence: {
				executionId: 'domexec-aaa', status: 'completed',
				modules: [
					{ id: 'dom-inspection', status: 'completed', startedAt: now - 4000, completedAt: now - 3000, durationMs: 1000, findings: 2, checks: { total: 5, failed: 1 } },
					{ id: 'css-layout', status: 'skipped', reason: 'disabled by flag' }
				],
				findings: { total: 2, duplicatesMerged: 1, bySeverity: { high: 1 } },
				evidence: ['ART-1', 'ART-2']
			}
		},
		{
			id: 'run-2', projectId: 'p1', targetUrl: 'https://example.com/b',
			startedAt: now - 100000, completedAt: now - 90000,
			domIntelligence: {
				executionId: 'domexec-bbb', status: 'failed',
				modules: [
					{ id: 'dom-inspection', status: 'failed', startedAt: now - 99000, completedAt: now - 98000, durationMs: 1000, reason: 'navigation failed' }
				],
				findings: { total: 0 }
			}
		},
		// A plain run with NO orchestration data — must never appear.
		{ id: 'run-plain', targetUrl: 'https://example.com/c', startedAt: now, completedAt: now }
	];
}

function makeApp({ sessions = fakeSessions(), auth = { userId: 'u1', role: 'owner' } } = {}) {
	const onError = (request, response) => response.status(500).json({ error: 'handler error' });
	const runs = {
		// ASYNC listAll — the real services.runs.listAll shape (regression:
		// an earlier version treated the returned promise as an array and
		// always saw zero rows against the real store).
		listAll: async () => sessions.map(s => ({ id: s.id })),
		getAny: async (id) => sessions.find(s => s.id === id) ?? null
	};
	const app = express();
	app.use(express.json());
	app.use((request, _response, next) => { request.auth = auth; next(); });
	createOrchestrationApi({ runs, onError })(app);
	return app;
}

async function get(app, path) {
	const server = app.listen(0);
	const port = server.address().port;
	try {
		const res = await fetch(`http://127.0.0.1:${port}${path}`);
		return { status: res.status, body: await res.json().catch(() => null) };
	} finally {
		server.close();
	}
}

test('401 when unauthenticated', async () => {
	const app = makeApp({ auth: null });
	const res = await get(app, "/api/dom-orchestration/history");
	assert.equal(res.status, 401);
	assert.match(res.body.error, /Authentication required/);
});

test('403 for a role outside READ_ROLES', async () => {
	const app = makeApp({ auth: { userId: 'u1', role: 'pilot' } });
	const res = await get(app, "/api/dom-orchestration/history");
	assert.equal(res.status, 403);
	assert.equal(res.body.code, 'ORCHESTRATION_FORBIDDEN');
});

test('history lists only orchestration-stamped runs, newest first', async () => {
	const app = makeApp();
	const res = await get(app, '/api/dom-orchestration/history');
	assert.equal(res.status, 200);
	assert.equal(res.body.total, 2);
	assert.deepEqual(res.body.executions.map(e => e.executionId), ['domexec-aaa', 'domexec-bbb']);
	// The plain run never appears.
	assert.ok(!res.body.executions.some(e => e.runId === 'run-plain'));
	assert.ok(res.body.executions[0].startedAt >= res.body.executions[1].startedAt);
	assert.equal(res.body.executions[0].moduleCounts.total, 2);
});

test('empty history returns an honest reason, never mock rows', async () => {
	const app = makeApp({ sessions: [{ id: 'plain', targetUrl: 'https://x' }] });
	const res = await get(app, '/api/dom-orchestration/history');
	assert.equal(res.status, 200);
	assert.deepEqual(res.body.executions, []);
	assert.match(res.body.reason, /No DOM Intelligence orchestration executions/);
});

test('history filter by executionId narrows to the exact entry', async () => {
	const app = makeApp();
	const res = await get(app, `/api/dom-orchestration/history?executionId=domexec-bbb`);
	assert.equal(res.status, 200);
	assert.equal(res.body.total, 1);
	assert.equal(res.body.executions[0].executionId, 'domexec-bbb');
});

test('detail route returns the consolidated report with ACTUAL module data', async () => {
	const app = makeApp();
	const res = await get(app, '/api/dom-orchestration/executions/domexec-aaa');
	assert.equal(res.status, 200);
	assert.equal(res.body.executionId, 'domexec-aaa');
	assert.equal(res.body.overallStatus, 'Completed');
	assert.equal(res.body.modules.length, 2);
	assert.equal(res.body.modules[0].durationMs, 1000);
	assert.equal(res.body.modules[1].statusRaw, 'skipped');
	assert.equal(res.body.modules[1].reason, 'disabled by flag');
	assert.deepEqual(res.body.evidenceIds, ['ART-1', 'ART-2']);
	assert.equal(res.body.findings.duplicatesMerged, 1);
});

test('detail route 404s for an unknown executionId', async () => {
	const app = makeApp();
	const res = await get(app, '/api/dom-orchestration/executions/does-not-exist');
	assert.equal(res.status, 404);
	assert.match(res.body.error, /does-not-exist/);
});

test('count route returns the history total', async () => {
	const app = makeApp();
	const res = await get(app, '/api/dom-orchestration/history/count');
	assert.equal(res.status, 200);
	assert.equal(res.body.total, 2);
});

test('no runs store wired → empty history, not a crash', async () => {
	const onError = (request, response) => response.status(500).json({ error: 'handler error' });
	const app = express();
	app.use(express.json());
	app.use((request, _response, next) => { request.auth = { userId: 'u1', role: 'developer' }; next(); });
	createOrchestrationApi({ runs: null, onError })(app);
	const server = app.listen(0);
	const port = server.address().port;
	try {
		const res = await fetch(`http://127.0.0.1:${port}/api/dom-orchestration/history`);
		const body = await res.json();
		assert.equal(res.status, 200);
		assert.deepEqual(body.executions, []);
	} finally {
		server.close();
	}
});

test('async listAll (real services.runs shape) still yields full history', async () => {
	// The Safari inspection store pattern assumed listAll() returns a
	// promise; this pins the fixed await-either-shape behavior.
	const sessions = fakeSessions();
	const onError = (request, response) => response.status(500).json({ error: 'handler error' });
	const app = express();
	app.use(express.json());
	app.use((request, _response, next) => { request.auth = { userId: 'u1', role: 'viewer' }; next(); });
	createOrchestrationApi({
		runs: { listAll: async () => sessions.map(s => ({ id: s.id })), getAny: async id => sessions.find(s => s.id === id) ?? null },
		onError
	})(app);
	const server = app.listen(0);
	const port = server.address().port;
	try {
		const res = await fetch(`http://127.0.0.1:${port}/api/dom-orchestration/history`);
		const body = await res.json();
		assert.equal(res.status, 200);
		assert.equal(body.total, 2);
	} finally {
		server.close();
	}
});
