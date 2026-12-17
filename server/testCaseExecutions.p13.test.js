/**
 * P13-5 (#24993) · execution result integration — HTTP-level + service tests.
 *
 * Covers:
 *   1. recordExecution appends to the per-case history (local sink): bounded
 *      11-field record + moduleStatus + source + rerunOfExecutionId;
 *      duplicate executionId never double-writes.
 *   2. GET /api/test-cases/:caseNumber/executions — newest-first bounded
 *      history, 404 unknown case, honest empty for a never-executed case.
 *   3. POST /api/test-cases/:caseNumber/rerun — 403 read-only role, 404
 *      unknown case, 409 no recorded execution, 201 spawns a linked run
 *      (retriedFromRunId + rerunOfExecutionId), resolveForRun gates apply.
 *   4. Table A mapping applied at the stamp seam: a session carrying
 *      moduleStatus derives the history row's module_status, and the engine
 *      stamp seam forwards session.rerunOfExecutionId onto the record.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createTestCaseRoutes } from './testCaseApi.js';
import { createTestCaseService, createLocalTestCaseBackend, createLocalExecutionHistory } from './testCaseService.js';
import { buildCaseExecutionRecord, stampCaseExecution, runVerdictToStatus } from './qa/testCaseExecution.js';
import { moduleStatusToCaseStatus } from './qa/caseExecutionStatus.js';

function buildServices() {
	const backend = createLocalTestCaseBackend({ stateDir: `/tmp/qase-p13-5-test-${Date.now()}-${Math.floor(Math.random() * 1e6)}` });
	return { testCases: createTestCaseService(backend, { environments: null, tenantContext: null, executionHistory: createLocalExecutionHistory(backend) }), backend };
}

function buildApp({ runs, testCases, auth = { userId: 'dev-1', role: 'developer' } }) {
	const app = express();
	app.use(express.json());
	app.use((request, response, next) => { request.auth = auth; next(); });
	createTestCaseRoutes({ testCases, runs, autogen: null, domTestGen: null, aiTestGeneration: null,
		onError: (request, response, error) => response.status(error?.status ?? 500).json({ error: String(error?.message ?? error) }) })(app);
	return app;
}

async function dispatch(app, method, path, body) {
	const { default: http } = await import('node:http');
	const server = http.createServer(app);
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	const port = server.address().port;
	const payload = body === undefined ? null : JSON.stringify(body);
	try {
		const response = await fetch(`http://127.0.0.1:${port}${path}`, {
			method,
			headers: payload ? { 'Content-Type': 'application/json' } : {},
			body: payload,
		});
		const text = await response.text();
		let json = null;
		try { json = JSON.parse(text); } catch { /* non-JSON */ }
		return { status: response.status, body: json, text };
	} finally {
		await new Promise(resolve => server.close(resolve));
	}
}

function request(app) {
	return {
		get: (path) => dispatch(app, 'GET', path, undefined),
		post: (path, body) => dispatch(app, 'POST', path, body ?? {}),
	};
}

/** Fake runs service: create records the linkage fields. */
function fakeRuns() {
	const created = [];
	return {
		created,
		async create(title, options) {
			const session = { id: `run-${created.length + 1}`, title, ...options, retriedFromRunId: options?.retriedFromRunId ?? null };
			created.push(session);
			return session;
		},
		async commit() { return {}; },
	};
}

test('P13-5: recordExecution appends a history row (local sink) and never double-writes the same execution', async () => {
	const { testCases } = buildServices();
	const record = await testCases.create({ title: 'Checkout completes', description: 'Happy path', expected: 'Order confirmed', steps: ['Add item', 'Checkout'], tags: ['smoke'] });
	assert.ok(record.caseNumber);
	await testCases.recordExecution(record.caseNumber, {
		executionStatus: 'Failed', caseNumber: record.caseNumber, runId: 'run-1',
		browser: 'edge', browserVersion: '142.0.3595.94', os: 'linux', url: 'https://app.example.test/checkout',
		expected: 'Order confirmed', actual: 'Timeout on submit', error: 'ETIMEDOUT', findingsCount: 1, fingerprint: 'fp-1',
	});
	// Same runId again (idempotent by execution id = runId).
	await testCases.recordExecution(record.caseNumber, {
		executionStatus: 'Failed', caseNumber: record.caseNumber, runId: 'run-1',
		browser: 'edge', url: 'https://app.example.test/checkout', findingsCount: 1, fingerprint: 'fp-1',
	});
	const history = await testCases.listExecutions(record.caseNumber);
	assert.equal(history.length, 1);
	assert.equal(history[0].executionStatus, 'Failed');
	assert.equal(history[0].moduleStatus, null);
	assert.equal(history[0].source, 'qa-run');
	assert.equal(history[0].executionId, 'run-1');
	// A second, different execution appends.
	await testCases.recordExecution(record.caseNumber, {
		executionStatus: 'Passed', caseNumber: record.caseNumber, runId: 'run-2',
		browser: 'edge', url: 'https://app.example.test/checkout', findingsCount: 0, fingerprint: 'fp-2',
	});
	const after = await testCases.listExecutions(record.caseNumber);
	assert.equal(after.length, 2);
	// Newest-first.
	assert.equal(after[0].executionId, 'run-2');
	assert.equal(after[1].executionId, 'run-1');
});

