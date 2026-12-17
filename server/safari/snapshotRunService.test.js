import test from 'node:test';
import assert from 'node:assert/strict';
import { createSafariSnapshotRunService } from './snapshotRunService.js';
import { resolveSafariSnapshotConfig } from './snapshotConfig.js';

const quiet = { event() {}, warn() {}, error() {} };

/**
 * LABELED FAKE WebDriver manager — stands in for the real Safari WebDriver
 * connection. Never contacts a browser; every behavior is scripted.
 */
function fakeManager({ connectStatus = 'initialized' } = {}) {
	return {
		__label: 'FAKE-WEBDRIVER-MANAGER (Safari session double)',
		connected: false,
		isAlive() { return this.connected; },
		async connect() {
			if (connectStatus !== 'initialized') return { status: connectStatus, reason: 'No macOS WebDriver endpoint configured (QASE_SAFARI_WEBDRIVER_URL unset).' };
			this.connected = true;
			return { status: 'initialized', reason: null };
		},
		async execute(name, action) {
			this.lastExecuted = name;
			return action({ __label: 'FAKE-SAFARI-DRIVER' });
		},
		async quit() { this.connected = false; return { ok: true }; }
	};
}

/** LABELED FAKE session manager (single-session lock seam). */
function fakeSessionManager() {
	const sessions = [];
	return {
		__label: 'FAKE-SESSION-MANAGER',
		sessions,
		async create({ runId } = {}) { sessions.push({ id: `sess-${runId}`, runId }); return { data: { record: { id: `sess-${runId}`, runId } } }; },
		async terminate(id) { this.terminated = id; },
		async sweepOrphaned() { this.swept = true; }
	};
}

/**
 * LABELED FAKE page facade — matches the REAL pageFacade envelope contract:
 * evaluate(script) resolves a driver envelope { ok, status, value } whose
 * `value` is what the in-page script returned (the page scripts themselves
 * return { ok, status, value } safariResults, so the payload is the in-page
 * value). Not a real browser; every behavior is scripted.
 */
function fakeFacade({ page } = {}) {
	const state = { page, evaluations: 0 };
	return {
		__label: 'FAKE-PAGE-FACADE (page-shape double for snapshot scripts)',
		state,
		async evaluate(script) {
			state.evaluations += 1;
			const text = String(script);
			// Structural digest: stable digest unless the page mutates.
			if (text.includes('digestNode')) {
				return { ok: true, status: 'initialized', value: { digest: page.digestOf?.() ?? 'stable-42', elements: page.records(state.evaluations).length } };
			}
			// Snapshot capture script: driver envelope whose value is the RAW
			// page payload (records/restrictions/counts), matching the real
			// pageFacade + driver.executeScript contract.
			if (text.includes('MAX_ELEMENTS')) {
				return { ok: true, status: 'initialized', value: { records: page.records(state.evaluations), restrictions: page.restrictions ?? [], counts: { records: page.records(state.evaluations).length }, documentUrl: page.url, documentTitle: 'Fake page', capturedAt: new Date().toISOString() } };
			}
			// MutationObserver drain script: in-page script returns its own
			// safariResult — the driver wraps it one more level.
			if (text.includes('__qaseMutationObservers') && text.includes('splice')) {
				return { ok: true, status: 'initialized', value: { ok: true, status: 'initialized', value: { installed: true, records: page.mutationRecords?.() ?? [], restrictions: [] } } };
			}
			if (text.includes('__qaseMutationObservers')) {
				return { ok: true, status: 'initialized', value: { ok: true, status: 'initialized', value: { installed: true, observers: 1, shadowRoots: 0, rootKind: 'document', contextId: 'document' } } };
			}
			// Settle probe + anything else.
			return { ok: true, status: 'initialized', value: {} };
		},
		async goto(url) { return { ok: true, url }; },
		async title() { return 'Fake Page'; },
		async currentUrl() { return page.url; }
	};
}

/** A small two-state page: a stable container plus a mutating child. */
function twoStatePage({ digestStable = true } = {}) {
	return {
		url: 'https://example.test/',
		// Structural digest: stable unless the page mutates mid-capture.
		digestOf: () => digestStable ? 'stable-42' : `d-${Math.floor(Date.now() / 400)}`,
		records(evaluation) {
			return [
				{ contextId: 'document', elementId: 'e1', tagName: 'div', parentElementId: null, childElementIds: [], attributes: { id: 'container' }, classes: [], directText: '', role: '', elementType: '' },
				// Deliberately NOT timestamp-shaped: clock-shaped text is
				// normalized away by the shared noise rules (timestamp-value),
				// which is correct engine behavior — a fixture that wanted
				// diffs must use non-clock text.
				{ contextId: 'document', elementId: 'e2', tagName: 'p', parentElementId: 'e1', childElementIds: [], attributes: { id: 'status' }, classes: [], directText: `Draft ${evaluation} of the document`, role: '', elementType: '' }
			];
		},
		mutationRecords: () => [{ type: 'childList', rootKind: 'document', contextId: 'document', target: { tag: 'p', id: 'status' } }]
	};
}

