/**
 * PHASE 02 (#24434) — Edge session manager tests (EDGE-SES-*). Unit-level
 * with a fake adapter (no browser needed): isolation-by-default, viewport
 * validation, statuses, abort wiring, orphan sweep, bindOwner, storage-state
 * authorization, bounded concurrency.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createEdgeSessionManager, EDGE_SESSION_STATUSES } from './sessionManager.js';

/** Fake adapter with a controllable live browser + contexts. */
function fakeAdapter({ status = 'ready_for_next_phase', maxConcurrent = 2, version = '124.0.2478.67', strategy = 'executable-path', headless = true, executablePath = '/edge' } = {}) {
	const contexts = [];
	// STABLE browser object (tests patch newContext after creation).
	const browser = {
		newContext: async (options = {}) => {
			const closed = { when: 0 };
			const context = {
				options,
				closed,
				pages: [],
				newPage: async () => {
					const page = {
						defaults: {},
						setDefaultNavigationTimeout: (ms) => { page.defaults.navigationTimeoutMs = ms; },
						setDefaultTimeout: (ms) => { page.defaults.actionTimeoutMs = ms; },
						closeCount: 0,
						close: async () => { page.closeCount++; },
					};
					context.pages.push(page);
					return page;
				},
				close: async () => {
					if (closed.when > 0) throw new Error('already closed');
					closed.when = Date.now();
				},
			};
			contexts.push(context);
			return context;
		},
	};
	return {
		adapter: {
			connectionInfo: () => ({ status, maxConcurrent, version, strategy, headless, executablePath }),
			_browser: () => browser,
			_sessionDefaults: () => ({ navigationTimeoutMs: 30000, actionTimeoutMs: 15000 }),
		},
		contexts,
	};
}

function abortedController() {
	const controller = { aborted: false, listeners: new Map() };
	controller.signal = {
		get aborted() { return controller.aborted; },
		addEventListener: (name, fn) => { controller.listeners.set(name, fn); },
	};
	controller.abort = () => { controller.aborted = true; for (const fn of controller.listeners.values()) fn(); };
	return controller;
}

test('EDGE-SES-001 statuses vocabulary is exact', () => {
	assert.deepEqual([...EDGE_SESSION_STATUSES], ['INITIALIZING', 'CONNECTED', 'ACTIVE', 'UNHEALTHY', 'DISCONNECTED', 'CLOSING', 'CLOSED', 'FAILED']);
});

test('EDGE-SES-002 createSession without a live adapter connection → honest failure, no record', async () => {
	const { adapter } = fakeAdapter({ status: 'environment_not_available' });
	const manager = createEdgeSessionManager({ adapter });
	const result = await manager.createSession({});
	assert.equal(result.ok, false);
	assert.equal(result.status, 'initialization_failed');
	assert.match(result.reason, /initialize\(\) must succeed first/);
	assert.equal(manager.liveCount(), 0);
});

test('EDGE-SES-003 session record carries full metadata and unique edge- id', async () => {
	const { adapter } = fakeAdapter();
	const manager = createEdgeSessionManager({ adapter });
	const first = await manager.createSession({ sessionKey: 'phase02', executionId: 'exec-1', phaseId: 'edge-dom-02', runId: 'run-9' });
	assert.equal(first.ok, true);
	const record = first.data;
	assert.match(record.sessionId, /^edge-[a-f0-9-]{12}$/);
	assert.equal(record.engineId, 'edge');
	assert.equal(record.browserName, 'Microsoft Edge');
	assert.equal(record.browserVersion, '124.0.2478.67');
	assert.equal(record.edgeStrategy, 'executable-path');
	assert.equal(record.platform, process.platform);
	assert.equal(record.os, process.platform === 'linux' ? 'Linux' : process.platform);
	assert.equal(record.headless, true);
	assert.equal(record.processInfo.pid, null); // honest — never invented
	assert.equal(record.executionId, 'exec-1');
	assert.equal(record.phaseId, 'edge-dom-02');
	assert.equal(record.runId, 'run-9');
	assert.ok(record.created);
	assert.equal(record.viewport.width, 1280);
	assert.equal(record.status, 'CONNECTED');
	assert.ok(record.page);
	assert.ok(record.context);
});

test('EDGE-SES-004 sessions bounded by maxConcurrent; third → session_limit_reached', async () => {
	const { adapter } = fakeAdapter({ maxConcurrent: 2 });
	const manager = createEdgeSessionManager({ adapter });
	assert.equal((await manager.createSession({})).ok, true);
	assert.equal((await manager.createSession({})).ok, true);
	const third = await manager.createSession({});
	assert.equal(third.ok, false);
	assert.equal(third.status, 'session_limit_reached');
	assert.equal(manager.liveCount(), 2);
});

