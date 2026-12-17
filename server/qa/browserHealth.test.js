import test from 'node:test';
import assert from 'node:assert/strict';
import { createBrowserHealthMonitor, HEALTH_STATUS, mapCdpStatus } from './browserHealth.js';
import { CDP_STATUS } from './cdp/errors.js';

/** Fake browser: version() resolves (or hangs / rejects on demand). */
function fakeBrowser({ delayMs = 0, fail = false } = {}) {
	return {
		version() {
			if (fail) return Promise.reject(new Error('browser closed'));
			return new Promise(r => setTimeout(() => r('120.0.6099.109'), delayMs));
		}
	};
}

/** Deterministic timer shim so tests never wait wall-clock time. */
function fakeTimers() {
	const intervals = new Map();
	let next = 1;
	return {
		setInterval(fn, ms) { const id = next++; intervals.set(id, { fn, ms }); return id; },
		clearInterval(id) { intervals.delete(id); },
		async tick() { const pending = [...intervals.values()]; for (const it of pending) await it.fn(); },
		remaining: () => intervals.size
	};
}

test('health monitor: default OFF — no timer created, status tracked from lifecycle events only', () => {
	const timers = fakeTimers();
	const monitor = createBrowserHealthMonitor({ browser: fakeBrowser(), env: {}, timers });
	monitor.start();
	assert.equal(timers.remaining(), 0);
	monitor.markConnected('launched');
	assert.equal(monitor.snapshot().status, HEALTH_STATUS.CONNECTED);
	monitor.markDisconnected('browser disconnected event');
	assert.equal(monitor.snapshot().status, HEALTH_STATUS.DISCONNECTED);
	assert.equal(monitor.snapshot().recentDisconnections.length, 1);
});

test('health monitor: poll ON — connected status, probe records communication + response time', async () => {
	const timers = fakeTimers();
	const monitor = createBrowserHealthMonitor({
		browser: fakeBrowser({ delayMs: 5 }),
		env: { QASE_BROWSER_HEALTH_INTERVAL_MS: '250', QASE_BROWSER_HEALTH_TIMEOUT_MS: '500' },
		timers
	});
	monitor.start();
	assert.equal(timers.remaining(), 1);
	monitor.markConnected('launched');
	await timers.tick();
	const snap = monitor.snapshot();
	assert.equal(snap.status, HEALTH_STATUS.CONNECTED);
	assert.ok(snap.lastSuccessfulCommunication >= 0);
	assert.ok(snap.lastResponseTimeMs >= 0);
	assert.equal(snap.probeCount, 1);
	assert.equal(snap.probeTimeouts, 0);
	assert.equal(snap.healthPollEnabled, true);
});

test('health monitor: probe timeout flips connected → unresponsive, recovery returns to connected', async () => {
	const timers = fakeTimers();
	let slow = true;
	const browser = { version: () => slow ? new Promise(r => setTimeout(() => r('120'), 10_000)) : Promise.resolve('120') };
	const monitor = createBrowserHealthMonitor({
		browser,
		env: { QASE_BROWSER_HEALTH_INTERVAL_MS: '250', QASE_BROWSER_HEALTH_TIMEOUT_MS: '250' },
		timers
	});
	monitor.start();
	monitor.markConnected('launched');
	await timers.tick();
	let snap = monitor.snapshot();
	assert.equal(snap.status, HEALTH_STATUS.UNRESPONSIVE);
	assert.equal(snap.probeTimeouts, 1);
	// Recover: the browser responds instantly now.
	slow = false;
	await timers.tick();
	snap = monitor.snapshot();
	assert.equal(snap.status, HEALTH_STATUS.CONNECTED);
	assert.equal(snap.probeCount, 2);
});

test('health monitor: never throws — a probing browser that rejects is absorbed', async () => {
	const timers = fakeTimers();
	const monitor = createBrowserHealthMonitor({
		browser: fakeBrowser({ fail: true }),
		env: { QASE_BROWSER_HEALTH_INTERVAL_MS: '250', QASE_BROWSER_HEALTH_TIMEOUT_MS: '1000' },
		timers
	});
	monitor.start();
	monitor.markConnected('launched');
	await timers.tick(); // must not throw
	// A rejecting browser.version() (closed browser) leaves status alone — the
	// disconnected event owns that transition.
	assert.equal(monitor.snapshot().status, HEALTH_STATUS.CONNECTED);
});

test('health monitor: markClosing stops the timer and freezes status as closed', async () => {
	const timers = fakeTimers();
	const monitor = createBrowserHealthMonitor({
		browser: fakeBrowser(),
		env: { QASE_BROWSER_HEALTH_INTERVAL_MS: '250' },
		timers
	});
	monitor.start();
	assert.equal(timers.remaining(), 1);
	monitor.markConnected('launched');
	monitor.markClosing('browser closing');
	assert.equal(timers.remaining(), 0);
	assert.equal(monitor.snapshot().status, HEALTH_STATUS.CLOSED);
	monitor.markConnected('late event');
	assert.equal(monitor.snapshot().status, HEALTH_STATUS.CLOSED); // closed is terminal
});

test('health monitor: CDP statuses map onto the health vocabulary without renaming', () => {
	assert.equal(mapCdpStatus(CDP_STATUS.CONNECTED), HEALTH_STATUS.CONNECTED);
	assert.equal(mapCdpStatus(CDP_STATUS.RECONNECTING), HEALTH_STATUS.RECONNECTING);
	assert.equal(mapCdpStatus(CDP_STATUS.FAILED), HEALTH_STATUS.FAILED);
	assert.equal(mapCdpStatus(CDP_STATUS.CLOSED), HEALTH_STATUS.CLOSED);
	assert.equal(mapCdpStatus(CDP_STATUS.DISCONNECTED), HEALTH_STATUS.DISCONNECTED);
	assert.equal(mapCdpStatus(CDP_STATUS.INITIALIZING), HEALTH_STATUS.INITIALIZING);
});

test('health monitor: reflectCdp refines but never overrides browser-level status', () => {
	const monitor = createBrowserHealthMonitor({ browser: fakeBrowser(), env: {} });
	monitor.markConnected('launched');
	monitor.reflectCdp(CDP_STATUS.RECONNECTING);
	assert.equal(monitor.snapshot().status, HEALTH_STATUS.RECONNECTING);
	monitor.markDisconnected('browser gone');
	monitor.reflectCdp(CDP_STATUS.CONNECTED); // must NOT resurrect a disconnected browser
	assert.equal(monitor.snapshot().status, HEALTH_STATUS.DISCONNECTED);
});

test('health monitor: disconnection history is bounded (max 10)', () => {
	const monitor = createBrowserHealthMonitor({ browser: fakeBrowser(), env: {} });
	for (let i = 0; i < 15; i++) monitor.markDisconnected(`cause ${i}`);
	assert.equal(monitor.snapshot().recentDisconnections.length, 10);
});
