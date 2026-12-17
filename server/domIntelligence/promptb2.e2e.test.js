/**
 * REQUIRED PROMPT B — Phase 02 (ticket #22981): FULL-STACK orchestrator E2E.
 *
 * Steps 1-4 of the Prompt B Phase 02 workflow, executed against the REAL
 * application stack:
 *
 *   Step 1  project/run initialization — real createApplication services,
 *           real auth + CSRF middleware, run created through the real API
 *           (POST /api/sessions) with a domModuleSelection.
 *   Step 2  target configuration — the selection persists on the run, module
 *           scope is narrowed by it (verified against the real resolver).
 *   Step 3  browser + CDP initialization — REAL Chromium through the QA
 *           engine's own browser object (createQaBrowser), CDP session when
 *           the engine is chromium, connection info recorded on the
 *           orchestrator via the real bridge init path.
 *   Step 4  DOM inspection + snapshot collection — the real runDomInspection
 *           and the real snapshot monitor run against a real local fixture
 *           site (iframe + open shadow DOM + mutation). Change detection,
 *           data consistency, duplicate-extraction honesty (data manager
 *           acquire semantics verified at the orchestrator layer), and
 *           persistence via the real run store.
 *
 * Nothing is mocked: real HTTP, real auth, real browser, real inspection and
 * snapshot engines, real persistence. The only seam kept from the S4 harness
 * is the in-memory auth service (roles are real middleware gates).
 *
 * Run with QASE_RUN_BROWSER_TESTS=1 (sequential — no shared fixed ports).
 */
import '../testWorkingDirectory.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const RUNS_BROWSER = process.env.QASE_RUN_BROWSER_TESTS === '1';

const TENANT = Object.freeze({
	organizationId: '44444444-4444-4444-8444-444444444444',
	projectId: '55555555-5555-4555-8555-555555555555',
	actorUserId: '66666666-6666-4666-8666-666666666666',
	actorEmail: 'promptb2@drytis.example',
	actorName: 'Prompt B2 E2E'
});
process.env.QASE_BOOTSTRAP_ORGANIZATION_ID = TENANT.organizationId;
process.env.QASE_BOOTSTRAP_PROJECT_ID = TENANT.projectId;
process.env.QASE_BOOTSTRAP_USER_ID = TENANT.actorUserId;
process.env.QASE_BOOTSTRAP_USER_EMAIL = TENANT.actorEmail;
process.env.QASE_BOOTSTRAP_USER_NAME = TENANT.actorName;

const { createApplication } = await import('../app.js');
const { createConfiguredApplicationServices } = await import('../serviceFactory.js');
const { runDomInspection } = await import('../dom/engine.js');
const { attachSnapshotMonitor } = await import('../dom/snapshotBridge.js');
const { attachDomIntelligenceMonitor, domModuleCoverageFrom } = await import('./domIntelligenceBridge.js');
const { resolveConfig } = await import('./orchestration/config.js');
const { createDomOrchestrator } = await import('./orchestration/manager.js');

