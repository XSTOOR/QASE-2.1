/**
 * Phase 07 · ticket #23887 tests — a11y service + API routes.
 * HONESTY: labeled fakes (manager/sessionManager/runStore/artifactStore/
 * facade). No Safari behavior claimed; live validation deferred.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSafariA11yService } from './a11yService.js';
import { createSafariA11yRoutes } from './a11yApi.js';
import { createSafariInspectionStore } from './inspectionStore.js';
import { SAFARI_A11Y_EXTRACTION_SCRIPT } from './a11yExtractionScript.js';

// ---------- labeled fakes ----------

function fakeManager({ connectStatus = 'initialized' } = {}) {
	return {
		isAlive: () => false,
		connect: async () => ({ status: connectStatus, reason: connectStatus === 'initialized' ? null : 'Remote macOS WebDriver endpoint unavailable.' }),
		execute: async (label, operation) => {
			if (label === 'create-page-facade') return operation({ fakeDriver: true });
			if (label === 'a11y-driver') return null; // no live driver → keyboard Blocked
			return null;
		},
		quit: async () => ({})
	};
}

function fakeSessionManager() {
	let terminated = [];
	return {
		create: async ({ runId }) => ({ ok: true, data: { record: { id: 'sess-1', runId, runtimeFacts: { brandedBinary: { brand: 'Safari', version: '18.2' }, launchedEngineId: 'safari' } } } }),
		terminate: async (id) => { terminated.push(id); return { ok: true }; },
		sweepOrphaned: async () => ({}),
		terminated
	};
}

function fakeRunStore() {
	const commits = [];
	return {
		commits,
		commit: (session, kind, payload) => { commits.push({ session, kind, payload }); return { mode: 'local', committed: true }; }
	};
}

function fakeArtifactStore() {
	const saved = [];
	return { saved, save: (session, artifact) => { saved.push({ session, artifact }); return { artifactId: `ART-${Math.random().toString(16).slice(2, 10).toUpperCase()}` }; } };
}

function fakeFacade() {
	const rec = (id, parent, children, tag, attrs, text) => ({
		elementId: id, parentElementId: parent, childElementIds: children, childCount: children.length,
		tagName: tag, attributes: attrs, text, directText: text,
		accessibleNameParts: { text, directText: text, ariaLabelledby: '', ariaLabel: '', alt: '', title: '', value: '' },
		rect: { x: 0, y: 0, width: 100, height: 20 }, visibilityState: 'visible', state: {}, computed: { display: 'block' }
	});
	const payload = { ok: true, url: 'https://example.test/page', documentTitle: 'T', restrictions: [], records: [
		rec('1', null, ['2'], 'html', { lang: 'en' }, ''),
		rec('2', '1', ['3'], 'body', {}, ''),
		rec('3', '2', ['4'], 'main', {}, ''),
		rec('4', '3', [], 'img', { src: 'hero.jpg' }, '')
	] };
	return {
		goto: async () => ({}),
		evaluate: async (s) => {
			const str = String(s);
			// Phase 14 #24100: module scripts are trusted-probe marked String
			// objects — route on the extraction payload shape instead of
			// strict equality.
			if (str.startsWith('\n(() => {\n\tconst records = [];')) return payload;
			if (str.includes('window.axe.run')) return { testEngine: { version: '4.14.1' }, violations: [], incomplete: [], passes: [] };
			if (str.includes('delete window.axe')) return true;
			if (str.includes('__safariFocusTracker')) return { ok: true, sequence: [], active: null };
			return { ok: true };
		},
		addScriptTag: async () => undefined
	};
}

// ---------- S1: service pipeline ----------

test('S1: full run persists phase-7 report + evidence artifact, teardown bounded (#23887)', async () => {
	const sessions = fakeSessionManager();
	const runStore = fakeRunStore();
	const artifacts = fakeArtifactStore();
	const service = createSafariA11yService({
		webDriverManager: fakeManager(),
		sessionManager: sessions,
		runStore, artifactStore: artifacts,
		facadeFactory: () => fakeFacade(),
		logger: { info() {}, event() { return {}; } }
	});
	const result = await service.run({
		targetUrl: 'https://example.test/page',
		identity: { projectId: 'p1', runId: 'run-1' }
	});
	assert.equal(result.ok, true);
	assert.equal(result.status, 'initialized');
	assert.equal(result.data.scan.checks.keyboard.status, 'blocked', 'no live driver → keyboard honestly Blocked');
	assert.equal(result.data.report.browser, 'Safari');
	assert.equal(result.data.report.safari_version, '18.2');
	// persistence: runStore 'dom-inspection' seam, phase 7 tagged, WITH the
	// session (Phase 3 #25116 fix: commit(session, type, payload) — the scan
	// now lands on the run record inspectionStore.phase7() reads).
	assert.equal(runStore.commits.length, 1);
	assert.equal(runStore.commits[0].kind, 'dom-inspection');
	assert.equal(runStore.commits[0].payload.inspection.kind, 'accessibility-scan');
	assert.equal(runStore.commits[0].payload.inspection.phase, 7);
	assert.equal(runStore.commits[0].payload.inspection.identity.browser, 'Safari');
	// the scan landed on the session in the phase7() read shape + harvest channel
	const record = runStore.commits[0].session;
	assert.equal(record.safariA11yScans.length, 1);
	assert.equal(record.safariA11yInspections[record.safariA11yScans[0].scanId].phase, 7);
	assert.ok(Array.isArray(record.domIntelPhaseReports.safariA11y), 'findings routed to the bug-detection harvest channel');
	// evidence artifact with Safari identity
	assert.equal(artifacts.saved.length, 1);
	assert.equal(artifacts.saved[0].artifact.identity.browser, 'Safari');
	assert.match(artifacts.saved[0].artifact.label, /^safari-a11y-/);
	// teardown
	assert.ok(sessions.terminated.includes('sess-1'));
});

test('S1: no endpoint → honest environment_not_available, nothing persisted (#23887)', async () => {
	const runStore = fakeRunStore();
	const artifacts = fakeArtifactStore();
	const service = createSafariA11yService({
		webDriverManager: fakeManager({ connectStatus: 'environment_not_available' }),
		sessionManager: fakeSessionManager(),
		runStore, artifactStore: artifacts,
		facadeFactory: () => fakeFacade()
	});
	const result = await service.run({ targetUrl: 'https://example.test/page', identity: { runId: 'run-1' } });
	assert.equal(result.ok, false);
	assert.equal(result.status, 'environment_not_available');
	assert.equal(runStore.commits.length, 0);
	assert.equal(artifacts.saved.length, 0);
});

test('S1: missing targetUrl / runId → initialization_failed (#23887)', async () => {
	const service = createSafariA11yService({
		webDriverManager: fakeManager(), sessionManager: fakeSessionManager(),
		runStore: fakeRunStore(), artifactStore: fakeArtifactStore()
	});
	assert.equal((await service.run({ identity: { runId: 'r' } })).status, 'initialization_failed');
	assert.equal((await service.run({ targetUrl: 'https://x.test', identity: {} })).status, 'initialization_failed');
});

// ---------- S2: API routes ----------

function fakeApp() {
	const routes = {};
	const app = {
		get: (path, handler) => { routes[`GET ${path}`] = handler; },
		post: (path, handler) => { routes[`POST ${path}`] = handler; }
	};
	return { app, routes };
}

function fakeRes() {
	const res = {
		code: 200, body: null, headers: {},
		status(c) { res.code = c; return res; },
		json(b) { res.body = b; return res; },
		set(k, v) { res.headers[k] = v; return res; },
		result: () => ({ code: res.code, body: res.body, headers: res.headers })
	};
	return res;
}

test('S2: routes require auth (401) and read roles (403) (#23887)', async () => {
	const { app, routes } = fakeApp();
	createSafariA11yRoutes({ inspectionStore: null, onError: () => {} })(app);
	// 401: no auth
	let res = fakeRes();
	await routes['GET /api/safari/a11y']({ auth: null, query: {} }, res);
	assert.equal(res.result().code, 401);
	// 403: insufficient role
	res = fakeRes();
	await routes['GET /api/safari/a11y']({ auth: { userId: 'u1', role: 'guest' }, query: {} }, res);
	assert.equal(res.result().code, 403);
	// viewer is allowed
	res = fakeRes();
	await routes['GET /api/safari/a11y']({ auth: { userId: 'u1', role: 'viewer' }, query: {} }, res);
	assert.equal(res.result().code, 503, 'store unwired → 503 honest');
});

function storeWithPhase7(payload) {
	return { phase7: async () => payload };
}

test('S2: empty state honest — executed:false, capability disclosed (#23887)', async () => {
	const { app, routes } = fakeApp();
	createSafariA11yRoutes({ inspectionStore: storeWithPhase7(null), onError: () => {} })(app);
	const res = fakeRes();
	await routes['GET /api/safari/a11y']({ auth: { userId: 'u', role: 'developer' }, query: {} }, res);
	const { code, body, headers } = res.result();
	assert.equal(code, 200);
	assert.equal(body.executed, false);
	assert.equal(body.status, 'not_executed');
	assert.match(body.reason, /macOS WebDriver endpoint/);
	assert.match(body.capability, /not_supported/);
	assert.equal(headers['Cache-Control'], 'no-store');
});

test('S2: findings route paginates + severity filter; checks route three-status (#23887)', async () => {
	const payload = {
		inspectionId: 'scan-1', pageUrl: 'https://example.test/page', safariVersion: '18.2',
		summary: { findings: 2, bySeverity: { critical: 1, high: 1 }, checksExecuted: 5, checksBlocked: 3 },
		checks: { keyboard: { status: 'blocked', issues: [] }, extraction: { status: 'completed', issues: [] } },
		findings: [
			{ finding_id: 'f1', rule: 'axe.button-name', severity: 'critical', classification: 'potential_violation', status: 'Failed', category: 'WCAG Violation' },
			{ finding_id: 'f2', rule: 'axe.color-contrast', severity: 'medium', classification: 'inconclusive', status: 'Needs Manual Review', category: 'Manual Verification Required' }
		],
		report: { no_conformance_claim: { disclaimer: 'x' } }
	};
	const { app, routes } = fakeApp();
	createSafariA11yRoutes({ inspectionStore: storeWithPhase7(payload), onError: () => {} })(app);

	let res = fakeRes();
	await routes['GET /api/safari/a11y/findings']({ auth: { userId: 'u', role: 'developer' }, query: { severity: 'critical' } }, res);
	assert.equal(res.result().body.total, 1);
	assert.equal(res.result().body.findings[0].finding_id, 'f1');

	res = fakeRes();
	await routes['GET /api/safari/a11y/findings']({ auth: { userId: 'u', role: 'developer' }, query: { page: '2', pageSize: '1' } }, res);
	assert.equal(res.result().body.findings.length, 1);
	assert.equal(res.result().body.total, 2);

	res = fakeRes();
	await routes['GET /api/safari/a11y/checks']({ auth: { userId: 'u', role: 'viewer' }, query: {} }, res);
	assert.equal(res.result().body.checksExecuted, 5);
	assert.equal(res.result().body.checksBlocked, 3);
	assert.ok(res.result().body.checks.keyboard);
});

// ---------- store: phase7 accessor ----------

test('S2: inspectionStore.phase7 surfaces only Safari-tagged phase-7 payloads (#23887)', async () => {
	const runs = {
		listAll: () => [{ id: 'r1' }],
		getAny: async (id) => ({
			domInspections: [],
			safariA11yScans: [{ scanId: 'scan-9' }],
			safariA11yInspections: { 'scan-9': { inspectionId: 'scan-9', phase: 7, pageUrl: 'u', findings: [{ severity: 'low' }], identity: { browser: 'Safari', launchedEngine: 'safari' } } }
		})
	};
	const store = createSafariInspectionStore({ runs });
	const data = await store.phase7();
	assert.equal(data.inspectionId, 'scan-9');
	assert.equal(data.phase, 7);
	// non-Safari payload → honest null
	const chromeRuns = {
		listAll: () => [{ id: 'r1' }],
		getAny: async () => ({ safariA11yScans: [{ scanId: 'c1' }], safariA11yInspections: { c1: { phase: 7, identity: { browser: 'Chrome', launchedEngine: 'chromium' } } } })
	};
	const store2 = createSafariInspectionStore({ runs: chromeRuns });
	assert.equal(await store2.phase7(), null, 'Chrome payload never surfaced as Safari');
});
