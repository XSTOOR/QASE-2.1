/**
 * Safari DOM Phase 04 — advanced inspection service integration tests
 * (ticket #23657).
 *
 * LABELED FAKES only: webDriverManager, sessionManager, facade, runStore,
 * artifactStore, and the extraction payload shape. Never presented as proof
 * of native Safari behavior. Live Safari validation deferred (deviation
 * authorized 2026-12-08).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSafariAdvancedInspectionService } from './advancedInspectionService.js';
import { SAFARI_DOM_EXTRACTION_SCRIPT_V2 } from './inspectionScript.js';

/** FAKE — V2 extraction result shaped like the in-page script's return. */
function fakeExtractionPayload() {
	return {
		records: [
			{ elementId: 'el-0', parentElementId: null, childElementIds: ['el-1', 'el-2'], tagName: 'html', role: '', attributes: {}, text: '', contextId: 'document', visibilityState: 'visible' },
			{ elementId: 'el-1', parentElementId: 'el-0', childElementIds: [], tagName: 'iframe', role: '', attributes: { src: 'https://app.example.test/embed' }, text: '', contextId: 'document', visibilityState: 'visible' },
			{ elementId: 'el-2', parentElementId: 'el-1', childElementIds: [], tagName: 'div', role: '', attributes: {}, text: '', contextId: 'document/frame0', visibilityState: 'visible' },
			// Shadow host with open shadow children in a shadow context.
			{ elementId: 'el-3', parentElementId: 'el-0', childElementIds: ['el-4'], tagName: 'my-widget', role: '', attributes: {}, text: '', contextId: 'document', visibilityState: 'visible' },
			{ elementId: 'el-4', parentElementId: 'el-3', childElementIds: [], tagName: 'span', role: '', attributes: {}, text: '', contextId: 'document/shadow1', visibilityState: 'visible' }
		],
		restrictions: [{ contextId: 'document', frame: 'https://other.example.net/w', reason: 'cross-origin iframe: access restricted by the browser' }],
		closedShadowHosts: [],
		documentUrl: 'https://app.example.test/page',
		extractedAt: new Date().toISOString(),
		summary: { inspectionStatus: 'initialized', elementCount: 5 },
		contextTree: { 'document': { kind: 'document', children: ['document/frame0', 'document/shadow1'] } },
		selectorSummary: { validated: 0, total: 5 }
	};
}

/** FAKE — facade delegating evaluate to canned results per script.
 * Mirrors the real runner contract: scripts arrive wrapped as
 * `return ${SCRIPT}` and results come back as { ok, value }. */
function createFakeFacade() {
	const evaluateResults = new Map();
	let currentUrl = 'https://app.example.test/page';
	const restrictions = [];
	return {
		label: 'FAKE-safari-page-facade',
		evaluate: async (script) => {
			// The real runner wraps scripts: `return ${SCRIPT}` — match on the
			// script body including its leading newline, not the wrapper.
			const body = String(script).replace(/^return/, '');
			if (body.includes(SAFARI_DOM_EXTRACTION_SCRIPT_V2.slice(0, 80)) || /querySelectorAll\("iframe,frame"\)/.test(script)) {
				return { ok: true, value: fakeExtractionPayload() };
			}
			if (/closedShadowHosts/.test(script)) {
				return { ok: true, value: { closedShadowHosts: [] } };
			}
			if (script.includes('__safariDynamicObserver')) {
				if (script.includes('o.buffer.splice')) {
					return { ok: true, value: { events: [{ kind: 'element-added', detail: { tag: 'DIV', id: null }, at: new Date().toISOString() }] } };
				}
				return { ok: true, value: { installed: true } };
			}
			return { ok: true, value: {} };
		},
		goto: async (url) => {
			currentUrl = url;
			return { ok: true, status: 'initialized' };
		},
		url: async () => currentUrl,
		frames: async () => ({ ok: true, data: { value: [] } }),
		screenshot: async () => ({ ok: true }),
		restrictions: () => [...restrictions]
	};
}

/** FAKE — webDriverManager exposing the driver to the facade factory. */
function createFakeWebDriverManager({ connectStatus = 'initialized' } = {}) {
	const driver = {
		label: 'FAKE-selenium-driver',
		executeScript: async (script) => ({ ok: true, value: script.includes('iframe,frame') ? fakeExtractionPayload() : {} }),
		getCurrentUrl: async () => 'https://app.example.test/page',
		takeScreenshot: async () => ({ ok: true }),
		get: async () => ({ ok: true, status: 'initialized' }),
		switchTo: {
			frame: async () => ({ ok: true }),
			defaultContent: async () => ({ ok: true }),
			parentFrame: async () => ({ ok: true })
		}
	};
	return {
		label: 'FAKE-web-driver-manager',
		isAlive: () => true,
		connect: async () => ({ status: connectStatus, reason: null }),
		quit: async () => ({ ok: true }),
		execute: async (action, fn) => fn(driver)
	};
}

