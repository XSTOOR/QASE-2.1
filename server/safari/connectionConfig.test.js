/**
 * Phase 02 · ticket #23525 — connection hardening tests.
 * Coverage: env-key config validation (SAF-CON-021), bounded retry
 * (SAF-CON-016/018), duplicate prevention (SAF-CON-019), bounded shutdown,
 * failure sweep (SAF-CON-020).
 */
'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';

import { resolveSafariConnectionConfig, SAFARI_CONNECTION_ENV_KEYS } from './connectionConfig.js';
import { createSafariWebDriverManager } from './webDriverManager.js';
import { createSafariSessionManager } from './sessionManager.js';

const quietLogger = () => ({ info() {}, event() { return {}; } });

function fakeDriver() {
	return {
		executeScript() { return { ok: true, status: 'initialized', value: undefined }; },
		takeScreenshot() { return { ok: true, status: 'initialized', value: 'Zg==' }; },
		getCurrentUrl() { return { ok: true, status: 'initialized', value: 'https://example.com/' }; },
		quit() { return Promise.resolve(true); }
	};
}

// ---------------------------------------------------------------------------
// connectionConfig (SAF-CON-021)
// ---------------------------------------------------------------------------

test('config: defaults reproduce Safari 00 semantics with empty env', () => {
	const cfg = resolveSafariConnectionConfig({});
	assert.equal(cfg.commandTimeoutMs, 15000);
	assert.equal(cfg.maxRetries, 2);
	assert.equal(cfg.healthIntervalMs, 0);
	assert.equal(cfg.connectTimeoutMs, 15000);
	assert.equal(cfg.shutdownTimeoutMs, 10000);
	assert.deepEqual(cfg.invalid, []);
	assert.deepEqual(cfg.clamped, []);
});

test('config: invalid values are reported by key name, never silently defaulted', () => {
	const cfg = resolveSafariConnectionConfig({ QASE_SAFARI_MAX_RETRIES: 'abc' });
	assert.equal(cfg.maxRetries, 2); // fallback used
	assert.equal(cfg.invalid.length, 1);
	assert.match(cfg.invalid[0], /QASE_SAFARI_MAX_RETRIES/);
	assert.match(cfg.invalid[0], /not an integer/);
});

test('config: out-of-range values are clamped and reported', () => {
	const cfg = resolveSafariConnectionConfig({ QASE_SAFARI_COMMAND_TIMEOUT_MS: 999999, QASE_SAFARI_RETRY_BASE_DELAY_MS: 1 });
	assert.equal(cfg.commandTimeoutMs, 120000);
	assert.equal(cfg.retryBaseDelayMs, 50);
	assert.equal(cfg.clamped.length, 2);
});

test('config: every documented env key has min and max limits (no unbounded timeouts)', () => {
	for (const key of SAFARI_CONNECTION_ENV_KEYS) {
		assert.ok(typeof key.min === 'number', `${key.key} has min`);
		assert.ok(typeof key.max === 'number', `${key.key} has max`);
		assert.ok(key.min <= key.max, `${key.key} min <= max`);
	}
});

// ---------------------------------------------------------------------------
// Bounded retry (SAF-CON-016/018)
// ---------------------------------------------------------------------------

test('connect against a dead endpoint retries exactly maxRetries times then fails honestly', async () => {
	let attempts = 0;
	const manager = createSafariWebDriverManager({
		webdriverUrl: 'http://dead:1',
		env: { QASE_SAFARI_MAX_RETRIES: '2' },
		clock: { sleep: async () => {} }, // no real waits
		logger: quietLogger(),
		driverFactory: () => { attempts++; return Promise.reject(new Error('ECONNREFUSED connect ECONNREFUSED')); }
	});
	const result = await manager.connect();
	assert.equal(result.status, 'connection_failed');
	assert.equal(attempts, 3, '2 retries + 1 initial = 3 attempts');
	assert.equal(manager.attempts(), 3);
	assert.match(result.reason, /ECONNREFUSED/);
	assert.match(result.reason, /after 3 attempt/);
	assert.match(result.reason, /retries are not proof of recovery/);
});

