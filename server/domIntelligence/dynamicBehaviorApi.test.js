/**
 * Phase 09 Stage 2 (#23931): GET /api/sessions/:id/dynamic-behavior route.
 *
 * Proves over HTTP (real express app + route factory, supertest-like helper):
 *   - run with stashed dynamic cycles → executed:true + the unified report
 *   - run without cycles → honest empty state (executed:false), 200
 *   - unknown run → 404
 *   - viewer non-owner → 403 (audited), same convention as dom-scenarios
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createDomIntelligenceRoutes } from './api.js';
import { createTestCaseService, createLocalTestCaseBackend } from '../testCaseService.js';
import { createAuditLog } from '../security/auditLog.js';

const SESSION_ID = '99999999-8888-7777-6666-555555555555';

function dynamicSession({ withCycles = true, ownerUserId = 'reviewer-1' } = {}) {
	return {
		id: SESSION_ID,
		ownerUserId,
		targetUrl: 'https://qa.example/start',
		projectId: 'proj-1',
		domIntelPhaseReports: withCycles ? {
			dynamic: [{
				version: '1.0.0',
				runId: SESSION_ID,
				pageUrl: 'https://qa.example/start',
				status: 'completed',
				summary: {
					events: 5, mutations: 9, findings: 1, stuckStates: 1, animationEvents: 3,
					layoutShiftCapability: 'layout-instability-api',
					classCounts: { 'Stuck Loading Indicator': 1 },
					findingLifecycleCounts: { 'Verified Defect': 1 },
				},
				findings: [{ fingerprint: 'fp-9', title: 'Loading indicator stuck', severity: 'High' }],
			}],
		} : {},
	};
}

function buildApp({ session, auth = { userId: 'reviewer-1', role: 'owner' } }) {
	const app = express();
	app.use(express.json());
	app.use((request, response, next) => { request.auth = auth; next(); });
	const auditLog = createAuditLog({});
	const onError = (request, response, error) => response.status(error?.status ?? 500).json({ error: error?.message ?? String(error) });
	createDomIntelligenceRoutes({
		runs: { get: async () => session },
		testCases: createTestCaseService(createLocalTestCaseBackend({ stateDir: `/tmp/qase-dynapi-${Date.now()}` }), { environments: null, tenantContext: null }),
		auditLog,
		onError,
	})(app);
	return app;
}

async function dispatch(app, method, path) {
	const { default: http } = await import('node:http');
	const server = http.createServer(app);
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	const port = server.address().port;
	try {
		const response = await fetch(`http://127.0.0.1:${port}${path}`, { method });
		const text = await response.text();
		let json = null;
		try { json = JSON.parse(text); } catch { /* non-JSON */ }
		return { status: response.status, body: json, text, headers: response.headers };
	} finally {
		await new Promise(resolve => server.close(resolve));
	}
}

test('dynamic-behavior: run with real stashed cycles → executed:true + unified report', async () => {
	const app = buildApp({ session: dynamicSession({ withCycles: true }) });
	const response = await dispatch(app, 'GET', `/api/sessions/${SESSION_ID}/dynamic-behavior`);
	assert.equal(response.status, 200);
	assert.equal(response.body.executed, true);
	assert.equal(response.body.status, 'completed');
	const report = response.body.report;
	assert.equal(report.title, 'Dynamic Behavior Report');
	assert.equal(report.summary.totalDomChanges, 9);
	assert.equal(report.summary.loadingFailures, 1);
	assert.equal(report.summary.animationFailures, 0, 'animation defect count, not event count');
	assert.equal(report.layout.shiftCapability, 'layout-instability-api');
	assert.equal(report.findings.length, 1);
	assert.equal(report.findings[0].severity, 'High');
	assert.ok(response.headers.get('cache-control').includes('no-store'));
});

test('dynamic-behavior: run without cycles → honest empty state, never fabricated', async () => {
	const app = buildApp({ session: dynamicSession({ withCycles: false }) });
	const response = await dispatch(app, 'GET', `/api/sessions/${SESSION_ID}/dynamic-behavior`);
	assert.equal(response.status, 200);
	assert.equal(response.body.executed, false);
	assert.equal(response.body.status, 'not_executed');
	assert.match(response.body.reason, /No dynamic monitoring cycles/);
	assert.equal(response.body.report, null);
});

test('dynamic-behavior: unknown run → 404', async () => {
	const app = buildApp({ session: null });
	const response = await dispatch(app, 'GET', `/api/sessions/${SESSION_ID}/dynamic-behavior`);
	assert.equal(response.status, 404);
});

test('dynamic-behavior: non-owner viewer → 403 (audited)', async () => {
	const app = buildApp({ session: dynamicSession({ ownerUserId: 'someone-else' }), auth: { userId: 'viewer-1', role: 'viewer' } });
	const response = await dispatch(app, 'GET', `/api/sessions/${SESSION_ID}/dynamic-behavior`);
	assert.equal(response.status, 403);
});