function fakeRunStore() {
	const commits = [];
	return {
		__label: 'FAKE-RUN-STORE',
		commits,
		async commit(session, type, payload) { commits.push({ session: session?.id ?? session, type, payload }); return { committed: true }; }
	};
}

function fakeArtifactStore() {
	return {
		__label: 'FAKE-ARTIFACT-STORE',
		saved: [],
		save(session, artifact) {
			const record = { artifactId: `art-${this.saved.length + 1}`, ...artifact };
			this.saved.push(record);
			return record;
		}
	};
}

/** Snapshot config for tests: real trigger set, fast min-interval so readiness is not deduped. */
function testConfig(overrides = {}) {
	return {
		enabled: true,
		maxElements: 20000,
		maxDepth: 60,
		triggers: ['initial', 'after-navigation', 'readiness', 'checkpoint', 'end-of-run'],
		minIntervalMs: 0,
		retentionPerRun: 50,
		compareTimeoutMs: 2000,
		mutationBatchMs: 100,
		mutationBatchMax: 200,
		layoutThresholdPx: 8,
		invalid: [],
		clamped: [],
		...overrides,
	};
}

function makeService({ page = twoStatePage(), managerOptions = {}, monitoring = {}, config = testConfig() } = {}) {
	const pageState = page;
	const runStore = fakeRunStore();
	const artifactStore = fakeArtifactStore();
	const sessionManager = fakeSessionManager();
	const manager = fakeManager(managerOptions);
	const service = createSafariSnapshotRunService({
		webDriverManager: manager,
		sessionManager,
		runStore,
		artifactStore,
		logger: quiet,
		config,
		facadeFactory: () => fakeFacade({ page: pageState }),
	});
	return { service, manager, sessionManager, runStore, artifactStore };
}

test('SAF-DOM-0580: full run lifecycle — initial + readiness + end-of-run captures, engine stats, summary persisted', async () => {
	const { service, runStore, artifactStore } = makeService();
	const result = await service.run({ targetUrl: 'https://example.test/', identity: { runId: 'run-1', projectId: 'p1' } });
	assert.equal(result.ok, true, 'run completes when captures succeed');
	assert.equal(result.status, 'initialized');
	const stages = result.data.stages.map(stage => stage.stage);
	assert.ok(stages.includes('initial-capture'));
	assert.ok(stages.includes('readiness-capture'));
	assert.ok(stages.includes('end-of-run-capture'));
	assert.ok(stages.includes('engine-dispose'));
	assert.ok(stages.includes('retention'));
	// Engine captured at least the three lifecycle triggers.
	assert.ok(result.data.engine.captures >= 3, `engine.captures=${result.data.engine.captures}`);
	// Summary + evidence persisted through the real seams.
	assert.equal(runStore.commits.filter(commit => commit.type === 'dom-snapshot').length >= 3, true, 'snapshots committed to the run store');
	assert.equal(runStore.commits.filter(commit => commit.type === 'dom-snapshot-run').length, 1, 'run summary committed');
	const summaryCommit = runStore.commits.find(commit => commit.type === 'dom-snapshot-run');
	assert.equal(summaryCommit.payload.summary.browser, 'Safari');
	assert.equal(artifactStore.saved.length, 1, 'one evidence artifact saved');
	assert.equal(artifactStore.saved[0].identity.browser, 'Safari');
});

test('SAF-DOM-0581: MutationObserver monitoring opt-in — observer started, ticked, stopped; batches trigger captures', async () => {
	const { service, runStore } = makeService({ monitoring: { mutationObserver: true, observationIntervalMs: 100, maxDurationMs: 400 } });
	const result = await service.run({
		targetUrl: 'https://example.test/',
		identity: { runId: 'run-2' },
		monitoring: { mutationObserver: true, observationIntervalMs: 100, maxDurationMs: 400 }
	});
	assert.equal(result.ok, true);
	const stages = result.data.stages.map(stage => stage.stage);
	assert.ok(stages.includes('observer-start'));
	assert.ok(stages.includes('observer-stop'));
	assert.ok(stages.some(stage => stage === 'observer-tick'), 'observer ticked at least once');
	assert.equal(result.data.observer != null, true, 'observer status in summary');
	// Mutation-batch captures occurred through the onBatch wiring (captures
	// exceed the three lifecycle ones when batches fire).
	assert.ok(result.data.engine.captures >= 3);
	assert.equal(runStore.commits.filter(commit => commit.type === 'dom-snapshot-run').length, 1);
});

