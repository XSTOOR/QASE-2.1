/**
 * PROMPT B · Phase 5 (#25019/#25126) — validationRoutes unit tests.
 *
 * Covers the REST surface contract for the Edge DOM E2E Validation
 * Engine: auth/role enforcement on every route, the honest 404 before
 * the first run (never an empty success), 202+409 run lifecycle with
 * the injected runner (no real browser here), report/readiness/state
 * surfaces after a (fabricated-input, real-pipeline) run, and that
 * run failures never fabricate a report.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

import { createEdgeE2eValidationRoutes, EDGE_E2E_VALIDATION_ROUTES_VERSION } from './validationRoutes.js';

const OWNER = { userId: 'u-owner', role: 'owner' };
const VIEWER = { userId: 'u-viewer', role: 'viewer' };

function makeApp({ runner } = {}) {
	const app = express();
	app.use((request, _response, next) => {
		request.auth = request.get('x-test-auth') ? JSON.parse(request.get('x-test-auth')) : null;
		next();
	});
	const auditLog = { record() { /* captured calls not asserted here */ } };
	createEdgeE2eValidationRoutes({ runner, auditLog })(app);
	return app;
}

async function startServer(app) {
	const server = app.listen(0, '127.0.0.1');
	await new Promise(resolve => server.once('listening', resolve));
	return {
		origin: `http://127.0.0.1:${server.address().port}`,
		close: () => new Promise(resolve => server.close(resolve)),
	};
}

async function call(origin, method, path, auth = OWNER) {
	const headers = auth ? { 'x-test-auth': JSON.stringify(auth) } : {};
	const res = await fetch(`${origin}${path}`, { method, headers });
	return { statusCode: res.status, json: async () => res.json() };
}

test('routes module exposes its version', () => {
	assert.equal(EDGE_E2E_VALIDATION_ROUTES_VERSION, '1.0.0');
});

test('scenario registry: owner and viewer can read; anonymous is 401', async () => {
	const app = makeApp();
	const target = await startServer(app);
	try {
		const asOwner = await call(target.origin, 'GET', '/api/edge-e2e-validation/scenarios', OWNER);
		assert.equal(asOwner.statusCode, 200);
		const body = await asOwner.json();
		assert.ok(body.total >= 20, `at least the 20 required real-world scenarios (got ${body.total})`);
		assert.ok(body.scenarios.every(row => row.id && row.title && row.phaseId));
		const asViewer = await call(target.origin, 'GET', '/api/edge-e2e-validation/scenarios', VIEWER);
		assert.equal(asViewer.statusCode, 200);
		const asAnon = await call(target.origin, 'GET', '/api/edge-e2e-validation/scenarios', null);
		assert.equal(asAnon.statusCode, 401);
	} finally {
		await target.close();
	}
});

test('report + readiness are honest 404 before any run', async () => {
	const app = makeApp();
	const target = await startServer(app);
	try {
		const report = await call(target.origin, 'GET', '/api/edge-e2e-validation/report', OWNER);
		assert.equal(report.statusCode, 404);
		assert.match((await report.json()).error, /No Edge E2E validation run/);
		const readiness = await call(target.origin, 'GET', '/api/edge-e2e-validation/readiness', OWNER);
		assert.equal(readiness.statusCode, 404);
	} finally {
		await target.close();
	}
});

test('state surface: not running, no report, no error at rest', async () => {
	const app = makeApp();
	const target = await startServer(app);
	try {
		const res = await call(target.origin, 'GET', '/api/edge-e2e-validation/state', OWNER);
		assert.equal(res.statusCode, 200);
		const body = await res.json();
		assert.equal(body.running, false);
		assert.equal(body.hasReport, false);
		assert.equal(body.error, null);
	} finally {
		await target.close();
	}
});

test('run requires execution roles: viewer 403, anonymous 403', async () => {
	const app = makeApp();
	const target = await startServer(app);
	try {
		const asViewer = await call(target.origin, 'POST', '/api/edge-e2e-validation/run', VIEWER);
		assert.equal(asViewer.statusCode, 403);
		assert.equal((await asViewer.json()).code, 'EDGE_E2E_FORBIDDEN');
		const asAnon = await call(target.origin, 'POST', '/api/edge-e2e-validation/run', null);
		assert.equal(asAnon.statusCode, 403);
	} finally {
		await target.close();
	}
});

async function waitForSettled(target) {
	for (let i = 0; i < 200; i += 1) {
		const state = await call(target.origin, 'GET', '/api/edge-e2e-validation/state', OWNER);
		if (!(await state.json()).running) return;
		await new Promise(r => setTimeout(r, 10));
	}
	throw new Error('runner never settled');
}

test('run lifecycle: 202, then 409 while running, then report surfaces the real result', async () => {
	let release;
	const gate = new Promise(resolve => { release = resolve; });
	const scenarios = [{ id: 'E2E-XXX-001', status: 'Passed', reason: null, evidence: {} }];
	const runner = {
		async runSuite() { await gate; return { version: 'test', startedAt: 'now', scenarios, compatibility: null, environment: { browserGate: false } }; },
	};
	const app = makeApp({ runner });
	const target = await startServer(app);
	try {
		const start = await call(target.origin, 'POST', '/api/edge-e2e-validation/run', OWNER);
		assert.equal(start.statusCode, 202);
		assert.ok((await start.json()).startedAt);

		// While the runner is pending: running=true, concurrent start is 409.
		const midState = await call(target.origin, 'GET', '/api/edge-e2e-validation/state', OWNER);
		assert.equal((await midState.json()).running, true);
		const second = await call(target.origin, 'POST', '/api/edge-e2e-validation/run', OWNER);
		assert.equal(second.statusCode, 409);
		assert.equal((await second.json()).code, 'EDGE_E2E_RUN_ACTIVE');
		// No report mid-run.
		const midReport = await call(target.origin, 'GET', '/api/edge-e2e-validation/report', OWNER);
		assert.equal(midReport.statusCode, 404);

		release();
		await waitForSettled(target);

		const report = await call(target.origin, 'GET', '/api/edge-e2e-validation/report', OWNER);
		assert.equal(report.statusCode, 200);
		const reportBody = await report.json();
		assert.ok(reportBody.summary, 'report has a summary');
		assert.ok(reportBody.phases, 'report has phase-wise sections');
		const readiness = await call(target.origin, 'GET', '/api/edge-e2e-validation/readiness', OWNER);
		assert.equal(readiness.statusCode, 200);
		assert.ok((await readiness.json()).classification);
	} finally {
		release?.();
		await target.close();
	}
});

test('run failure never fabricates a report: state records the error, report stays 404', async () => {
	const runner = {
		async runSuite() { throw new Error('edge binary exploded'); },
	};
	const app = makeApp({ runner });
	const target = await startServer(app);
	try {
		const start = await call(target.origin, 'POST', '/api/edge-e2e-validation/run', OWNER);
		assert.equal(start.statusCode, 202);
		await waitForSettled(target);
		const state = await call(target.origin, 'GET', '/api/edge-e2e-validation/state', OWNER);
		const stateBody = await state.json();
		assert.equal(stateBody.running, false);
		assert.match(stateBody.error, /edge binary exploded/);
		const report = await call(target.origin, 'GET', '/api/edge-e2e-validation/report', OWNER);
		assert.equal(report.statusCode, 404);
	} finally {
		await target.close();
	}
});
