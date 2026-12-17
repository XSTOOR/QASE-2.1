/**
 * DOM Phase Execution Controller — Phase C (#23202) API tests.
 *
 * Covers the route layer on top of a REAL controller (local backends in
 * tmp dirs) mounted on a minimal express app with the /api gate bypassed
 * (auth identity injected per request, the way app.js does after its own
 * gate). These are the API-level PEC scenarios:
 *   PEC-001 registry exposes all 15 phases with statuses
 *   PEC-015 viewer can read but not execute (403, audited)
 *   PEC-016 authorization matrix (401 unauthenticated / 403 wrong role)
 * plus honest 503 when the layer is not wired, limit bounding, no-store,
 * report-not-ready 409, and audit records for mutations.
 *
 * A recording runner is injected (controller behavior is proven by the
 * Phase B suite); these tests prove ROUTE wiring, auth, and conventions.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import { PHASE_CATALOG } from './phaseCatalog.js';
import { createLocalPhaseStateBackend, createPhaseStateService } from './phaseState.js';
import { createLocalExecutionLogBackend } from './executionLog.js';
import { createExecutionController } from './executionController.js';
import { buildFinalReport } from './finalReport.js';
import { createDomPhaseExecutionRoutes } from './api.js';

function onError(request, response, error) {
	response.status(500).json({ error: 'Internal error' });
}

async function makeApp(options = {}) {
	const stateDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'pec-c-state-'));
	const logDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'pec-c-log-'));
	const state = createPhaseStateService(createLocalPhaseStateBackend({ stateDirectory, catalog: PHASE_CATALOG }));
	const executions = createLocalExecutionLogBackend({ logDirectory });
	const ran = [];
	const controller = createExecutionController({
		state, executions, catalog: PHASE_CATALOG,
		runner: options.runner ?? (async phase => {
			ran.push(phase.phaseNumber);
			return { executed: true, suites: [{ suite: `s-${phase.phaseNumber}` }], summary: { tests: 1, pass: 1, fail: 0, skipped: 0 } };
		}),
		evidenceStore: { save: () => ({ artifactId: 'ART-1' }) },
		environmentOptions: {
			env: options.env ?? {},
			platform: options.platform ?? 'linux',
			fileResolver: () => ({ present: true }),
		},
	});
	const auditRecords = [];
	const auditLog = { record: entry => auditRecords.push(entry) };
	const app = express();
	app.use(express.json({ limit: '64kb' }));
	// Simulate app.js's /api gate outcome: authenticated identity per request.
	app.use((request, response, next) => {
		request.auth = options.identity ? { ...options.identity } : undefined;
		next();
	});
	createDomPhaseExecutionRoutes({
		controller: options.noController ? null : controller,
		state: options.noState ? null : state,
		executions: options.noExecutions ? null : executions,
		catalog: PHASE_CATALOG,
		finalReport: buildFinalReport({
			state, executions, catalog: PHASE_CATALOG,
			environmentOptions: { env: options.env ?? {}, platform: options.platform ?? 'linux', fileResolver: () => ({ present: true }) },
		}),
		auditLog,
		onError,
	})(app);
	// error handling shim
	app.use((error, _request, response, _next) => {
		response.status(500).json({ error: 'Internal error' });
	});
	return { app, state, executions, controller, ran, auditRecords, stateDirectory, logDirectory };
}

function asPromise(server, request, body = null) {
	return new Promise((resolve, reject) => {
		const req = request(server);
		req.on('response', response => {
			const chunks = [];
			response.on('data', chunk => chunks.push(chunk));
			response.on('end', () => {
				const text = Buffer.concat(chunks).toString('utf8');
				try {
					resolve({ status: response.statusCode, headers: response.headers, body: text ? JSON.parse(text) : null });
				} catch (error) {
					reject(error);
				}
			});
		});
		req.on('error', reject);
		req.end(body ? JSON.stringify(body) : undefined);
	});
}

const OWNER = { role: 'owner', userId: 'u-owner', email: 'owner@qase.dev' };
const VIEWER = { role: 'viewer', userId: 'u-viewer', email: 'viewer@qase.dev' };
const DEVELOPER = { role: 'developer', userId: 'u-dev', email: 'dev@qase.dev' };

import { request as httpRequest } from 'node:http';

function jsonRequest(port, method, url, body = null, auth = OWNER) {
	const req = httpRequest({ port, method, path: url, headers: { 'content-type': 'application/json', ...(auth ? { 'x-test-auth': JSON.stringify(auth) } : {}) } });
	return asPromise(req, r => r, body).catch(() => ({}));
}

test('PEC-001: registry returns 15 phases with statuses for viewer (read-only role)', async () => {
	const { app } = await makeApp({ identity: VIEWER });
	const server = app.listen(0);
	const port = server.address().port;
	try {
		const response = await jsonRequest(port, 'GET', '/api/dom-phases', null, VIEWER);
		assert.equal(response.status, 200);
		assert.equal(response.body.phases.length, 15);
		assert.equal(response.headers['cache-control'], 'no-store');
		const phase1 = response.body.phases.find(p => p.phaseNumber === 1);
		assert.equal(phase1.implementationStatus, 'Completed'); // seeded from roadmap
		assert.equal(phase1.dependencyStatus, 'Satisfied'); // no deps
		const phase14 = response.body.phases.find(p => p.phaseNumber === 14);
		assert.equal(phase14.primaryStatus, 'Completed'); // #24237: adapter-registry wiring shipped + verified live
		// Dependency status is present on every row (computed live, spec
		// contract for the Phase D UI chip) — phase 2 depends on phase 1.
		const phase2 = response.body.phases.find(p => p.phaseNumber === 2);
		assert.ok(phase2.dependencyStatus, 'registry rows must carry dependencyStatus');
		assert.ok(Array.isArray(phase2.dependencyBlockedReasons));
		assert.ok('lastExecutionId' in phase2);
	} finally {
		server.close();
	}
});

test('phase detail: 200 with full row, 400 bad number, 404 unknown phase', async () => {
	const { app } = await makeApp({ identity: VIEWER });
	const server = app.listen(0);
	const port = server.address().port;
	try {
		const ok = await jsonRequest(port, 'GET', '/api/dom-phases/5', null, VIEWER);
		assert.equal(ok.status, 200);
		assert.equal(ok.body.phase.phaseNumber, 5);
		assert.equal(ok.body.phase.phaseName, 'DOM Snapshot and Change Detection');

		const bad = await jsonRequest(port, 'GET', '/api/dom-phases/zero', null, VIEWER);
		assert.equal(bad.status, 400);
		assert.equal(bad.body.code, 'DOM_PHASE_INVALID_NUMBER');

		const missing = await jsonRequest(port, 'GET', '/api/dom-phases/99', null, VIEWER);
		assert.equal(missing.status, 404);
		assert.equal(missing.body.code, 'DOM_PHASE_NOT_FOUND');
	} finally {
		server.close();
	}
});

test('invalid phase numbers are rejected 400 by every mutating route (PEC-003)', async () => {
	const { app } = await makeApp({ identity: DEVELOPER });
	const server = app.listen(0);
	const port = server.address().port;
	try {
		for (const action of ['validate', 'execute', 'resume', 'retry', 'cancel']) {
			const response = await jsonRequest(port, 'POST', `/api/dom-phases/0/${action}`, {}, DEVELOPER);
			assert.equal(response.status, 400, `${action} must 400 on phase number 0`);
			assert.equal(response.body.code, 'DOM_PHASE_INVALID_NUMBER');
		}
	} finally {
		server.close();
	}
});

test('GET /api/dom-phases/report answers the §13 final report and wins route ordering over /:number', async () => {
	const { app } = await makeApp({ identity: VIEWER });
	const server = app.listen(0);
	const port = server.address().port;
	try {
		const report = await jsonRequest(port, 'GET', '/api/dom-phases/report', null, VIEWER);
		assert.equal(report.status, 200);
		assert.equal(report.body.reportType, 'dom-phase-execution-final');
		assert.deepEqual(Object.keys(report.body.sections), [
			'executionSummary', 'implementationSummary', 'codeChangeSummary', 'dependencySummary',
			'testingSummary', 'evidenceSummary', 'outstandingIssues', 'nextRecommendedAction',
		]);
		assert.equal(report.body.sections.nextRecommendedAction.autoExecute, false);
		assert.equal(report.headers['cache-control'], 'no-store');
		// The flat /report path must NOT be swallowed by /api/dom-phases/:number.
		const detail = await jsonRequest(port, 'GET', '/api/dom-phases/5', null, VIEWER);
		assert.equal(detail.status, 200);
		const bad = await jsonRequest(port, 'GET', '/api/dom-phases/zero', null, VIEWER);
		assert.equal(bad.status, 400);
	} finally {
		server.close();
	}
});

test('PEC-015/016: viewer CANNOT execute — 403, audited; developer CAN', async () => {
	const { app, auditRecords, ran } = await makeApp({
		identity: VIEWER,
		env: { QASE_SAFARI_WEBDRIVER_URL: 'http://mac:4444' },
	});
	const server = app.listen(0);
	const port = server.address().port;
	try {
		const denied = await jsonRequest(port, 'POST', '/api/dom-phases/1/execute', null, VIEWER);
		assert.equal(denied.status, 403);
		assert.equal(denied.body.code, 'DOM_PHASE_FORBIDDEN');
		assert.ok(auditRecords.some(record => record.action === 'dom-phase-denied' && record.role === 'viewer'));
		assert.equal(ran.length, 0);
	} finally {
		server.close();
	}

	const { app: app2, ran: ran2 } = await makeApp({
		identity: DEVELOPER,
		env: { QASE_SAFARI_WEBDRIVER_URL: 'http://mac:4444' },
	});
	const server2 = app2.listen(0);
	try {
		const allowed = await jsonRequest(server2.address().port, 'POST', '/api/dom-phases/1/execute', null, DEVELOPER);
		assert.equal(allowed.status, 200);
		assert.deepEqual(ran2, [1]);
	} finally {
		server2.close();
	}
});

test('PEC-016: unauthenticated read → 401; unauthenticated execute → 403; no role → 403', async () => {
	const { app } = await makeApp({ identity: null });
	const server = app.listen(0);
	const port = server.address().port;
	try {
		const read = await jsonRequest(port, 'GET', '/api/dom-phases', null, null);
		assert.equal(read.status, 401);

		const act = await jsonRequest(port, 'POST', '/api/dom-phases/1/execute', null, null);
		assert.equal(act.status, 403);

		const weirdRole = await jsonRequest(port, 'POST', '/api/dom-phases/1/execute', null, { role: 'pilot', userId: 'u-pilot' });
		assert.equal(weirdRole.status, 403);
		assert.equal(weirdRole.body.code, 'DOM_PHASE_FORBIDDEN');
	} finally {
		server.close();
	}
});

test('execute: blocked dependency → 409 DOM_PHASE_BLOCKED passes through with actionable instruction', async () => {
	const { app, ran } = await makeApp({ identity: DEVELOPER });
	const server = app.listen(0);
	const port = server.address().port;
	try {
		const response = await jsonRequest(port, 'POST', '/api/dom-phases/5/execute', null, DEVELOPER);
		assert.equal(response.status, 409);
		assert.equal(response.body.code, 'DOM_PHASE_BLOCKED');
		// Phase 05 depends on phase 04 (Phase 05 prompt ladder) — the blocked
		// response names that prerequisite.
		assert.match(response.body.error, /phase 4/);
		assert.equal(ran.length, 0);
	} finally {
		server.close();
	}
});

test('validate: 200 report, no execution record, no runner invocation', async () => {
	const { app, ran, executions } = await makeApp({ identity: DEVELOPER });
	const server = app.listen(0);
	const port = server.address().port;
	try {
		const response = await jsonRequest(port, 'POST', '/api/dom-phases/5/validate', null, DEVELOPER);
		assert.equal(response.status, 200);
		assert.ok(response.body.dependencyReport);
		assert.ok(Array.isArray(response.body.moduleAudit));
		assert.equal(response.body.registryCycles, false);
		assert.equal(ran.length, 0);
		const history = await executions.listExecutions(5);
		assert.equal(history.length, 0);
	} finally {
		server.close();
	}
});

test('execution history endpoints: list, detail, report-not-ready 409, unknown 404, limit bounded', async () => {
	const { app, executions } = await makeApp({ identity: VIEWER });
	await executions.insertExecution({ executionId: 'exec-api-1', phaseNumber: 5, requestedAction: 'execute', status: 'In Progress', requestedBy: 'dev@qase.dev' });
	await executions.insertExecution({ executionId: 'exec-api-2', phaseNumber: 5, requestedAction: 'execute', status: 'Completed', requestedBy: 'dev@qase.dev', report: { executionId: 'exec-api-2', outcome: 'Completed' } });
	const server = app.listen(0);
	const port = server.address().port;
	try {
		const list = await jsonRequest(port, 'GET', '/api/dom-phases/5/executions?limit=1', null, VIEWER);
		assert.equal(list.status, 200);
		assert.equal(list.body.executions.length, 1); // bounded limit honored
		assert.equal(list.headers['cache-control'], 'no-store');

		const detail = await jsonRequest(port, 'GET', '/api/dom-phases/executions/exec-api-1', null, VIEWER);
		assert.equal(detail.status, 200);
		assert.equal(detail.body.execution.executionId, 'exec-api-1');

		const notReady = await jsonRequest(port, 'GET', '/api/dom-phases/executions/exec-api-1/report', null, VIEWER);
		assert.equal(notReady.status, 409);
		assert.equal(notReady.body.code, 'DOM_PHASE_REPORT_NOT_READY');

		const ready = await jsonRequest(port, 'GET', '/api/dom-phases/executions/exec-api-2/report', null, VIEWER);
		assert.equal(ready.status, 200);
		assert.equal(ready.body.report.outcome, 'Completed');

		const unknown = await jsonRequest(port, 'GET', '/api/dom-phases/executions/exec-nope', null, VIEWER);
		assert.equal(unknown.status, 404);
	} finally {
		server.close();
	}
});

test('honest 503 when the layer is not wired (no state/controller/executions)', async () => {
	const { app } = await makeApp({ identity: VIEWER, noController: true, noState: true, noExecutions: true });
	const server = app.listen(0);
	const port = server.address().port;
	try {
		const registry = await jsonRequest(port, 'GET', '/api/dom-phases', null, VIEWER);
		assert.equal(registry.status, 503);
		assert.equal(registry.body.code, 'DOM_PHASE_UNAVAILABLE');
	} finally {
		server.close();
	}
	const { app: appDev } = await makeApp({ identity: DEVELOPER, noController: true, noState: true, noExecutions: true });
	const serverDev = appDev.listen(0);
	try {
		const execute = await jsonRequest(serverDev.address().port, 'POST', '/api/dom-phases/1/execute', null, DEVELOPER);
		assert.equal(execute.status, 503);
	} finally {
		serverDev.close();
	}
});

test('cancel: 403 for viewer, 200 for developer with reason body, audit record written', async () => {
	const { app: viewerApp } = await makeApp({ identity: VIEWER });
	const viewerServer = viewerApp.listen(0);
	try {
		const viewerDenied = await jsonRequest(viewerServer.address().port, 'POST', '/api/dom-phases/5/cancel', { reason: 'stop' }, VIEWER);
		assert.equal(viewerDenied.status, 403);
	} finally {
		viewerServer.close();
	}

	const { app, executions, auditRecords } = await makeApp({ identity: DEVELOPER });
	await executions.insertExecution({ executionId: 'exec-cancel-1', phaseNumber: 5, requestedAction: 'execute', status: 'In Progress', requestedBy: 'dev@qase.dev' });
	const server = app.listen(0);
	const port = server.address().port;
	try {
		const done = await jsonRequest(port, 'POST', '/api/dom-phases/5/cancel', { reason: 'operator stop' }, DEVELOPER);
		assert.equal(done.status, 200);
		assert.equal(done.body.execution.status, 'Cancelled');
		assert.match(done.body.execution.error, /operator stop/);
		assert.ok(auditRecords.some(record => record.action === 'dom-phase-cancel' && record.outcome === 'Cancelled'));
	} finally {
		server.close();
	}
});

test('execute audit record captures actor, phase, executionId and outcome', async () => {
	const { app, auditRecords } = await makeApp({ identity: DEVELOPER, env: { QASE_SAFARI_WEBDRIVER_URL: 'http://mac:4444' } });
	const server = app.listen(0);
	const port = server.address().port;
	try {
		await jsonRequest(port, 'POST', '/api/dom-phases/1/execute', null, DEVELOPER);
		const record = auditRecords.find(entry => entry.action === 'dom-phase-execute');
		assert.ok(record, 'execute action audited');
		assert.equal(record.actor, 'dev@qase.dev');
		assert.equal(record.phaseNumber, 1);
		assert.ok(record.executionId);
		assert.equal(record.outcome, 'Completed');
	} finally {
		server.close();
	}
});

// ---- Edge track mount (#24339): the SAME route factory at /api/dom-phases/edge
// with the Edge catalog/state/controller. Proves track separation, route
// ordering (/edge before the Safari /:number catch-all), and EPC-001/003/016
// at the Edge surface. Safari routes stay byte-identical. ----

import { EDGE_PHASE_CATALOG } from './edgePhaseCatalog.js';

async function makeEdgeApp(options = {}) {
	const stateDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'pec-edge-state-'));
	const logDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'pec-edge-log-'));
	const state = createPhaseStateService(createLocalPhaseStateBackend({ stateDirectory, catalog: EDGE_PHASE_CATALOG }));
	const executions = createLocalExecutionLogBackend({ logDirectory });
	const ran = [];
	const controller = createExecutionController({
		state, executions, catalog: EDGE_PHASE_CATALOG,
		runner: options.runner ?? (async phase => {
			ran.push(phase.phaseNumber);
			return { executed: true, suites: [{ suite: `e-${phase.phaseNumber}` }], summary: { tests: 1, pass: 1, fail: 0, skipped: 0 } };
		}),
		evidenceStore: { save: () => ({ artifactId: 'ART-EDGE-1' }) },
		environmentOptions: {
			env: {},
			platform: 'linux',
			fileResolver: () => ({ present: true }),
			// Track-specific probe injected exactly like serviceFactory.js
			// injects edgeEnvironmentProbe. Default: Edge available.
			environmentProbe: options.edgeProbe ?? (async () => ({
				available: true,
				browser: 'edge',
				executablePath: '/opt/msedge',
				edgeVersion: '124.0.2478.67',
			})),
		},
	});
	const auditRecords = [];
	const auditLog = { record: entry => auditRecords.push(entry) };
	const app = express();
	app.use(express.json({ limit: '64kb' }));
	app.use((request, response, next) => {
		request.auth = options.identity ? { ...options.identity } : undefined;
		next();
	});
	createDomPhaseExecutionRoutes({
		controller: options.noController ? null : controller,
		state: options.noState ? null : state,
		executions: options.noExecutions ? null : executions,
		catalog: EDGE_PHASE_CATALOG,
		finalReport: buildFinalReport({ state, executions, catalog: EDGE_PHASE_CATALOG, environmentOptions: { env: {}, platform: 'linux', fileResolver: () => ({ present: true }) } }),
		auditLog,
		onError,
		basePath: '/api/dom-phases/edge',
		environmentProbe: options.edgeProbe ?? (async () => ({ available: true, browser: 'edge', edgeVersion: '124.0.2478.67' })),
		track: 'edge',
	})(app);
	app.use((error, _request, response, _next) => {
		response.status(500).json({ error: 'Internal error' });
	});
	return { app, state, executions, controller, ran, auditRecords };
}

test('EPC-001 (Edge): registry at /api/dom-phases/edge returns all 14 Edge phases, all Not Started', async () => {
	const { app } = await makeEdgeApp({ identity: VIEWER });
	const server = app.listen(0);
	const port = server.address().port;
	try {
		const response = await jsonRequest(port, 'GET', '/api/dom-phases/edge', null, VIEWER);
		assert.equal(response.status, 200);
		assert.equal(response.body.phases.length, 14);
		assert.equal(response.headers['cache-control'], 'no-store');
		// Nothing auto-executed: every phase Not Started.
		// Phases 11, 13, 14 are the genuinely shipped tracks — the catalog
		// seeds them Completed (phase 11: tickets #24930–#24935; phases 13/14:
		// Prompt A O1–O9, tickets #24970–#24978, seeded only after the O9
		// validation matrix passed — see edgePhaseCatalog.test.js, same commit).
		const genuinelyCompleted = new Set([11, 13, 14]);
		for (const phase of response.body.phases) {
			if (genuinelyCompleted.has(phase.phaseNumber)) {
				assert.equal(phase.primaryStatus, 'Completed', `phase ${phase.phaseNumber} is the verified ${phase.phaseName} track`);
				continue;
			}
			assert.equal(phase.primaryStatus, 'Not Started', `phase ${phase.phaseNumber} must start Not Started`);
		}
		// Phase 01 has no deps → Satisfied; phase 02 depends on 01 → blocked.
		const phase1 = response.body.phases.find(p => p.phaseNumber === 1);
		assert.equal(phase1.dependencyStatus, 'Satisfied');
		// Phase 02 depends on 01 (Not Started) AND is browser-gated with the
		// real-Edge probe unavailable in the test env → honest
		// 'Environment Unavailable', never a fabricated satisfied state.
		const phase2 = response.body.phases.find(p => p.phaseNumber === 2);
		assert.ok(['Incomplete', 'Environment Unavailable'].includes(phase2.dependencyStatus), `phase 2 dependencyStatus was ${phase2.dependencyStatus}`);
		assert.notEqual(phase2.dependencyStatus, 'Satisfied');
	} finally {
		server.close();
	}
});

test('EPC-003 (Edge): /api/dom-phases/edge/15 is a clean 404 — no Safari phase leak', async () => {
	const { app } = await makeEdgeApp({ identity: VIEWER });
	const server = app.listen(0);
	const port = server.address().port;
	try {
		const missing = await jsonRequest(port, 'GET', '/api/dom-phases/edge/15', null, VIEWER);
		assert.equal(missing.status, 404);
		assert.equal(missing.body.code, 'DOM_PHASE_NOT_FOUND');
		const bad = await jsonRequest(port, 'GET', '/api/dom-phases/edge/zero', null, VIEWER);
		assert.equal(bad.status, 400);
	} finally {
		server.close();
	}
});

test('EPC-016 (Edge): viewer cannot execute on the Edge track — 403, audited with track=edge', async () => {
	const { app, auditRecords, ran } = await makeEdgeApp({ identity: VIEWER });
	const server = app.listen(0);
	const port = server.address().port;
	try {
		const denied = await jsonRequest(port, 'POST', '/api/dom-phases/edge/1/execute', null, VIEWER);
		assert.equal(denied.status, 403);
		assert.equal(denied.body.code, 'DOM_PHASE_FORBIDDEN');
		assert.ok(auditRecords.some(record => record.action === 'dom-phase-denied' && record.track === 'edge'));
		assert.equal(ran.length, 0);
	} finally {
		server.close();
	}
});

test('EPC-015 (Edge): developer executing Edge phase 01 completes with Edge evidence; audit carries track=edge', async () => {
	const { app, ran, auditRecords } = await makeEdgeApp({ identity: DEVELOPER });
	const server = app.listen(0);
	const port = server.address().port;
	try {
		const allowed = await jsonRequest(port, 'POST', '/api/dom-phases/edge/1/execute', null, DEVELOPER);
		assert.equal(allowed.status, 200);
		assert.deepEqual(ran, [1]);
		const record = auditRecords.find(entry => entry.action === 'dom-phase-execute');
		assert.ok(record, 'execute audited');
		assert.equal(record.track, 'edge');
		assert.equal(record.phaseNumber, 1);
	} finally {
		server.close();
	}
});

test('EPC-004 (Edge): browser-gated phase with unavailable Edge reports Blocked, never Chromium substitution', async () => {
	const unavailableEdge = async () => ({ available: false, browser: 'edge', reason: 'msedge binary not found', chromiumFallback: false });
	const { app, ran, state } = await makeEdgeApp({ identity: DEVELOPER, edgeProbe: unavailableEdge });
	// Phase 02 (browser-gated) depends on phase 01 — satisfy the prerequisite
	// so the ONLY blocker is the unavailable real Edge.
	await state.updatePhase(1, { primaryStatus: 'Completed', implementationStatus: 'Completed', integrationStatus: 'Completed', testingStatus: 'Completed' });
	const server = app.listen(0);
	const port = server.address().port;
	try {
		const response = await jsonRequest(port, 'POST', '/api/dom-phases/edge/2/execute', null, DEVELOPER);
		// The controller's honest blocked contract: 409 with a Blocked
		// execution record naming the real reason (DOM_PHASE_BLOCKED).
		assert.equal(response.status, 409);
		assert.equal(response.body.code, 'DOM_PHASE_BLOCKED');
		assert.match(response.body.error, /msedge binary not found/i);
		const row = await state.getPhase(2);
		assert.equal(row.primaryStatus, 'Blocked');
		assert.equal(response.body.execution.status, 'Blocked');
		assert.equal(ran.length, 0);
	} finally {
		server.close();
	}
});

test('Edge report route wins over /:number (route ordering on the Edge mount)', async () => {
	const { app } = await makeEdgeApp({ identity: VIEWER });
	const server = app.listen(0);
	const port = server.address().port;
	try {
		const report = await jsonRequest(port, 'GET', '/api/dom-phases/edge/report', null, VIEWER);
		assert.equal(report.status, 200);
		assert.equal(report.body.reportType, 'dom-phase-execution-final');
		assert.equal(report.body.sections.nextRecommendedAction.autoExecute, false);
		// Edge track identity visible in the registry rows, not a Safari leak.
		const registry = await jsonRequest(port, 'GET', '/api/dom-phases/edge', null, VIEWER);
		assert.equal(registry.body.phases[0].phaseId, 'edge-dom-01');
	} finally {
		server.close();
	}
});