/** FAKE — session manager. */
function createFakeSessionManager() {
	return {
		label: 'FAKE-session-manager',
		create: async ({ runId }) => ({ ok: true, data: { record: { id: `sess-${runId}`, runtimeFacts: { brandedBinary: { brand: 'Safari' }, launchedEngineId: 'safari' } } } }),
		terminate: async () => ({ ok: true }),
		sweepOrphaned: async () => ({ ok: true })
	};
}

/** FAKE — runStore with commit seam (real contract: commit(session, 'dom-inspection', { checkpoint, inspection })). */
function createFakeRunStore() {
	const commits = [];
	return {
		label: 'FAKE-run-store',
		commits,
		commit: async (session, type, envelope) => {
			commits.push(envelope);
			return { mode: 'local', committed: true, inspectionId: envelope?.inspection?.inspectionId };
		}
	};
}

/** FAKE — artifactStore with save seam. */
function createFakeArtifactStore() {
	const saves = [];
	return {
		label: 'FAKE-artifact-store',
		saves,
		save: (session, descriptor) => {
			const artifact = { artifactId: `ART-FAKE${saves.length + 1}`, ...descriptor };
			saves.push(artifact);
			return artifact;
		}
	};
}

test('run: full advanced inspection pipeline returns ok with phase4 report (integration, labeled fakes)', async () => {
	const facade = createFakeFacade();
	const manager = createFakeWebDriverManager();
	const service = createSafariAdvancedInspectionService({
		webDriverManager: manager,
		sessionManager: createFakeSessionManager(),
		runStore: createFakeRunStore(),
		artifactStore: createFakeArtifactStore(),
		facadeFactory: () => Promise.resolve(facade)
	});
	const result = await service.run({
		targetUrl: 'https://app.example.test/page',
		identity: { projectId: 'p1', runId: 'run-1', pageUrl: 'https://app.example.test/page' },
		monitoring: { observeCount: 2 }
	});
	assert.equal(result.ok, true);
	assert.equal(result.status, 'initialized');
	assert.ok(result.data.phase4, 'phase4 report present');
	assert.equal(result.data.phase4.reportVersion, 1);
	assert.ok(result.data.phase4.hierarchy.nodeCount >= 1, 'hierarchy nodes built');
	assert.equal(result.data.persistence.committed, true);
	assert.ok(result.data.evidence.artifactId, 'evidence artifact saved');
});

test('run: missing targetUrl → honest initialization_failed, no browser touched', async () => {
	const manager = createFakeWebDriverManager();
	const service = createSafariAdvancedInspectionService({
		webDriverManager: manager,
		sessionManager: createFakeSessionManager(),
		runStore: createFakeRunStore(),
		artifactStore: createFakeArtifactStore(),
		facadeFactory: () => Promise.resolve(createFakeFacade())
	});
	const result = await service.run({ targetUrl: '', identity: { runId: 'run-2' } });
	assert.equal(result.ok, false);
	assert.equal(result.status, 'initialization_failed');
});

test('run: missing identity.runId → honest initialization_failed (no persistence target)', async () => {
	const service = createSafariAdvancedInspectionService({
		webDriverManager: createFakeWebDriverManager(),
		sessionManager: createFakeSessionManager(),
		runStore: createFakeRunStore(),
		artifactStore: createFakeArtifactStore(),
		facadeFactory: () => Promise.resolve(createFakeFacade())
	});
	const result = await service.run({ targetUrl: 'https://app.example.test/page', identity: {} });
	assert.equal(result.ok, false);
	assert.equal(result.status, 'initialization_failed');
	assert.match(result.reason, /identity\.runId/);
});

test('run: no WebDriver endpoint → environment_not_available propagated verbatim, never fabricated', async () => {
	const manager = createFakeWebDriverManager({ connectStatus: 'environment_not_available' });
	manager.isAlive = () => false;
	manager.connect = async () => ({ status: 'environment_not_available', reason: 'No Safari WebDriver endpoint (QASE_SAFARI_WEBDRIVER_URL is unset). Real macOS host required.' });
	const service = createSafariAdvancedInspectionService({
		webDriverManager: manager,
		sessionManager: createFakeSessionManager(),
		runStore: createFakeRunStore(),
		artifactStore: createFakeArtifactStore(),
		facadeFactory: () => Promise.resolve(createFakeFacade())
	});
	const result = await service.run({ targetUrl: 'https://app.example.test/page', identity: { runId: 'run-3' } });
	assert.equal(result.ok, false);
	assert.equal(result.status, 'environment_not_available');
	assert.match(result.reason, /QASE_SAFARI_WEBDRIVER_URL/);
});