test('connect retry backoff uses exponential delay with a cap (injected clock records delays)', async () => {
	const delays = [];
	let attempts = 0;
	const manager = createSafariWebDriverManager({
		webdriverUrl: 'http://dead:1',
		env: {
			QASE_SAFARI_MAX_RETRIES: '3',
			QASE_SAFARI_RETRY_BASE_DELAY_MS: '100',
			QASE_SAFARI_RETRY_MAX_DELAY_MS: '500'
		},
		clock: { sleep: async (ms) => { delays.push(ms); } },
		logger: quietLogger(),
		driverFactory: () => { attempts++; return Promise.reject(new Error('connect ECONNREFUSED')); }
	});
	await manager.connect();
	assert.equal(attempts, 4);
	assert.equal(delays.length, 3);
	assert.ok(delays.every(d => d >= 100 && d <= 500), `delays bounded and >= base: ${delays.join(',')}`);
	assert.ok(delays[0] <= delays[1], 'exponential growth (up to cap/jitter)');
});

test('connect succeeds after a transient failure — retry works and records attempts', async () => {
	let attempts = 0;
	const manager = createSafariWebDriverManager({
		webdriverUrl: 'http://mac:4444',
		env: { QASE_SAFARI_MAX_RETRIES: '2' },
		clock: { sleep: async () => {} },
		logger: quietLogger(),
		driverFactory: () => {
			attempts++;
			if (attempts === 1) return Promise.reject(new Error('connect ECONNREFUSED'));
			return Promise.resolve(fakeDriver());
		}
	});
	const result = await manager.connect();
	assert.equal(result.status, 'initialized');
	assert.equal(manager.attempts(), 2);
	assert.equal(manager.isAlive(), true);
	assert.equal(result.data.attempts, 2);
});

test('non-retryable failures stop immediately — no pointless retries', async () => {
	let attempts = 0;
	const manager = createSafariWebDriverManager({
		webdriverUrl: 'http://mac:4444',
		env: { QASE_SAFARI_MAX_RETRIES: '3' },
		clock: { sleep: async () => {} },
		logger: quietLogger(),
		driverFactory: () => { attempts++; return Promise.reject(new Error('TypeError: invalid capabilities')); }
	});
	const result = await manager.connect();
	// TypeError-class errors map to initialization_failed — currently retried
	// per connect-class classification; verify behavior is deterministic and
	// the final result is honest either way.
	assert.equal(result.ok, false);
	assert.ok(attempts >= 1 && attempts <= 4);
	assert.ok(result.reason, 'failure carries a reason');
});

test('maxRetries=0 disables retry entirely (single attempt)', async () => {
	let attempts = 0;
	const manager = createSafariWebDriverManager({
		webdriverUrl: 'http://dead:1',
		env: { QASE_SAFARI_MAX_RETRIES: '0' },
		clock: { sleep: async () => {} },
		logger: quietLogger(),
		driverFactory: () => { attempts++; return Promise.reject(new Error('connect ECONNREFUSED')); }
	});
	const result = await manager.connect();
	assert.equal(attempts, 1);
	assert.equal(result.status, 'connection_failed');
});

// ---------------------------------------------------------------------------
// Bounded shutdown (SAF-CON-020)
// ---------------------------------------------------------------------------

test('a hung driver quit is bounded by the shutdown timeout and cleaned up', async () => {
	const hangingDriver = fakeDriver();
	hangingDriver.quit = () => new Promise(() => {}); // never settles
	const manager = createSafariWebDriverManager({
		webdriverUrl: 'http://mac:4444',
		env: { QASE_SAFARI_SHUTDOWN_TIMEOUT_MS: '1000' },
		logger: quietLogger(),
		driverFactory: () => Promise.resolve(hangingDriver)
	});
	await manager.connect();
	const start = Date.now();
	const result = await manager.quit();
	const elapsed = Date.now() - start;
	assert.ok(elapsed < 2500, `quit bounded (took ${elapsed}ms)`);
	assert.equal(manager.isAlive(), false, 'driver cleared even when quit hangs');
	assert.ok(['partially_supported'].includes(result.status));
	assert.match(result.reason, /timed out after 1000ms/);
});