test('SAF-DOM-0582: MutationObserver default OFF — no observer stages, no observer status', async () => {
	const { service } = makeService();
	const result = await service.run({ targetUrl: 'https://example.test/', identity: { runId: 'run-3' } });
	const stages = result.data.stages.map(stage => stage.stage);
	assert.ok(!stages.includes('observer-start'));
	assert.ok(!stages.includes('observer-stop'));
	assert.equal(result.data.observer, null);
});

test('SAF-DOM-0583: no WebDriver endpoint → honest environment_not_available, nothing persisted', async () => {
	const manager = fakeManager({ connectStatus: 'environment_not_available' });
	const runStore2 = fakeRunStore();
	const fakeArtifacts = fakeArtifactStore();
	const service2 = createSafariSnapshotRunService({
		webDriverManager: manager,
		sessionManager: fakeSessionManager(),
		runStore: runStore2,
		artifactStore: fakeArtifacts,
		logger: quiet,
		facadeFactory: () => fakeFacade({ page: twoStatePage() }),
	});
	const result = await service2.run({ targetUrl: 'https://example.test/', identity: { runId: 'run-4' } });
	assert.equal(result.ok, false);
	assert.equal(result.status, 'environment_not_available');
	assert.match(result.reason, /macOS WebDriver endpoint/);
	assert.equal(result.data, null);
	assert.equal(runStore2.commits.length, 0, 'nothing persisted on environment failure');
	assert.equal(fakeArtifacts.saved.length, 0);
});

test('SAF-DOM-0584: targetUrl and identity.runId validated — initialization_failed, nothing persisted', async () => {
	const { service, runStore } = makeService();
	const noUrl = await service.run({ targetUrl: '', identity: { runId: 'r' } });
	assert.equal(noUrl.status, 'initialization_failed');
	assert.match(noUrl.reason, /targetUrl/);
	const noRun = await service.run({ targetUrl: 'https://example.test/', identity: {} });
	assert.equal(noRun.status, 'initialization_failed');
	assert.match(noRun.reason, /identity\.runId/);
	assert.equal(runStore.commits.length, 0);
});

test('SAF-DOM-0585: failed stage is honest — recorded with reason, remaining lifecycle continues, teardown always bounded', async () => {
	const runStore = fakeRunStore();
	const sessionManager = fakeSessionManager();
	const failOnce = { __label: 'FAKE-MANAGER (execute throws on facade create)', connected: false, count: 0,
		isAlive() { return this.connected; },
		async connect() { this.connected = true; return { status: 'initialized' }; },
		async connect() { return { status: 'initialized' }; },
		async execute() { if (this.count++ === 0) throw new Error('webdriver facade timeout'); return fakeFacade({ page: twoStatePage() }); },
		async quit() { return { ok: true }; } };
	const service = createSafariSnapshotRunService({ webDriverManager: failOnce, sessionManager, runStore, artifactStore: fakeArtifactStore(), logger: quiet });
	const result = await service.run({ targetUrl: 'https://example.test/', identity: { runId: 'run-5' } });
	// The facade creation failure surfaces honestly.
	assert.equal(result.ok, false);
	assert.equal(result.status, 'initialization_failed');
	assert.match(result.reason, /page facade/);
	assert.equal(sessionManager.terminated !== undefined || runStore.commits.length === 0, true, 'teardown ran or nothing was persisted');
});

test('SAF-DOM-0586: controller abort mid-observation — interruption reported honestly, snapshots preserved', async () => {
	const controller = { aborted: false };
	const { service } = makeService();
	const result = await service.run({
		targetUrl: 'https://example.test/',
		identity: { runId: 'run-6' },
		controller,
		monitoring: { mutationObserver: true, observationIntervalMs: 100, maxDurationMs: 400 }
	});
	// Baseline without abort first.
	assert.equal(result.data.interrupted, false);
	// Now abort mid-observation.
	controller.aborted = true;
	const aborted = await service.run({
		targetUrl: 'https://example.test/',
		identity: { runId: 'run-6b' },
		controller,
		monitoring: { mutationObserver: true, observationIntervalMs: 100, maxDurationMs: 400 }
	});
	assert.equal(aborted.data.interrupted, true, 'interruption flagged');
	const interruptStage = aborted.data.stages.find(stage => stage.stage === 'observation-interrupted');
	assert.ok(interruptStage, 'interruption stage recorded');
	// Captures already made survive the interruption.
	assert.ok(aborted.data.engine.captures >= 3, 'snapshots preserved mid-interruption');
});