test('EDGE-SES-005 contexts are isolated by default — no storageState passed to newContext', async () => {
	const { adapter, contexts } = fakeAdapter();
	const manager = createEdgeSessionManager({ adapter });
	await manager.createSession({ sessionKey: 'isolated' });
	assert.equal(contexts.length, 1);
	assert.equal(contexts[0].options.storageState, undefined);
	// record marks isolation honestly
	const record = manager.list()[0];
	assert.equal(record.storageStateReuse, 'none (isolated context default)');
});

test('EDGE-SES-006 authorized storage-state reuse only when explicitly passed', async () => {
	const { adapter, contexts } = fakeAdapter();
	const manager = createEdgeSessionManager({ adapter });
	await manager.createSession({ authorizedStorageState: { cookies: [], origins: [] } });
	assert.deepEqual(contexts[0].options.storageState, { cookies: [], origins: [] });
	assert.equal(manager.list()[0].storageStateReuse, 'authorized');
});

test('EDGE-SES-007 viewport/deviceScaleFactor/locale/timezone validation: bad values fall back with named warnings', async () => {
	const { adapter } = fakeAdapter();
	const manager = createEdgeSessionManager({ adapter });
	const result = await manager.createSession({
		viewport: { width: 10, height: 9999999 },
		deviceScaleFactor: 7,
		locale: 'not a locale!!',
		timezone: 'Bad TimeZone 55',
	});
	assert.equal(result.ok, true);
	const record = result.data;
	assert.equal(record.viewport.width, 1280); // default fallback
	assert.equal(record.viewport.height, 720);
	assert.equal(record.deviceScaleFactor, undefined);
	assert.equal(record.locale, undefined);
	assert.equal(record.timezone, undefined);
	assert.equal(record.invalidOptions.length, 5);
});

test('EDGE-SES-008 good viewport/dsf/locale/timezone are applied to the context', async () => {
	const { adapter, contexts } = fakeAdapter();
	const manager = createEdgeSessionManager({ adapter });
	await manager.createSession({
		viewport: { width: 1920, height: 1080 },
		deviceScaleFactor: 2,
		locale: 'en-US',
		timezone: 'America/New_York',
	});
	const options = contexts[0].options;
	assert.deepEqual(options.viewport, { width: 1920, height: 1080 });
	assert.equal(options.deviceScaleFactor, 2);
	assert.equal(options.locale, 'en-US');
	assert.equal(options.timezoneId, 'America/New_York');
});

test('EDGE-SES-009 session timeouts applied from validated config defaults', async () => {
	const { adapter } = fakeAdapter();
	const manager = createEdgeSessionManager({ adapter });
	const result = await manager.createSession({});
	assert.equal(result.data.page.defaults.navigationTimeoutMs, 30000);
	assert.equal(result.data.page.defaults.actionTimeoutMs, 15000);
});

test('EDGE-SES-010 activate: CONNECTED → ACTIVE; unknown/terminal honest', async () => {
	const { adapter } = fakeAdapter();
	const manager = createEdgeSessionManager({ adapter });
	const { data } = await manager.createSession({});
	assert.equal(manager.activate(data.sessionId).data.status, 'ACTIVE');
	assert.equal(manager.activate('edge-nope').status, 'not_found');
	await manager.close(data.sessionId);
	assert.equal(manager.activate(data.sessionId).status, 'session_closed');
});

test('EDGE-SES-011 close: page+context closed, status CLOSED; second close is idempotent', async () => {
	const { adapter } = fakeAdapter();
	const manager = createEdgeSessionManager({ adapter });
	const { data } = await manager.createSession({});
	const closed = await manager.close(data.sessionId, 'test');
	assert.equal(closed.data.status, 'CLOSED');
	assert.equal(data.page.closeCount, 1);
	assert.ok(data.context.closed.when > 0);
	assert.equal(manager.liveCount(), 0);
	const again = await manager.close(data.sessionId);
	assert.equal(again.data.alreadyClosed, true);
});

test('EDGE-SES-012 cleanup failure → status FAILED with recorded cleanupError', async () => {
	const { adapter } = fakeAdapter();
	// Make context.close() throw (page close still succeeds).
	const browser = adapter._browser();
	browser.newContext = async (options) => {
		const base = await fakeAdapter().adapter._browser().newContext(options);
		base.close = async () => { throw new Error('cdp session detach failed'); };
		return base;
	};
	const manager = createEdgeSessionManager({ adapter });
	const { data } = await manager.createSession({});
	const result = await manager.close(data.sessionId);
	assert.equal(result.data.status, 'FAILED');
	assert.match(result.data.cleanupError, /context: cdp session detach failed/);
});