test('P13-5: history failure never breaks the lastExecution stamp (best-effort sink)', async () => {
	const backend = createLocalTestCaseBackend({ stateDir: `/tmp/qase-p13-5-fail-${Date.now()}` });
	const explodingHistory = {
		async appendExecution() { throw new Error('history db down'); },
		async listExecutions() { return []; },
	};
	const testCases = createTestCaseService(backend, { environments: null, tenantContext: null, executionHistory: explodingHistory });
	const record = await testCases.create({ title: 'Case A', description: 'd', expected: 'e', steps: ['s'] });
	const out = await testCases.recordExecution(record.caseNumber, {
		executionStatus: 'Passed', caseNumber: record.caseNumber, runId: 'run-9', fingerprint: 'fp',
	});
	assert.equal(out.lastExecution.executionStatus, 'Passed');
	assert.deepEqual(await testCases.listExecutions(record.caseNumber), []);
});

test('P13-5: GET executions — 404 unknown case, empty array for never-executed, bounded newest-first', async () => {
	const { testCases } = buildServices();
	const app = buildApp({ runs: fakeRuns(), testCases });
	const missing = await request(app).get('/api/test-cases/TC-9999/executions');
	assert.equal(missing.status, 404);
	const record = await testCases.create({ title: 'Case B', description: 'd', expected: 'e', steps: ['s'] });
	const empty = await request(app).get(`/api/test-cases/${record.caseNumber}/executions`);
	assert.equal(empty.status, 200);
	assert.equal(empty.body.total, 0);
	assert.deepEqual(empty.body.executions, []);
	for (let i = 1; i <= 3; i += 1) {
		await testCases.recordExecution(record.caseNumber, {
			executionStatus: i === 2 ? 'Failed' : 'Passed', caseNumber: record.caseNumber, runId: `run-${i}`, fingerprint: `fp-${i}`,
		});
	}
	const history = await request(app).get(`/api/test-cases/${record.caseNumber}/executions?limit=2`);
	assert.equal(history.status, 200);
	assert.equal(history.body.total, 2);
	assert.deepEqual(history.body.executions.map(row => row.executionId), ['run-3', 'run-2']);
});

test('P13-5: POST rerun — 403 read-only role, 404 unknown case, 409 no execution, 201 linked run', async () => {
	const { testCases } = buildServices();
	const runs = fakeRuns();
	const app = buildApp({ runs, testCases });
	const record = await testCases.create({ title: 'Case C', description: 'd', expected: 'e', steps: ['s'] });

	// 403 for read-only roles (the rerun launches a browser).
	const readonlyApp = buildApp({ runs, testCases, auth: { userId: 'v-1', role: 'viewer' } });
	const forbidden = await request(readonlyApp).post(`/api/test-cases/${record.caseNumber}/rerun`, {});
	assert.equal(forbidden.status, 403);
	assert.equal(forbidden.body.code, 'QASE_FORBIDDEN_ROLE');

	const missing = await request(app).post('/api/test-cases/TC-9999/rerun', {});
	assert.equal(missing.status, 404);

	// 409 before any execution — honest (nothing to rerun).
	const noExec = await request(app).post(`/api/test-cases/${record.caseNumber}/rerun`, {});
	assert.equal(noExec.status, 409);

	// Stamp an execution, then rerun.
	await testCases.recordExecution(record.caseNumber, {
		executionStatus: 'Failed', caseNumber: record.caseNumber, runId: 'run-1',
		browser: 'edge', url: 'https://app.example.test/cart', findingsCount: 1, fingerprint: 'fp-1',
	});
	const rerun = await request(app).post(`/api/test-cases/${record.caseNumber}/rerun`, {});
	assert.equal(rerun.status, 201);
	assert.equal(rerun.body.retriedFromRunId, 'run-1');
	assert.equal(rerun.body.rerunOfExecutionId, 'run-1');
	assert.equal(rerun.body.caseNumber, record.caseNumber);
	// The spawned run carries the linkage + case binding.
	assert.equal(runs.created.length, 1);
	assert.equal(runs.created[0].retriedFromRunId, 'run-1');
	assert.equal(runs.created[0].testCaseId, record.caseNumber);
	assert.equal(runs.created[0].targetUrl, 'https://app.example.test/cart');
});

