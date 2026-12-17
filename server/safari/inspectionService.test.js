'use strict';
/**
 * Safari DOM Phase 03 · inspection service tests (ticket #23534).
 *
 * HONESTY CONTRACT: every test in this file runs against LABELED FAKES
 * (fake manager / sessionManager / runStore / artifactStore / facade
 * factory — no real browser, no real WebDriver). Results prove the
 * orchestration pipeline (connect → session → facade → inspection →
 * persistence → evidence → teardown), NOT native Safari behavior.
 * Live Safari validation is deferred until a real macOS WebDriver
 * endpoint exists (deviation authorized 2026-12-08).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createSafariDomInspectionService } from './inspectionService.js';

function quietLogger() { return { info() {}, event() { return {}; } }; }

/** Labeled fake extraction payload — the inspection runner consumes it. */
function fakePayload({ records = fakeRecords(), restrictions = [] } = {}) {
	return { records, restrictions, documentUrl: 'https://example.com/target', extractedAt: '2026-12-08T00:00:00.000Z' };
}

function fakeRecords() {
	return [
		{ elementId: 'safari-el-0', parentElementId: null, childElementIds: ['safari-el-1'], tagName: 'div', role: '', elementType: '', attributes: { id: 'root' }, text: 'root', contextId: 'document' },
		{ elementId: 'safari-el-1', parentElementId: 'safari-el-0', childElementIds: [], tagName: 'button', role: 'button', elementType: 'submit', attributes: { id: 'submit-btn', name: 'submit' }, text: 'Save', contextId: 'document' }
	];
}

/** Labeled fake W3C driver (executeScript dispatches by script shape). */
function fakeDriver({ payload } = {}) {
	return {
		__label: 'FAKE-W3C-DRIVER (not a real Safari browser)',
		executeScript(script) {
			if (/safari-el-/.test(script) || /documentUrl/.test(script)) return { ok: true, status: 'initialized', value: payload };
			if (/closedShadowHosts/.test(script)) return { ok: true, status: 'initialized', value: { closedShadowHosts: [] } };
			if (/querySelectorAll/.test(script)) return { ok: true, status: 'initialized', value: { css: [1, 1], xpath: [] } };
			return { ok: true, status: 'initialized', value: {} };
		},
		takeScreenshot() { return { ok: true, status: 'initialized', value: 'ZmFrZS1wbmc=' }; },
		get() { return { ok: true, status: 'initialized', value: 'https://example.com/target' }; },
		getCurrentUrl() { return { ok: true, status: 'initialized', value: 'https://example.com/target' }; }
	};
}

/** Labeled fake manager: connect/execute/quit with a live fake driver. */
function fakeManager({ connectStatus = 'initialized', payload } = {}) {
	const driver = fakeDriver({ payload });
	const calls = { connect: 0, quit: 0, execute: 0 };
	const manager = {
		__label: 'FAKE-WEBDRIVER-MANAGER (no real endpoint)',
		calls,
		isAlive() { return manager.__alive; },
		async connect() {
			calls.connect++;
			if (connectStatus !== 'initialized') {
				return { ok: false, status: connectStatus, reason: 'remote macOS WebDriver endpoint unreachable (fake)' };
			}
			manager.__alive = true;
			return { ok: true, status: 'initialized' };
		},
		async execute(label, operation) {
			calls.execute++;
			return operation(driver);
		},
		async quit() { calls.quit++; manager.__alive = false; return { ok: true, status: 'initialized' }; },
		__alive: false
	};
	return manager;
}

/** Labeled fake sessionManager: records sessions; tracks terminate/sweep. */
function fakeSessionManager() {
	const sessions = new Map();
	const calls = { create: 0, terminate: 0, sweep: 0 };
	let seq = 0;
	return {
		__label: 'FAKE-SESSION-MANAGER',
		calls,
		async create({ runId, projectId } = {}) {
			calls.create++;
			const id = 'safari-session-' + (++seq);
			const record = { id, runId: runId ?? '', projectId: projectId ?? '', status: 'initialized', runtimeFacts: { brandedBinary: { brand: 'Safari' }, launchedEngineId: 'safari' } };
			sessions.set(id, record);
			return { ok: true, status: 'initialized', data: { record } };
		},
		async terminate(sessionId) {
			calls.terminate++;
			sessions.delete(sessionId);
			return { ok: true, status: 'initialized', data: { terminated: sessionId } };
		},
		async sweepOrphaned() { calls.sweep++; return { ok: true, status: 'initialized' }; },
		liveSession() { return sessions.size ? [...sessions.values()][0] : null; }
	};
}

