/**
 * PHASE 02 (#24435) — health monitoring, bounded retry, diagnostics tests
 * (EDGE-HTH-*, EDGE-RTR-*, EDGE-DIA-*). Unit-level with fakes.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createEdgeSessionHealthMonitor, mapSharedHealthToEdge, EDGE_HEALTH_STATUSES } from './sessionHealth.js';
import { createEdgeRetry, isPermanentEdgeFailure } from './retry.js';
import { createEdgeDiagnostics, EDGE_DIAGNOSTIC_CATEGORIES } from './diagnostics.js';
import { HEALTH_STATUS } from '../qa/browserHealth.js';

// ---------------------------------------------------------------- sessionHealth

function fakeBrowser({ connected = true, versionMs = 1 } = {}) {
	return {
		isConnected: () => connected,
		version: async () => { await new Promise(r => setTimeout(r, versionMs)); return '124.0.2478.67'; },
	};
}

test('EDGE-HTH-001 health vocabulary is exactly the five Prompt-02 statuses', () => {
	assert.deepEqual([...EDGE_HEALTH_STATUSES], ['HEALTHY', 'DEGRADED', 'UNHEALTHY', 'DISCONNECTED', 'UNKNOWN']);
});

test('EDGE-HTH-002 shared→Edge vocabulary mapping is honest per state', () => {
	assert.equal(mapSharedHealthToEdge(HEALTH_STATUS.CONNECTED, {}), 'HEALTHY');
	assert.equal(mapSharedHealthToEdge(HEALTH_STATUS.CONNECTED, { pageAvailable: false }), 'DEGRADED');
	assert.equal(mapSharedHealthToEdge(HEALTH_STATUS.CONNECTED, { cdpAvailable: false }), 'DEGRADED');
	assert.equal(mapSharedHealthToEdge(HEALTH_STATUS.UNRESPONSIVE), 'UNHEALTHY');
	assert.equal(mapSharedHealthToEdge(HEALTH_STATUS.DISCONNECTED), 'DISCONNECTED');
	assert.equal(mapSharedHealthToEdge(HEALTH_STATUS.FAILED), 'DISCONNECTED');
	assert.equal(mapSharedHealthToEdge(HEALTH_STATUS.CLOSED), 'DISCONNECTED');
	assert.equal(mapSharedHealthToEdge('nonsense'), 'UNKNOWN');
});

test('EDGE-HTH-003 check(): connected browser + live page → HEALTHY with probe evidence', async () => {
	const monitor = createEdgeSessionHealthMonitor({
		browser: fakeBrowser(),
		page: { evaluate: async () => true },
		env: {},
	});
	const verdict = await monitor.check();
	assert.equal(verdict.status, 'HEALTHY');
	assert.equal(verdict.probe.ok, true);
	assert.equal(verdict.pageAvailable, true);
	assert.ok(verdict.checkedAt);
});

test('EDGE-HTH-004 check(): dead browser object → DISCONNECTED (unexpected termination detection)', async () => {
	const monitor = createEdgeSessionHealthMonitor({
		browser: fakeBrowser({ connected: false }),
		page: { evaluate: async () => true },
		env: {},
	});
	const verdict = await monitor.check();
	assert.equal(verdict.status, 'DISCONNECTED');
	assert.match(verdict.reason, /no longer connected/);
});

test('EDGE-HTH-005 check(): live browser but dead page → DEGRADED', async () => {
	const monitor = createEdgeSessionHealthMonitor({
		browser: fakeBrowser(),
		page: { evaluate: async () => { throw new Error('page closed'); } },
		env: {},
	});
	const verdict = await monitor.check();
	assert.equal(verdict.status, 'DEGRADED');
	assert.equal(verdict.pageAvailable, false);
});

test('EDGE-HTH-006 check(): probe failure on a connected browser → DEGRADED; with dead page → UNHEALTHY', async () => {
	// A browser whose version() rejects while isConnected() stays true models
	// an unresponsive-but-not-dead browser (probe failure, no disconnect).
	const hangBrowser = fakeBrowser();
	hangBrowser.version = async () => { throw new Error('browser unresponsive'); };
	const monitor = createEdgeSessionHealthMonitor({
		browser: hangBrowser,
		page: { evaluate: async () => true },
		env: {},
	});
	const verdict = await monitor.check();
	assert.equal(verdict.status, 'DEGRADED');
	assert.equal(verdict.probe.ok, false);

	const monitor2 = createEdgeSessionHealthMonitor({
		browser: hangBrowser,
		page: { evaluate: async () => { throw new Error('gone'); } },
		env: {},
	});
	const verdict2 = await monitor2.check();
	assert.equal(verdict2.status, 'UNHEALTHY');
});

test('EDGE-HTH-007 check(): CDP optional layer unavailable degrades, never kills', async () => {
	const monitor = createEdgeSessionHealthMonitor({
		browser: fakeBrowser(),
		page: { evaluate: async () => true },
		cdp: { status: () => ({ state: 'unsupported', connected: false }) },
		env: {},
	});
	const verdict = await monitor.check();
	assert.equal(verdict.status, 'DEGRADED');
	assert.equal(verdict.cdpAvailable, false);
});

test('EDGE-HTH-008 onHealth callback receives every verdict (session-manager wiring)', async () => {
	const seen = [];
	const monitor = createEdgeSessionHealthMonitor({
		browser: fakeBrowser(),
		page: { evaluate: async () => true },
		env: {},
		sessionId: 'edge-abc123',
		onHealth: (verdict) => seen.push(verdict),
	});
	await monitor.check();
	assert.equal(seen.length, 1);
	assert.equal(seen[0].sessionId, 'edge-abc123');
	assert.equal(seen[0].status, 'HEALTHY');
});

test('EDGE-HTH-009 markDisconnected/markClosing flow through the shared monitor', async () => {
	const monitor = createEdgeSessionHealthMonitor({ browser: fakeBrowser(), env: {} });
	monitor.markConnected('attached');
	monitor.markDisconnected('browser process gone');
	assert.equal(monitor.sharedSnapshot().status, HEALTH_STATUS.DISCONNECTED);
	monitor.markClosing('controlled shutdown');
	assert.equal(monitor.sharedSnapshot().status, HEALTH_STATUS.CLOSED);
});

// ---------------------------------------------------------------- retry

test('EDGE-RTR-001 successful first attempt: one attempt, no retries, attempt log recorded', async () => {
	const retry = createEdgeRetry({ retryMax: 2, backoffMs: 1 });
	let calls = 0;
	const outcome = await retry.run(async () => { calls++; return { ok: true, status: 'ready' }; }, { operationName: 'launch' });
	assert.equal(calls, 1);
	assert.equal(outcome.attempts, 1);
	assert.equal(outcome.attemptLog.length, 1);
	assert.equal(outcome.retriedStatuses.length, 0);
	assert.equal(outcome.result.ok, true);
});

test('EDGE-RTR-002 transient failure retried up to retryMax with linear backoff, then final failure returned', async () => {
	const sleeps = [];
	const retry = createEdgeRetry({ retryMax: 2, backoffMs: 10, sleep: async (ms) => { sleeps.push(ms); } });
	let calls = 0;
	const outcome = await retry.run(async () => {
		calls++;
		return calls <= 3 ? { ok: false, status: 'launch_failed', reason: 'transient' } : { ok: true };
	});
	assert.equal(calls, 3); // initial + 2 retries
	assert.equal(outcome.attempts, 3);
	assert.deepEqual(sleeps, [10, 20]); // linear backoff: 1×10, 2×10
	assert.equal(outcome.result.ok, false);
	assert.deepEqual(outcome.retriedStatuses, ['launch_failed', 'launch_failed']);
	// error details preserved on the final result
	assert.equal(outcome.result.reason, 'transient');
});

test('EDGE-RTR-003 retryMax 0: single attempt, transient failure NOT retried', async () => {
	const retry = createEdgeRetry({ retryMax: 0, backoffMs: 1 });
	let calls = 0;
	const outcome = await retry.run(async () => { calls++; return { ok: false, status: 'launch_failed' }; });
	assert.equal(calls, 1);
	assert.equal(outcome.attempts, 1);
});

test('EDGE-RTR-004 permanent errors are never retried', async () => {
	const retry = createEdgeRetry({ retryMax: 5, backoffMs: 1 });
	let calls = 0;
	const outcome = await retry.run(async () => {
		calls++;
		return { ok: false, status: 'edge_not_available', reason: 'no binary' };
	});
	assert.equal(calls, 1);
	assert.equal(outcome.result.permanent, true);
	assert.equal(outcome.attemptLog.length, 1);
});

test('EDGE-RTR-005 permanent classification covers the root-cause statuses', () => {
	for (const status of ['edge_not_available', 'not_installed', 'not_configured', 'channel_unavailable', 'unsupported_version', 'permission_denied', 'session_limit_reached']) {
		assert.equal(isPermanentEdgeFailure({ ok: false, status }), true, status);
	}
	assert.equal(isPermanentEdgeFailure({ ok: false, status: 'launch_failed' }), false);
	assert.equal(isPermanentEdgeFailure({ ok: false, status: 'connection_timeout' }), false);
	assert.equal(isPermanentEdgeFailure({ ok: true, status: 'edge_not_available' }), false);
	assert.equal(isPermanentEdgeFailure({ ok: false, retryable: false }), true);
	assert.equal(isPermanentEdgeFailure(null), false);
});

test('EDGE-RTR-006 a thrown operation becomes a structured result and is retried like any transient failure', async () => {
	const retry = createEdgeRetry({ retryMax: 1, backoffMs: 0 });
	let calls = 0;
	const outcome = await retry.run(async () => {
		calls++;
		if (calls === 1) throw new Error('Target page, context or browser has been closed');
		return { ok: true, status: 'recovered' };
	});
	assert.equal(calls, 2);
	assert.equal(outcome.result.ok, true);
	assert.equal(outcome.attemptLog[0].status, 'operation_threw');
	assert.match(outcome.attemptLog[0].reason, /Target page/);
});

test('EDGE-RTR-007 retry NEVER re-launches a browser itself — attempts are pure operation calls', async () => {
	// Structural guarantee: the retry wrapper has no launcher/browser dependency
	// at all; verify by construction (no launch methods exposed).
	const retry = createEdgeRetry({});
	assert.equal(typeof retry.launch, 'undefined');
	assert.equal(typeof retry.resolveAndLaunch, 'undefined');
});

// ---------------------------------------------------------------- diagnostics

test('EDGE-DIA-001 diagnostic categories vocabulary is exact', () => {
	assert.deepEqual([...EDGE_DIAGNOSTIC_CATEGORIES], [
		'BROWSER_DISCOVERY', 'BROWSER_LAUNCH', 'BROWSER_CONNECTION', 'SESSION_INITIALIZATION',
		'PAGE_CREATION', 'CDP_INITIALIZATION', 'HEALTH_CHECK', 'SESSION_CLEANUP',
	]);
});

test('EDGE-DIA-002 events carry the category + sanitized fields; forbidden fields are masked', () => {
	const lines = [];
	const logger = {
		info: (event, fields) => lines.push({ level: 'info', event, fields }),
		error: (event, fields) => lines.push({ level: 'error', event, fields }),
	};
	const diagnostics = createEdgeDiagnostics({ logger, sessionId: 'edge-test123' });
	diagnostics.event('BROWSER_LAUNCH', 'Edge_Launch Attempt', { strategy: 'executable-path', attempt: 1, cookies: 'secret-cookie', storageState: { cookies: [] } });
	assert.equal(lines.length, 1);
	assert.equal(lines[0].event, 'edge.launch.attempt'); // normalized event name
	assert.equal(lines[0].fields.category, 'BROWSER_LAUNCH');
	assert.equal(lines[0].fields.sessionId, 'edge-test123');
	assert.equal(lines[0].fields.strategy, 'executable-path');
	assert.equal(lines[0].fields.cookies, '[redacted-by-category]');
	assert.equal(lines[0].fields.storageState, '[redacted-by-category]');
});

test('EDGE-DIA-003 unknown category falls back to BROWSER_CONNECTION and warns, never drops', () => {
	const lines = [];
	const diagnostics = createEdgeDiagnostics({ logger: { info: (e, f) => lines.push({ e, f }), error: () => {} } });
	diagnostics.event('SOME_CATEGORY', 'edge-event', { attempt: 1 });
	assert.equal(lines.length, 2);
	assert.equal(lines[0].e, 'edge.diagnostics.unknown-category');
	assert.equal(lines[1].f.category, 'BROWSER_CONNECTION');
});

test('EDGE-DIA-004 error() records severity error with the category', () => {
	const lines = [];
	const diagnostics = createEdgeDiagnostics({ logger: { info: () => {}, error: (e, f) => lines.push({ e, f }) } });
	diagnostics.error('SESSION_CLEANUP', 'cleanup failed', { reason: 'context detach' });
	assert.equal(lines.length, 1);
	assert.equal(lines[0].e, 'cleanup.failed');
	assert.equal(lines[0].f.category, 'SESSION_CLEANUP');
});

test('EDGE-DIA-005 diagnostics never throws even with a broken logger', () => {
	const diagnostics = createEdgeDiagnostics({ logger: { info: () => { throw new Error('log sink down'); }, error: () => { throw new Error('log sink down'); } } });
	assert.doesNotThrow(() => diagnostics.event('HEALTH_CHECK', 'check', { attempt: 1 }));
	assert.doesNotThrow(() => diagnostics.error('HEALTH_CHECK', 'check', {}));
});