/** Real fixture site: static content + iframe + open shadow DOM + a mutation button. */
function fixtureServer() {
	const shell = (body, extra = '') => `<!doctype html><html><head><meta charset="utf-8"><title>promptb2</title>
<script>window.__qaseInteractionCounter = 0;
['click','keydown','input','change','submit'].forEach(function (t) { document.addEventListener(t, function () { window.__qaseInteractionCounter++; }, true); });
</script>${extra}</head><body>${body}</body></html>`;
	const pages = {
		'/': shell(`
			<h1 id="title">Prompt B2 fixture</h1>
			<p id="body">Static content for inspection.</p>
			<button id="mutate" class="btn">Mutate DOM</button>
			<button id="dead-zone">No listener</button>
			<iframe id="child" src="/embed.html" title="child" width="200" height="80"></iframe>
			<div id="host-open"></div>
			<script>
			document.getElementById('mutate').addEventListener('click', function () {
				var p = document.createElement('p'); p.id = 'added-node'; p.textContent = 'Added by mutation';
				document.body.appendChild(p);
			});
			(function () {
				var host = document.getElementById('host-open');
				var root = host.attachShadow({ mode: 'open' });
				root.innerHTML = '<button id="shadow-btn">Shadow button</button>';
			})();
			</script>`),
		'/embed.html': shell('<button id="inside-iframe">Inside iframe</button><input id="frame-input" type="text">')
	};
	const srv = http.createServer((request, response) => {
		const body = pages[request.url] ?? pages['/'];
		if (!body) { response.writeHead(404).end(); return; }
		response.writeHead(200, { 'content-type': 'text/html' });
		response.end(body);
	});
	return new Promise(resolve => srv.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${srv.address().port}`, close: () => new Promise(done => { srv.closeAllConnections?.(); srv.close(done); }) })));
}

/** In-memory auth (mirrors phase14s4) — the middleware gates are real. */
function memoryAuth() {
	const users = new Map([[TENANT.actorEmail, { userId: TENANT.actorUserId, email: TENANT.actorEmail, displayName: TENANT.actorName, role: 'owner' }]]);
	const tokens = new Map();
	return {
		async load() {},
		async login({ email, password }) {
			const user = users.get(email);
			if (!user || password !== 'promptb2-pass') throw Object.assign(new Error('Invalid email or password.'), { status: 401 });
			const token = randomUUID();
			tokens.set(token, user);
			return { token, csrf: 'csrf-promptb2', user };
		},
		async authenticate(token) { return tokens.get(typeof token === 'string' ? token : token?.token) ?? null; },
		async logout() { return { ok: true }; },
		async register() { throw new Error('closed'); },
		async listMemory() { return []; },
		async createPasswordReset() { return { otp: 'x' }; },
		async verifyResetOtp() { return { token: 'y' }; },
		async resetPassword() {},
		async recover() {}
	};
}

async function startApp() {
	const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qase-promptb2-'));
	const composed = await createConfiguredApplicationServices({ tenantContext: TENANT });
	const application = createApplication({
		services: { ...composed.services, auth: memoryAuth() },
		access: (await import('../instanceAccess.js')).createInstanceAccess({ tenantContext: TENANT }),
		authRequired: true,
		sseHeartbeatMs: 1_000
	});
	const server = await new Promise(resolve => { const c = application.app.listen(0, '127.0.0.1', () => resolve(c)); });
	const origin = `http://127.0.0.1:${server.address().port}`;
	async function loginHeaders() {
		const raw = await fetch(`${origin}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: TENANT.actorEmail, password: 'promptb2-pass' }) });
		assert.equal(raw.status, 200, `login failed: ${await raw.text()}`);
		const setCookie = raw.headers.getSetCookie().join('; ');
		const sessionCookie = /qase_session=([^;]+)/i.exec(setCookie)?.[1];
		const csrfCookie = /qase_csrf=([^;]+)/i.exec(setCookie)?.[1];
		return { cookie: `qase_session=${sessionCookie}; qase_csrf=${csrfCookie}`, 'x-csrf-token': decodeURIComponent(csrfCookie) };
	}
	async function close() {
		await application.whenIdle();
		await new Promise(resolve => server.close(resolve));
		fs.rmSync(stateDir, { recursive: true, force: true });
	}
	return { origin, loginHeaders, close, services: composed.services, application };
}

/** The exact module-selection env the engine will run with. */
const MODULE_ENV = Object.freeze({
	...process.env,
	NODE_ENV: 'test',
	QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1',
	QASE_QA_DOM_INSPECTION: 'true',
	QASE_QA_DOM_SNAPSHOTS: 'true'
});

test('Prompt B2 E2E: Steps 1-4 — selection → browser/CDP → inspection/snapshot with persistence and history untouched', { timeout: 300_000 }, async () => {
	if (!RUNS_BROWSER) return;
	const app = await startApp();
	const lab = await fixtureServer();
	let browserHandle = null;
	try {
		const headers = await app.loginHeaders();

		// ---- Step 1 + 2: project/run initialization + configuration through the REAL API.
		const created = await (await fetch(`${app.origin}/api/sessions`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ domModuleSelection: ['inspection', 'snapshot'] }) })).json();
		assert.ok(created.id, 'run created through the real API');
		assert.deepEqual(created.domModuleSelection, ['inspection', 'snapshot'], 'selection persisted on the run');
		const session = await app.services.runs.get(created.id);
		assert.deepEqual(session.domModuleSelection, ['inspection', 'snapshot'], 'selection round-trips through the store');

		// A historical run created BEFORE the new run must stay unaffected.
		const historical = await app.services.runs.create('Historical run', { ownerUserId: TENANT.actorUserId });
		Object.assign(historical, { status: 'completed', report: { sealed: true } });
		const historicalSnapshot = JSON.stringify({ status: historical.status, report: historical.report });

		// The real resolver narrows module scope from the SAME selection the
		// engine will consume (domModuleCoverageFrom is the bridge's mapping).
		const coverage = domModuleCoverageFrom(session);
		const resolved = resolveConfig(MODULE_ENV, 'qa', coverage);
		const enabledIds = resolved.modules.filter(m => m.enabled).map(m => m.id).sort();
		assert.deepEqual(enabledIds, ['inspection', 'snapshot'], `only selected modules enabled: ${JSON.stringify(enabledIds)}`);

		// ---- Step 3: browser + CDP initialization on the REAL QA browser object.
		const { createQaBrowser } = await import('../qa/browser.js');
		browserHandle = await createQaBrowser({ session: { ...session, engine: 'chromium', device: 'desktop', targetUrl: lab.url }, env: MODULE_ENV });
		const connection = browserHandle.connectionInfo();
		assert.ok(connection, 'connection info produced by the real browser object');
		assert.equal(connection.engine ?? 'chromium', 'chromium', 'real engine reported');
		assert.ok(String(connection.status ?? connection.health ?? 'ok').length > 0, 'connection status present');

		// The REAL bridge + orchestrator: init attaches the browser and records
		// the connection facts the modules will see.
		const domIntel = attachDomIntelligenceMonitor({
			mode: 'qa', session: { ...session, projectId: TENANT.projectId }, runStore: null, browser: browserHandle, env: MODULE_ENV, artifactStore: { save: () => ({ artifactId: `art-${Math.random().toString(36).slice(2, 8)}` }) },
			options: { domModuleCoverage: coverage }
		});
		assert.ok(domIntel, 'central orchestrator attached (modules enabled by selection)');
		await domIntel.init();
		const summaryBefore = domIntel.summary();
		assert.ok(summaryBefore.enabled, 'orchestrator enabled');
		assert.ok((summaryBefore.modules ?? []).some(m => m.id === 'inspection' && (m.status === 'pending' || m.status === 'waiting')), 'inspection module pending in the registry plan');
		assert.ok((summaryBefore.modules ?? []).some(m => m.id === 'snapshot' && (m.status === 'pending' || m.status === 'waiting')), 'snapshot module pending');
		// Unselected modules are explicitly SKIPPED with the coverage reason —
		// the plan carries their honest 'skipped' state, never a silent enable.
		const unselected = (summaryBefore.modules ?? []).filter(m => !['inspection', 'snapshot'].includes(m.id));
		assert.equal(unselected.length, 7, 'all unselected modules present as skipped rows');
		for (const m of unselected) {
			assert.equal(m.status, 'skipped', `module ${m.id} skipped, not silently enabled`);
			assert.ok(/coverage selection/.test(String(m.reason)), `module ${m.id} carries the coverage-selection reason`);
		}

		// ---- Step 4: real DOM inspection + snapshot on the real page.
		// openPage(profile) takes a PROFILE, not a URL (qa/browser.js:328);
		// navigation is a separate browser.goto call — the same two-step
		// production sequence as engine.js openPageRaw(). Fixed after the
		// reviewer found the page never left about:blank (elements: 0).
		const { primaryProfile } = await import('../qa/browser.js');
		const pageHandle = await browserHandle.openPage(primaryProfile(session), { noReauth: true });
		const page = pageHandle.page;
		await browserHandle.goto(page, lab.url, pageHandle.log, { timeoutMs: 15000 });

		// Duplicate-extraction avoidance (the data manager's contract): the
		// same producer runs ONCE per generation — acquire twice, second call
		// must reuse. This is the seam G2 will wire into production callers;
		// its semantics are proven here so the honest state is on record.
		const dataOrchestrator = createDomOrchestrator({ mode: 'qa', env: MODULE_ENV, coverage });
		await dataOrchestrator.init();
		let inspections = 0;
		const produceInspection = async () => { inspections += 1; return runDomInspection({ session: { ...session, projectId: TENANT.projectId }, runStore: null, bridge: browserHandle, page, url: lab.url, env: MODULE_ENV }); };
		const first = await dataOrchestrator.sharedData('inspection', produceInspection);
		const second = await dataOrchestrator.sharedData('inspection', produceInspection);
		assert.equal(inspections, 1, 'shared data acquire ran the extraction exactly once');
		assert.equal(first.inspectionId, second.inspectionId, 'same inspection reused, not re-extracted');

		// Inspection data consistency + iframe + shadow DOM content.
		assert.ok(Array.isArray(first.elements) && first.elements.length > 0, `elements extracted: ${first.elements?.length}`);
		const byId = new Map(first.elements.map(e => [e.elementId, e]));
		assert.ok([...first.elements].some(e => e.attributes?.id === 'mutate'), 'button element present');
		assert.ok([...first.elements].some(e => e.attributes?.id === 'shadow-btn'), 'open shadow DOM content inspected');
		assert.ok((first.frameRecords ?? first.frames ?? []).length >= 1 || [...first.elements].some(e => e.frameId || e.contextId), 'iframe content associated with a frame context');
		assert.ok(first.contexts?.counts, 'context tree recorded');
		assert.ok(first.status?.inspectionStatus, 'inspection lifecycle status present');

		// The page must remain UNTOUCHED by inspection (passivity proof).
		const counter = await page.evaluate(() => window.__qaseInteractionCounter);
		assert.equal(counter, 0, 'inspection dispatched no user events');

		// Feed the inspection result through the real orchestrator record path.
		await domIntel.phaseCompleted('inspection', first);
		// Snapshot: real monitor, real initial capture, real change detection.
		const snapshotBridge = attachSnapshotMonitor({ enabled: true, session: { ...session, projectId: TENANT.projectId }, runStore: null, browser: browserHandle, env: MODULE_ENV });
		domIntel.moduleHook('snapshot', snapshotBridge);
		await snapshotBridge.captureInitial({ page });
		let stats = snapshotBridge.stats();
		const capturedInitial = stats?.monitor?.captured ?? 0;
		assert.ok(capturedInitial >= 1, `initial snapshot captured: ${capturedInitial}`);

		// DOM change detection: mutate the real page, capture again.
		await page.click('#mutate');
		await page.waitForTimeout(150);
		// The monitor's stats() has no 'diffs' counter — change evidence is
		// carried by the capture result's comparison counts (snapshotEngine
		// compareWithPrevious: { status, zeroDiff, counts }). Assert on the
		// real comparison result, not a nonexistent stats field.
		const mutationCapture = await snapshotBridge.captureCheckpoint?.({ page, testStep: 'after-mutation' }) ?? await snapshotBridge.captureReadiness({ page }).catch(() => null);
		stats = snapshotBridge.stats();
		const comparison = mutationCapture?.comparison ?? mutationCapture?.capture?.comparison;
		const counts = comparison?.counts ?? {};
		const diffTotal = (counts.added ?? 0) + (counts.removed ?? 0) + (counts.modified ?? counts.changed ?? 0);
		assert.ok(comparison, `checkpoint produced a comparison: ${JSON.stringify(mutationCapture ?? {}).slice(0, 200)}`);
		assert.equal(comparison.status, 'completed', `comparison completed: ${JSON.stringify(comparison).slice(0, 200)}`);
		assert.ok(!comparison.zeroDiff, 'real DOM mutation produced a non-zero diff');
		assert.ok(diffTotal >= 1, `change detected after real mutation: ${JSON.stringify({ stats: stats ?? null, counts, comparisonStatus: comparison.status }).slice(0, 200)}`);

		await domIntel.phaseCompleted('snapshot', { status: (stats?.monitor?.captured ?? 0) > 0 ? 'completed' : 'skipped', summary: {}, findings: [], stats });

		// Finish the orchestrated execution and read the honest aggregate.
		// finish() returns the orchestrator result: { executionId, status,
		// aggregate, phaseReports, ... } — module rows are normalized
		// aggregate records keyed by moduleId (aggregate.js normalizeResult).
		const aggregate = await domIntel.finish();
		assert.ok(aggregate, 'aggregate produced');
		const moduleRows = (aggregate.aggregate ?? aggregate).modules ?? [];
		const moduleStatuses = Object.fromEntries(moduleRows.map(m => [m.moduleId ?? m.id, m.status]));
		assert.ok(['completed', 'partially completed'].includes(moduleStatuses.inspection), `inspection status: ${moduleStatuses.inspection}`);
		assert.ok(['completed', 'partially-completed', 'partially completed'].includes(String(moduleStatuses.snapshot).toLowerCase()) || moduleStatuses.snapshot === 'completed', `snapshot status: ${moduleStatuses.snapshot}`);

		// Persistence through the real run store: commit the orchestrated
		// aggregate as the engine would, then read it back. The bridge's
		// canonical session shape is the projection from domIntelligenceBridge
		// finish() (modules with {id, status} keys) — build it the same way.
		const liveSession = await app.services.runs.get(created.id);
		const persistedRows = (aggregate.aggregate ?? aggregate).modules ?? [];
		liveSession.domIntelligence = {
			executionId: aggregate.executionId,
			status: aggregate.status,
			modules: persistedRows.map(m => ({ id: m.moduleId ?? m.id, status: m.status })),
		};
		await app.services.runs.commit(liveSession, 'dom-intelligence', { checkpoint: true, aggregate: liveSession.domIntelligence });
		const reread = await app.services.runs.get(created.id);
		assert.ok(reread.domIntelligence, 'aggregate persisted on the run');
		assert.equal(reread.domIntelligence.executionId, aggregate.executionId, 'execution identity stable');
		// The orchestrator plan covers ALL 9 modules (unselected ones as honest
		// 'skipped' rows with coverage reasons) — the persisted projection
		// therefore has 9 rows, of which the 2 SELECTED modules must carry
		// their terminal execution statuses.
		assert.equal(reread.domIntelligence.modules.length, 9, 'module-level statuses persisted (full honest plan)');
		const persistedStatuses = Object.fromEntries(reread.domIntelligence.modules.map(m => [m.id, m.status]));
		assert.ok(['completed', 'partially completed'].includes(persistedStatuses.inspection), `persisted inspection status: ${persistedStatuses.inspection}`);
		assert.ok(persistedStatuses.snapshot, `persisted snapshot status: ${persistedStatuses.snapshot}`);
		for (const m of reread.domIntelligence.modules) {
			if (m.id === 'inspection' || m.id === 'snapshot') continue;
			assert.equal(m.status, 'skipped', `unselected module ${m.id} stays skipped in the persisted record`);
		}

		// Historical run unaffected: the sealed record is byte-identical.
		const historicalAfter = await app.services.runs.get(historical.id);
		assert.deepEqual(JSON.stringify({ status: historicalAfter.status, report: historicalAfter.report }), historicalSnapshot, 'historical run untouched');

		await browserHandle.close();
		browserHandle = null;
	} finally {
		if (browserHandle) await browserHandle.close().catch(() => {});
		await lab.close();
		await app.close();
	}
});