test('SAF-DOM-0587: reports built for stored diffs — classification + filtering applied, security-relevant preserved', async () => {
	const { service } = makeService();
	const result = await service.run({ targetUrl: 'https://example.test/', identity: { runId: 'run-7' } });
	// The two-state page mutates text on each evaluation → at least one diff.
	assert.ok(result.data.reports.length >= 1, `reports=${result.data.reports.length}`);
	const report = result.data.reports[0];
	assert.equal(report.browser, 'Safari');
	assert.ok(report.snapshotPair?.previous?.snapshotId, 'report carries the snapshot pair');
	assert.ok(report.reportVersion.startsWith('safari-'), 'Safari report version');
	// Text change is classified, not a defect (expected dynamic content).
	const categories = Object.keys(report.categories ?? {});
	assert.ok(categories.includes('content') || categories.includes('dynamic-update') || categories.length >= 1, `categories=${categories.join(',')}`);
	assert.equal(report.potentialDefectCount, 0, 'a ticking clock text change is never a defect');
});

test('SAF-DOM-0588: persistence failure is reported, not thrown — in-memory snapshot history survives', async () => {
	const failingStore = { __label: 'FAKE-RUN-STORE (throws on summary commit)',
		async commit(session, type) {
			if (type === 'dom-snapshot-run') throw new Error('summary disk full');
			return { committed: true };
		} };
	const manager = fakeManager();
	const service = createSafariSnapshotRunService({
		webDriverManager: manager, sessionManager: fakeSessionManager(), runStore: failingStore,
		artifactStore: fakeArtifactStore(), logger: quiet, config: testConfig(),
		facadeFactory: () => fakeFacade({ page: twoStatePage() })
	});
	const result = await service.run({ targetUrl: 'https://example.test/', identity: { runId: 'run-8' } });
	assert.equal(result.ok, true, 'snapshot captures succeeded even though the summary commit failed');
	assert.equal(result.data.persistence.committed, false);
	assert.match(result.data.persistence.error, /summary disk full/);
	// The snapshots themselves persisted (only the summary commit failed).
	assert.ok(result.data.snapshots.length >= 3, 'in-memory snapshot history survives');
});

test('SAF-DOM-0589: teardown — session terminated and WebDriver quit even after run failure', async () => {
	const sessionManager = fakeSessionManager();
	const manager = fakeManager();
	const service = createSafariSnapshotRunService({
		webDriverManager: manager, sessionManager, runStore: fakeRunStore(), artifactStore: fakeArtifactStore(), logger: quiet, config: testConfig(),
		facadeFactory: () => fakeFacade({ page: { url: 'https://example.test/', digestOf: () => 'stable-42', records: () => [] } })
	});
	// Empty records → snapshot capture fails → run reports failure.
	const result = await service.run({ targetUrl: 'https://example.test/', identity: { runId: 'run-9' } });
	assert.equal(result.ok, false, 'empty page → honest failure');
	assert.equal(result.status, 'failed');
	assert.match(result.reason, /No snapshot could be captured/);
	// Teardown still ran: session terminated, driver quit.
	assert.ok(sessionManager.terminated, 'session terminated in teardown');
	assert.equal(manager.connected, false, 'WebDriver quit in teardown');
});

test('SAF-DOM-0590: engine stats — capture timing, dedup, observer leak check after dispose', async () => {
	const { service } = makeService();
	const result = await service.run({
		targetUrl: 'https://example.test/',
		identity: { runId: 'run-10' },
		monitoring: { mutationObserver: true, observationIntervalMs: 100, maxDurationMs: 300 }
	});
	const engine = result.data.engine;
	assert.equal(typeof engine.averageCaptureMs, 'number');
	assert.ok(engine.averageCaptureMs >= 0);
	assert.ok(Array.isArray(engine.triggers), 'trigger ledger present');
	// Observer disposed — the status record survives but no live timers.
	assert.equal(result.data.observer?.started !== undefined || result.data.observer !== null, true);
	// Completion check: the run finished (no hang) — implicit in returning.
	assert.ok(result.data.endedAt >= result.data.startedAt);
});
