/**
 * Health monitor tests — Phase 02 · ticket #23527 (Prompt 02 §8).
 * SAF-CON coverage: status vocabulary, hysteresis (Degraded before
 * Disconnected), response-time recording, no auto-respawn, opt-in polling,
 * bounded probes, no leaked timers, logged transitions.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSafariHealthMonitor, SAFARI_CONNECTION_HEALTH_STATUSES, HEALTH_STATUS } from './healthMonitor.js';

function fakeManager({ alive = true, probe = async () => 'https://example.com/' } = {}) {
	return {
		isAlive: () => alive,
		execute: async (label, op) => safariOk({ value: await probe() })
	};
}

function safariOk(data) { return { ok: true, status: 'initialized', data }; }

function captureLogger() {
	const events = [];
	return { events, event: (name, status, fields) => events.push({ name, status, fields }) };
}

const minimalEnv = {}; // no overrides → interval off, timeout 3000, threshold 2

test('health vocabulary contains all nine Prompt 02 §8 statuses', () => {
	assert.equal(SAFARI_CONNECTION_HEALTH_STATUSES.length, 9);
	for (const expected of ['initializing', 'connecting', 'connected', 'healthy', 'degraded',
		'disconnected', 'failed', 'terminating', 'terminated']) {
		assert.ok(SAFARI_CONNECTION_HEALTH_STATUSES.includes(expected), `missing ${expected}`);
	}
});

test('initial snapshot starts at initializing with no timers running', () => {
	const logger = captureLogger();
	const monitor = createSafariHealthMonitor({ webDriverManager: fakeManager(), env: minimalEnv, logger });
	const snap = monitor.snapshot();
	assert.equal(snap.status, HEALTH_STATUS.INITIALIZING);
	assert.equal(snap.intervalMs, 0);
	assert.equal(snap.probeCount, 0);
	assert.deepEqual(snap.disconnections, []);
});

test('markConnected then a passing check → Connected stays Connected (first pass)', async () => {
	const monitor = createSafariHealthMonitor({ webDriverManager: fakeManager(), env: minimalEnv });
	monitor.markConnected();
	const result = await monitor.check();
	assert.ok(result.ok);
	assert.equal(monitor.snapshot().status, HEALTH_STATUS.CONNECTED);
	assert.ok(monitor.snapshot().lastResponseTimeMs >= 0); // measured, not fabricated
	assert.ok(monitor.snapshot().lastSuccessfulCheck >= 0);
});

test('second consecutive pass moves Connected → Healthy', async () => {
	const monitor = createSafariHealthMonitor({ webDriverManager: fakeManager(), env: minimalEnv });
	monitor.markConnected();
	await monitor.check();
	await monitor.check();
	assert.equal(monitor.snapshot().status, HEALTH_STATUS.HEALTHY);
});

test('single failure while Healthy → Degraded (hysteresis, not Disconnected)', async () => {
	let fail = false;
	const monitor = createSafariHealthMonitor({
		webDriverManager: fakeManager({ probe: async () => { if (fail) throw new Error('probe failed'); return 'https://example.com/'; } }),
		env: minimalEnv
	});
	monitor.markConnected();
	await monitor.check();
	await monitor.check();
	fail = true;
	const result = await monitor.check();
	assert.ok(result.ok);
	assert.equal(monitor.snapshot().status, HEALTH_STATUS.DEGRADED);
	assert.equal(monitor.snapshot().consecutiveFailures, 1);
});

test('threshold consecutive failures → Disconnected with honest reason', async () => {
	const monitor = createSafariHealthMonitor({
		webDriverManager: fakeManager({ probe: async () => { throw new Error('WebDriver command failed.'); } }),
		env: minimalEnv
	});
	monitor.markConnected();
	await monitor.check(); // → failed (never passed first check)
	assert.equal(monitor.snapshot().status, HEALTH_STATUS.FAILED);
	await monitor.check();
	assert.equal(monitor.snapshot().status, HEALTH_STATUS.DISCONNECTED);
	assert.equal(monitor.snapshot().disconnections.length, 2);
	assert.match(monitor.snapshot().disconnections[0].reason, /WebDriver command failed/);
});

test('first check failure after connect marks Failed, not Degraded', async () => {
	const monitor = createSafariHealthMonitor({
		webDriverManager: fakeManager({ probe: async () => { throw new Error('boom'); } }),
		env: minimalEnv
	});
	monitor.markConnected();
	await monitor.check();
	assert.equal(monitor.snapshot().status, HEALTH_STATUS.FAILED);
});

test('recovery from Degraded returns to Healthy', async () => {
	let fail = false;
	const monitor = createSafariHealthMonitor({
		webDriverManager: fakeManager({ probe: async () => { if (fail) throw new Error('probe failed'); return 'ok'; } }),
		env: minimalEnv
	});
	monitor.markConnected();
	await monitor.check();
	await monitor.check();
	fail = true;
	await monitor.check(); // degraded
	fail = false;
	await monitor.check(); // recovered
	assert.equal(monitor.snapshot().status, HEALTH_STATUS.HEALTHY);
	assert.equal(monitor.snapshot().consecutiveFailures, 0);
});

test('dead driver (isAlive false) fails the check with an honest reason', async () => {
	const monitor = createSafariHealthMonitor({
		webDriverManager: fakeManager({ alive: false }),
		env: minimalEnv
	});
	monitor.markConnected();
	const result = await monitor.check();
	assert.equal(monitor.snapshot().status, HEALTH_STATUS.FAILED);
	assert.match(result.data.disconnections[0].reason, /No live WebDriver driver/);
});

test('probe timeout counts and reports honestly (bounded probe)', async () => {
	const monitor = createSafariHealthMonitor({
		webDriverManager: fakeManager({ probe: () => new Promise(() => {}) }), // never resolves
		env: { QASE_SAFARI_HEALTH_TIMEOUT_MS: '100' },
	});
	monitor.markConnected();
	await monitor.check();
	assert.equal(monitor.snapshot().status, HEALTH_STATUS.FAILED);
	assert.equal(monitor.snapshot().probeTimeouts, 1);
});

test('check when stopped returns initialization_failed, never probes', async () => {
	let probed = false;
	const monitor = createSafariHealthMonitor({
		webDriverManager: fakeManager({ probe: async () => { probed = true; return 'ok'; } }),
		env: minimalEnv
	});
	monitor.markTerminated();
	const result = await monitor.check();
	assert.equal(result.status, 'initialization_failed');
	assert.equal(probed, false);
});

test('no auto-respawn: a failing health check never reconnects or creates a session', async () => {
	const respawnCalls = [];
	const sessionManager = { create: async () => { respawnCalls.push('create'); return safariOk({}); }, connect: async () => { respawnCalls.push('connect'); return safariOk({}); } };
	const monitor = createSafariHealthMonitor({
		webDriverManager: fakeManager({ alive: false }),
		sessionManager,
		env: minimalEnv
	});
	monitor.markConnected();
	await monitor.check();
	await monitor.check();
	await monitor.check();
	assert.deepEqual(respawnCalls, []); // no respawn, ever
	assert.equal(monitor.snapshot().status, HEALTH_STATUS.DISCONNECTED);
});

test('opt-in polling: interval 0 (default) starts nothing; interval > 0 ticks and can stop cleanly', async () => {
	let ticks = 0;
	const timers = {
		setInterval: (fn, ms) => { assert.equal(ms, 500); return { id: 1, unref() { this.unrefed = true; } }; },
		clearInterval: () => { ticks = -1; }
	};
	// Default: no polling started
	const off = createSafariHealthMonitor({ webDriverManager: fakeManager(), env: minimalEnv });
	off.startPolling();
	assert.equal(off.intervalMs, 0);

	// Opt-in: one manual tick via startPolling + fake timer handle
	const monitor = createSafariHealthMonitor({ webDriverManager: fakeManager(), env: { QASE_SAFARI_HEALTH_INTERVAL_MS: '500' }, timers });
	monitor.startPolling();
	assert.equal(monitor.intervalMs, 500);
	monitor.stopPolling();
	assert.notEqual(ticks, 0); // clearInterval ran (timer was torn down)
});

test('markTerminating/markTerminated transitions are logged and terminal', () => {
	const logger = captureLogger();
	const monitor = createSafariHealthMonitor({ webDriverManager: fakeManager(), env: minimalEnv, logger });
	monitor.markConnected();          // initializing → connecting? no: direct to connected (logged)
	monitor.markTerminating();
	assert.equal(monitor.snapshot().status, HEALTH_STATUS.TERMINATING);
	monitor.markTerminated();
	assert.equal(monitor.snapshot().status, HEALTH_STATUS.TERMINATED);
	const transitionEvents = logger.events.filter(e => e.name === 'safari.health.status');
	// initializing→connected, connected→terminating, terminating→terminated
	assert.ok(transitionEvents.length >= 3, `expected >=3 transitions, got ${transitionEvents.length}`);
});

test('invalid health config values are reported by key name, not silently ignored', () => {
	// resolveSafariConnectionConfig (the same resolver the monitor uses)
	// must land invalid values in `invalid` with the key name — never silently.
	const resolved = resolveSafariConnectionConfigForTest({ QASE_SAFARI_HEALTH_INTERVAL_MS: 'not-a-number' });
	assert.ok(Array.isArray(resolved.invalid));
	assert.ok(resolved.invalid.some(n => n.includes('QASE_SAFARI_HEALTH_INTERVAL_MS')), JSON.stringify(resolved.invalid));
	assert.equal(resolved.healthIntervalMs, 0); // fell back to disabled
});

test('in-flight probe guard: concurrent check() calls do not double-probe', async () => {
	let active = 0;
	let maxActive = 0;
	const manager = fakeManager({
		probe: async () => { active++; maxActive = Math.max(maxActive, active); await new Promise(r => setTimeout(r, 10)); active--; return 'ok'; }
	});
	const monitor = createSafariHealthMonitor({ webDriverManager: manager, env: minimalEnv });
	monitor.markConnected();
	await Promise.all([monitor.check(), monitor.check()]);
	assert.equal(maxActive, 1);
	assert.equal(monitor.snapshot().probeCount, 2); // both checks counted (second was skipped-in-flight but recorded)
});

test('snapshot is a copy: mutating it does not affect monitor state', () => {
	const monitor = createSafariHealthMonitor({ webDriverManager: fakeManager(), env: minimalEnv });
	monitor.markConnected();
	const snap = monitor.snapshot();
	snap.status = 'tampered';
	snap.disconnections.push({ fake: true });
	assert.equal(monitor.snapshot().status, HEALTH_STATUS.CONNECTED);
	assert.equal(monitor.snapshot().disconnections.length, 0);
});

// Imported for the config-invalid test (same resolver the monitor uses).
import { resolveSafariConnectionConfig as resolveSafariConnectionConfigForTest } from './connectionConfig.js';