/** Labeled fake runStore: records commit() calls. */
function fakeRunStore() {
	const commits = [];
	return {
		__label: 'FAKE-RUN-STORE',
		commits,
		async commit(session, label, payload) {
			commits.push({ sessionId: session?.id, label, payload });
			return true;
		}
	};
}

/** Labeled fake artifactStore: records save() calls. */
function fakeArtifactStore() {
	const saved = [];
	return {
		__label: 'FAKE-ARTIFACT-STORE',
		saved,
		save(session, meta) {
			const artifactId = 'ART-FAKE-' + (saved.length + 1);
			const record = { artifactId, ...meta, sessionId: session?.id, browser: session?.runtimeFacts?.brandedBinary?.brand ?? null, launchedEngine: session?.runtimeFacts?.launchedEngineId ?? null };
			saved.push(record);
			return record;
		}
	};
}

const IDENTITY = { projectId: 'proj-1', runId: 'run-safari-1', pageUrl: 'https://example.com/target' };

test('service requires its dependencies (honest failure, not silent success)', () => {
	assert.throws(() => createSafariDomInspectionService({}), /webDriverManager/);
	assert.throws(() => createSafariDomInspectionService({ webDriverManager: {} }), /sessionManager/);
	assert.throws(() => createSafariDomInspectionService({ webDriverManager: {}, sessionManager: {} }), /runStore/);
	assert.throws(() => createSafariDomInspectionService({ webDriverManager: {}, sessionManager: {}, runStore: {} }), /artifactStore/);
});

test('successful inspection (fakes) persists payload and saves Safari-identity evidence', async () => {
	const manager = fakeManager({ payload: fakePayload() });
	const sessions = fakeSessionManager();
	const store = fakeRunStore();
	const artifacts = fakeArtifactStore();
	const service = createSafariDomInspectionService({ webDriverManager: manager, sessionManager: sessions, runStore: store, artifactStore: artifacts, logger: quietLogger() });
	const result = await service.run({ targetUrl: 'https://example.com/target', identity: IDENTITY });
	assert.equal(result.ok, true);
	// records populated (runner envelope) AND downstream elements contract
	// in the persisted payload
	assert.ok(Array.isArray(result.data.records));
	assert.ok(result.data.records.length >= 2);
	assert.ok(result.data.summary);
	// Phase 10 Stage 4 (#23970): the Layer-2 runtime monitor cycle ran and
	// reports its honest state (fake driver yields no collector events —
	// drained:false with reason, never fabricated records).
	assert.ok(result.data.runtimeMonitor);
	assert.equal(result.data.runtimeMonitor.provider, 'in-page-webdriver');
	assert.equal(result.data.runtimeMonitor.attached, true);
	// persistence: runStore 'dom-inspection' commit with payload.elements
	assert.equal(store.commits.length, 1);
	assert.equal(store.commits[0].label, 'dom-inspection');
	assert.ok(store.commits[0].payload.inspection.elements.length >= 2);
	// evidence: artifact with Safari identity sidecar
	assert.equal(artifacts.saved.length, 1);
	assert.equal(artifacts.saved[0].browser, 'Safari');
	assert.equal(artifacts.saved[0].launchedEngine, 'safari');
	assert.equal(artifacts.saved[0].type, 'dom-inspection');
	// teardown happened
	assert.equal(manager.calls.quit, 1);
	assert.equal(sessions.calls.terminate, 1);
});

test('dead endpoint fails honestly with cleanup (no hang)', async () => {
	const manager = fakeManager({ connectStatus: 'environment_not_available' });
	const sessions = fakeSessionManager();
	const service = createSafariDomInspectionService({ webDriverManager: manager, sessionManager: sessions, runStore: fakeRunStore(), artifactStore: fakeArtifactStore(), logger: quietLogger() });
	const result = await service.run({ targetUrl: 'https://example.com/target', identity: IDENTITY });
	assert.equal(result.ok, false);
	assert.equal(result.status, 'environment_not_available');
	assert.match(result.reason, /unreachable|endpoint/i);
	// no session created, no store commit
	assert.equal(sessions.calls.create, 0);
	// teardown still bounded (quit is idempotent even when never connected)
	assert.equal(manager.calls.quit, 1);
});