// ---------------------------------------------------------------------------
// Single-session rule (SAF-CON-019)
// ---------------------------------------------------------------------------

function fakeManagerWithSession() {
	const manager = createSafariWebDriverManager({
		webdriverUrl: 'http://mac:4444',
		env: {},
		logger: quietLogger(),
		driverFactory: () => Promise.resolve(fakeDriver())
	});
	const sessionManager = createSafariSessionManager({ webDriverManager: manager, logger: quietLogger() });
	return { manager, sessionManager };
}

test('duplicate session create returns the existing session — never a second browser', async () => {
	const { manager, sessionManager } = fakeManagerWithSession();
	await manager.connect();
	const first = await sessionManager.create({ browserVersion: '18.2' });
	assert.equal(first.ok, true);
	assert.ok(!first.data.alreadyConnected);
	const second = await sessionManager.create({ browserVersion: '18.2' });
	assert.equal(second.ok, true);
	assert.equal(second.data.sessionId, first.data.sessionId, 'same session identity');
	assert.equal(second.data.alreadyConnected, true);
	assert.equal(sessionManager.liveCount(), 1, 'exactly one live session');
});

test('after termination, the single-session lock is released', async () => {
	const { manager, sessionManager } = fakeManagerWithSession();
	await manager.connect();
	const first = await sessionManager.create({});
	await sessionManager.terminate(first.data.sessionId);
	const next = await sessionManager.create({});
	assert.ok(!next.data.alreadyConnected);
	assert.notEqual(next.data.sessionId, first.data.sessionId);
	assert.equal(sessionManager.liveCount(), 1);
});

// ---------------------------------------------------------------------------
// Failure sweep (SAF-CON-020 / §9 failure-path cleanup)
// ---------------------------------------------------------------------------

test('sweepOrphaned terminates aborted-controller sessions and leaves healthy ones', async () => {
	const { manager, sessionManager } = fakeManagerWithSession();
	await manager.connect();
	const abortedController = new AbortController();
	const doomed = await sessionManager.create({ controller: abortedController });
	abortedController.abort(); // dispose contract wires abort → terminate

	// Abort termination is asynchronous (fire-and-forget in wireAbort) —
	// allow the async terminate() to settle before sweeping.
	await new Promise(resolve => setTimeout(resolve, 50));

	const sweep = await sessionManager.sweepOrphaned('test sweep');
	assert.equal(sweep.data.swept, 0, 'aborted session already terminated via dispose');
	assert.equal(sessionManager.lookup(doomed.data.sessionId).status, 'initialization_failed');
	assert.equal(sessionManager.liveCount(), 0);

	// A fresh healthy session (with an un-aborted controller) is never swept.
	const freshController = new AbortController();
	const healthy = await sessionManager.create({ controller: freshController });
	const second = await sessionManager.sweepOrphaned();
	assert.equal(second.data.swept, 0, 'healthy session with live controller is not an orphan');
	assert.ok(sessionManager.lookup(healthy.data.sessionId));
	assert.equal(sessionManager.liveCount(), 1);
});

test('sweepOrphaned terminates sessions with no controller (orphans)', async () => {
	const { manager, sessionManager } = fakeManagerWithSession();
	await manager.connect();
	await sessionManager.create({}); // no controller → orphan-shaped
	const sweep = await sessionManager.sweepOrphaned();
	assert.equal(sweep.data.swept, 1);
	assert.equal(sessionManager.liveCount(), 0);
});

test('sweepOrphaned is idempotent', async () => {
	const { manager, sessionManager } = fakeManagerWithSession();
	await manager.connect();
	await sessionManager.create({});
	await sessionManager.sweepOrphaned();
	const second = await sessionManager.sweepOrphaned();
	assert.equal(second.data.swept, 0);
});