test('EDGE-SES-013 abort signal closes the session (dispose contract)', async () => {
	const { adapter } = fakeAdapter();
	const manager = createEdgeSessionManager({ adapter });
	const controller = abortedController();
	const { data } = await manager.createSession({ controller });
	controller.abort();
	await new Promise(resolve => setTimeout(resolve, 10)); // async close settles
	assert.equal(manager.lookup(data.sessionId).status, 'CLOSED');
});

test('EDGE-SES-014 sweepOrphaned closes aborted-controller sessions; keeps live-controller ones', async () => {
	const { adapter } = fakeAdapter({ maxConcurrent: 4 });
	const manager = createEdgeSessionManager({ adapter });
	const dead = abortedController();
	const alive = abortedController();
	const s1 = (await manager.createSession({ controller: dead })).data;
	const s2 = (await manager.createSession({ controller: alive })).data;
	dead.abort();
	const swept = await manager.sweepOrphaned('failure sweep');
	assert.equal(swept.data.swept, 1);
	assert.equal(manager.lookup(s1.sessionId).status, 'CLOSED');
	assert.equal(manager.lookup(s2.sessionId).status, 'CONNECTED');
});

test('EDGE-SES-015 recordHealth maps UNHEALTHY/DISCONNECTED onto session status', async () => {
	const { adapter } = fakeAdapter();
	const manager = createEdgeSessionManager({ adapter });
	const { data } = await manager.createSession({});
	manager.recordHealth(data.sessionId, 'UNHEALTHY');
	let record = manager.lookup(data.sessionId);
	assert.equal(record.status, 'UNHEALTHY');
	assert.equal(record.healthStatus, 'UNHEALTHY');
	assert.ok(record.lastHealthCheck);
	manager.recordHealth(data.sessionId, 'HEALTHY');
	record = manager.lookup(data.sessionId);
	assert.equal(record.status, 'UNHEALTHY'); // HEALTHY does not auto-restore ACTIVE
	assert.equal(record.healthStatus, 'HEALTHY');
});

test('EDGE-SES-016 markDisconnected records the disconnect reason for forensics', async () => {
	const { adapter } = fakeAdapter();
	const manager = createEdgeSessionManager({ adapter });
	const { data } = await manager.createSession({});
	manager.markDisconnected(data.sessionId, 'browser process exited unexpectedly');
	const record = manager.lookup(data.sessionId);
	assert.equal(record.status, 'DISCONNECTED');
	assert.match(record.disconnectReason, /browser process exited/);
});

test('EDGE-SES-017 bindOwner: first-touch binds, different user refused', async () => {
	const { adapter } = fakeAdapter();
	const manager = createEdgeSessionManager({ adapter });
	const { data } = await manager.createSession({});
	assert.equal(manager.bindOwner(data.sessionId, 'user-1'), true);
	assert.equal(manager.bindOwner(data.sessionId, 'user-1'), true); // re-bind same owner
	assert.equal(manager.bindOwner(data.sessionId, 'user-2'), false);
	assert.equal(manager.lookup(data.sessionId).ownerUserId, 'user-1');
});

test('EDGE-SES-018 closeAll closes every live session', async () => {
	const { adapter } = fakeAdapter({ maxConcurrent: 4 });
	const manager = createEdgeSessionManager({ adapter });
	await manager.createSession({});
	await manager.createSession({});
	await manager.createSession({});
	const result = await manager.closeAll();
	assert.equal(result.data.closed, 3);
	assert.equal(manager.liveCount(), 0);
});

test('EDGE-SES-019 createSession failure → FAILED record + honest result, no zombie entry', async () => {
	const { adapter } = fakeAdapter();
	// Patch the stable browser object's newContext to throw.
	adapter._browser().newContext = async () => { throw new Error('Target page, context or browser has been closed'); };
	const manager = createEdgeSessionManager({ adapter });
	const result = await manager.createSession({});
	assert.equal(result.ok, false);
	assert.equal(result.status, 'session_initialization_failed');
	assert.match(result.reason, /Target page, context or browser has been closed/);
	assert.equal(result.data.failedStatus, 'FAILED');
	// Failed sessions do not count toward the live limit.
	assert.equal(manager.liveCount(), 0);
});

test('EDGE-SES-020 a CLOSED record is retained for forensics with endedAt', async () => {
	const { adapter } = fakeAdapter();
	const manager = createEdgeSessionManager({ adapter });
	const { data } = await manager.createSession({ executionId: 'exec-forensics' });
	await manager.close(data.sessionId, 'interruption');
	const record = manager.lookup(data.sessionId);
	assert.equal(record.status, 'CLOSED');
	assert.equal(record.executionId, 'exec-forensics');
	assert.ok(record.endedAt >= record.created, 'endedAt is not before created');
	assert.ok(Date.parse(record.endedAt) >= Date.parse(record.created) - 1, 'endedAt parses to >= created');
	// list() still shows the closed record (history is never lost).
	assert.equal(manager.list().length, 1);
});