test('connection_failed propagates honestly', async () => {
	const manager = fakeManager({ connectStatus: 'connection_failed' });
	const service = createSafariDomInspectionService({ webDriverManager: manager, sessionManager: fakeSessionManager(), runStore: fakeRunStore(), artifactStore: fakeArtifactStore(), logger: quietLogger() });
	const result = await service.run({ targetUrl: 'https://example.com/target', identity: IDENTITY });
	assert.equal(result.ok, false);
	assert.equal(result.status, 'connection_failed');
});

test('empty DOM produces an honest empty payload, not an error', async () => {
	const manager = fakeManager({ payload: fakePayload({ records: [] }) });
	const store = fakeRunStore();
	const service = createSafariDomInspectionService({ webDriverManager: manager, sessionManager: fakeSessionManager(), runStore: store, artifactStore: fakeArtifactStore(), logger: quietLogger() });
	const result = await service.run({ targetUrl: 'https://example.com/target', identity: IDENTITY });
	assert.equal(result.ok, true);
	assert.equal(result.data.records.length, 0);
	assert.equal(result.data.summary.elementCount, 0);
	assert.equal(store.commits.length, 1, 'empty inspection still persists honestly');
});

test('missing targetUrl / runId fail honestly before any browser call', async () => {
	const manager = fakeManager({ payload: fakePayload() });
	const service = createSafariDomInspectionService({ webDriverManager: manager, sessionManager: fakeSessionManager(), runStore: fakeRunStore(), artifactStore: fakeArtifactStore(), logger: quietLogger() });
	const noUrl = await service.run({ identity: IDENTITY });
	assert.equal(noUrl.status, 'initialization_failed');
	assert.match(noUrl.reason, /targetUrl/);
	const noRun = await service.run({ targetUrl: 'https://example.com/target', identity: { projectId: 'p' } });
	assert.equal(noRun.status, 'initialization_failed');
	assert.match(noRun.reason, /runId/);
	assert.equal(manager.calls.connect, 0, 'no browser interaction before validation');
});

test('persistence failure is recorded honestly but does not discard the inspection', async () => {
	const manager = fakeManager({ payload: fakePayload() });
	const store = fakeRunStore();
	store.commit = () => { throw new Error('simulated store outage'); };
	const artifacts = fakeArtifactStore();
	const service = createSafariDomInspectionService({ webDriverManager: manager, sessionManager: fakeSessionManager(), runStore: store, artifactStore: artifacts, logger: quietLogger() });
	const result = await service.run({ targetUrl: 'https://example.com/target', identity: IDENTITY });
	assert.equal(result.ok, true);
	assert.equal(result.data.persistence.committed, false);
	assert.match(result.data.persistence.error, /store outage/);
	assert.equal(artifacts.saved.length, 1, 'evidence still saved (independent seam)');
});

test('mid-inspection failure propagates the honest status with cleanup', async () => {
	const manager = fakeManager({ payload: fakePayload() });
	// Break the extraction mid-run: executeScript returns a facade-level failure.
	manager.execute = async (label, operation) => operation({
		__label: 'FAKE-W3C-DRIVER (failing mid-run)',
		executeScript() { return { ok: false, status: 'connection_failed', reason: 'WebDriver session lost mid-inspection (fake)' }; },
		takeScreenshot() { return { ok: true, status: 'initialized', value: '' }; },
		get() { return { ok: true, status: 'initialized', value: 'https://example.com/target' }; },
		getCurrentUrl() { return { ok: true, status: 'initialized', value: 'https://example.com/target' }; }
	});
	const sessions = fakeSessionManager();
	const service = createSafariDomInspectionService({ webDriverManager: manager, sessionManager: sessions, runStore: fakeRunStore(), artifactStore: fakeArtifactStore(), logger: quietLogger() });
	const result = await service.run({ targetUrl: 'https://example.com/target', identity: IDENTITY });
	assert.equal(result.ok, false);
	assert.equal(result.status, 'connection_failed');
	// cleanup still ran
	assert.equal(manager.calls.quit, 1);
	assert.equal(sessions.calls.terminate, 1);
});