test('P13-5: Table A is applied at recordExecution when a module status rides the execution', async () => {
	const { testCases } = buildServices();
	const record = await testCases.create({ title: 'Case E', description: 'd', expected: 'e', steps: ['s'] });
	// Module-derived: Timed Out maps to Failed (audit Table A §3), the raw
	// module wording preserved on the history row.
	await testCases.recordExecution(record.caseNumber, {
		executionStatus: 'Inconclusive', moduleStatus: 'Timed Out',
		caseNumber: record.caseNumber, runId: 'run-mod-1', fingerprint: 'fp-mod-1',
	});
	let current = await testCases.get(record.caseNumber);
	assert.equal(current.lastExecution.executionStatus, 'Failed');
	let history = await testCases.listExecutions(record.caseNumber);
	assert.equal(history.length, 1);
	assert.equal(history[0].executionStatus, 'Failed');
	assert.equal(history[0].moduleStatus, 'Timed Out');
	// Cancelled persists as its own value in history and folds to
	// Inconclusive on the legacy lastExecution surface (Table A).
	await testCases.recordExecution(record.caseNumber, {
		executionStatus: 'Passed', moduleStatus: 'Interrupted',
		caseNumber: record.caseNumber, runId: 'run-mod-2', fingerprint: 'fp-mod-2',
	});
	current = await testCases.get(record.caseNumber);
	assert.equal(current.lastExecution.executionStatus, 'Inconclusive');
	history = await testCases.listExecutions(record.caseNumber);
	assert.equal(history[0].executionStatus, 'Cancelled');
	assert.equal(history[0].moduleStatus, 'Interrupted');
	// Unknown module status never overrides the caller's status (never guesses).
	await testCases.recordExecution(record.caseNumber, {
		executionStatus: 'Passed', moduleStatus: 'Eventually Fine',
		caseNumber: record.caseNumber, runId: 'run-mod-3', fingerprint: 'fp-mod-3',
	});
	current = await testCases.get(record.caseNumber);
	assert.equal(current.lastExecution.executionStatus, 'Passed');
	// No module status → caller's status untouched.
	await testCases.recordExecution(record.caseNumber, {
		executionStatus: 'Blocked', caseNumber: record.caseNumber, runId: 'run-mod-4', fingerprint: 'fp-mod-4',
	});
	current = await testCases.get(record.caseNumber);
	assert.equal(current.lastExecution.executionStatus, 'Blocked');
});

test('P13-5: stamp seam forwards session.rerunOfExecutionId and module-derived status onto the record', async () => {	const { testCases } = buildServices();
	const record = await testCases.create({ title: 'Case D', description: 'd', expected: 'e', steps: ['s'] });
	const session = {
		id: 'run-7', targetUrl: 'https://app.example.test/',
		rerunOfExecutionId: 'run-1',
		runtimeFacts: { launchedEngineId: 'edge', browserVersion: '142.0.3595.94', os: 'linux' },
		testCaseSnapshot: { expected: 'e' },
	};
	const stamped = await stampCaseExecution(testCases, record.caseNumber, buildCaseExecutionRecord({
		caseNumber: record.caseNumber, session, status: 'Failed', findingsCount: 1, error: 'boom',
	}));
	assert.equal(stamped, true);
	const current = await testCases.get(record.caseNumber);
	// The 11-field snapshot still shapes lastExecution…
	assert.equal(current.lastExecution.executionStatus, 'Failed');
	// …and the history row carries the linkage.
	const history = await testCases.listExecutions(record.caseNumber);
	assert.equal(history.length, 1);
	assert.equal(history[0].executionId, 'run-7');
	assert.equal(history[0].rerunOfExecutionId, 'run-1');
	// runVerdictToStatus remains authoritative for QA-run outcomes.
	assert.equal(runVerdictToStatus({ verdict: 'pass' }, { findings: 0 }), 'Passed');
	// Table A applies to module-derived statuses (audit §3).
	assert.equal(moduleStatusToCaseStatus('Timed Out'), 'Failed');
	assert.equal(moduleStatusToCaseStatus('Cancelled'), 'Cancelled');
});