test('run: frame switching failure is isolated, inspection still completes (honest per-frame failure)', async () => {
	const facade = createFakeFacade();
	const manager = createFakeWebDriverManager();
	manager.execute = async (action, fn) => {
		if (action === 'create-frame-switching') return null; // switching unavailable
		return fn(driverOf(manager));
	};
	function driverOf(m) { return m.driver; }
	// expose the fake driver for the override above
	manager.driver = {
		label: 'FAKE-selenium-driver',
		executeScript: async (script) => ({ ok: true, value: script.includes('iframe,frame') ? fakeExtractionPayload() : {} }),
		getCurrentUrl: async () => 'https://app.example.test/page',
		takeScreenshot: async () => ({ ok: true }),
		get: async () => ({ ok: true, status: 'initialized' }),
		switchTo: { frame: async () => { throw new Error('no such frame: stale'); }, defaultContent: async () => ({ ok: true }), parentFrame: async () => ({ ok: true }) }
	};
	const service = createSafariAdvancedInspectionService({
		webDriverManager: manager,
		sessionManager: createFakeSessionManager(),
		runStore: createFakeRunStore(),
		artifactStore: createFakeArtifactStore(),
		facadeFactory: () => Promise.resolve(facade)
	});
	const result = await service.run({
		targetUrl: 'https://app.example.test/page',
		identity: { projectId: 'p1', runId: 'run-4' },
		monitoring: { observeCount: 1 }
	});
	assert.equal(result.ok, true, 'inspection completes despite switching failure');
	assert.equal(result.data.phase4.frames.results.length, 0, 'no frame results when switching unavailable');
	assert.ok(result.data.phase4.restrictions.length >= 1, 'restrictions still recorded');
});

test('run: shadow hosts + closed boundaries carried in the phase4 report', async () => {
	const facade = createFakeFacade();
	const service = createSafariAdvancedInspectionService({
		webDriverManager: createFakeWebDriverManager(),
		sessionManager: createFakeSessionManager(),
		runStore: createFakeRunStore(),
		artifactStore: createFakeArtifactStore(),
		facadeFactory: () => Promise.resolve(facade)
	});
	const result = await service.run({
		targetUrl: 'https://app.example.test/page',
		identity: { projectId: 'p1', runId: 'run-5' },
		monitoring: { observeCount: 1 }
	});
	const shadow = result.data.phase4.shadowDom;
	assert.equal(shadow.hosts.length, 1, 'my-widget host detected from context chain');
	assert.ok(shadow.summary, 'shadow summary present');
	assert.ok(result.data.phase4.shadowDom.closedBoundaries, 'closed boundary ledger present');
});

test('run: navigation + changes carried in the phase4 report with limitations disclosed', async () => {
	const facade = createFakeFacade();
	const service = createSafariAdvancedInspectionService({
		webDriverManager: createFakeWebDriverManager(),
		sessionManager: createFakeSessionManager(),
		runStore: createFakeRunStore(),
		artifactStore: createFakeArtifactStore(),
		facadeFactory: () => Promise.resolve(facade)
	});
	const result = await service.run({
		targetUrl: 'https://app.example.test/page',
		identity: { projectId: 'p1', runId: 'run-6' },
		monitoring: { observeCount: 2 }
	});
	assert.equal(result.data.phase4.navigation.initialUrl, 'https://app.example.test/page');
	assert.ok(result.data.phase4.navigation.limitations.length >= 1, 'WebDriver blind spots disclosed');
	assert.ok(result.data.phase4.changes, 'change summary present');
});

test('run: persistence payload carries phase:4 + Safari identity tag (store filter contract)', async () => {
	const runStore = createFakeRunStore();
	const service = createSafariAdvancedInspectionService({
		webDriverManager: createFakeWebDriverManager(),
		sessionManager: createFakeSessionManager(),
		runStore,
		artifactStore: createFakeArtifactStore(),
		facadeFactory: () => Promise.resolve(createFakeFacade())
	});
	await service.run({
		targetUrl: 'https://app.example.test/page',
		identity: { projectId: 'p1', runId: 'run-7' },
		monitoring: { observeCount: 1 }
	});
	assert.equal(runStore.commits.length, 1);
	const envelope = runStore.commits[0];
	const payload = envelope.inspection;
	assert.equal(payload.phase, 4);
	assert.equal(payload.identity.browser, 'Safari');
	assert.equal(payload.identity.launchedEngine, 'safari');
	assert.ok(payload.phase4, 'phase4 report section persisted');
	assert.ok(payload.phase4.hierarchy, 'hierarchy persisted');
});

test('run: constructor validates required dependencies (TypeErrors)', () => {
	assert.throws(() => createSafariAdvancedInspectionService({}), /webDriverManager/);
	assert.throws(() => createSafariAdvancedInspectionService({ webDriverManager: {} }), /sessionManager/);
	assert.throws(() => createSafariAdvancedInspectionService({ webDriverManager: {}, sessionManager: {} }), /runStore/);
	assert.throws(() => createSafariAdvancedInspectionService({ webDriverManager: {}, sessionManager: {}, runStore: {} }), /artifactStore/);
});
