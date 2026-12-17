/**
 * Tests: Safari real-browser availability probe + resolution overlay
 * (Phase 13 S2, #23581).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	resolveSafariRealAvailability,
	safariSupportOverlay,
	safariSupportOverlaySync,
	resetSafariRealAvailabilityCache,
	SAFARI_REAL_STATUS
} from './realAvailability.js';

function freshEnv(overrides = {}) {
	return { QASE_SAFARI_ENABLED: 'true', QASE_SAFARI_WEBDRIVER_URL: 'http://mac.example:4444/wd/hub', ...overrides };
}

function okFetch() {
	return async () => new Response(JSON.stringify({ value: { ready: true } }), { status: 200, headers: { 'content-type': 'application/json' } });
}

function failFetch() {
	return async () => { throw new Error('ECONNREFUSED'); };
}

function initLogger() {
	return { event: () => {}, warn: () => {}, error: () => {} };
}

test('S2: layer disabled → honest unavailable, no probe attempted', async () => {
	resetSafariRealAvailabilityCache();
	const probed = [];
	const result = await resolveSafariRealAvailability({
		env: { QASE_SAFARI_ENABLED: 'false', QASE_SAFARI_WEBDRIVER_URL: 'http://mac.example:4444' },
		fetchImpl: async (...args) => { probed.push(args); return okFetch()(); },
		logger: initLogger()
	});
	assert.equal(result.status, SAFARI_REAL_STATUS.UNAVAILABLE);
	assert.equal(result.ready, false);
	assert.match(result.reason, /QASE_SAFARI_ENABLED/);
	assert.equal(probed.length, 0, 'must not dial the endpoint when the layer is disabled');
});

test('S2: enabled + endpoint reachable → READY with endpoint recorded', async () => {
	resetSafariRealAvailabilityCache();
	const result = await resolveSafariRealAvailability({
		env: freshEnv(),
		fetchImpl: okFetch(),
		logger: initLogger()
	});
	assert.equal(result.status, SAFARI_REAL_STATUS.READY);
	assert.equal(result.ready, true);
	assert.equal(result.webdriverUrl, 'http://mac.example:4444/wd/hub');
});

test('S2: enabled + endpoint unreachable → honest unavailable with cause', async () => {
	resetSafariRealAvailabilityCache();
	const result = await resolveSafariRealAvailability({
		env: freshEnv(),
		fetchImpl: failFetch(),
		logger: initLogger()
	});
	assert.equal(result.status, SAFARI_REAL_STATUS.UNAVAILABLE);
	assert.match(result.reason, /Cannot reach the remote Safari WebDriver endpoint/);
});

test('S2: enabled + endpoint answers non-200 → unavailable, never fake-ready', async () => {
	resetSafariRealAvailabilityCache();
	const result = await resolveSafariRealAvailability({
		env: freshEnv(),
		fetchImpl: async () => new Response('nope', { status: 503 }),
		logger: initLogger()
	});
	assert.equal(result.status, SAFARI_REAL_STATUS.UNAVAILABLE);
	assert.match(result.reason, /HTTP 503/);
});

test('S2: probe timeout is bounded and reported as timeout', async () => {
	resetSafariRealAvailabilityCache();
	const result = await resolveSafariRealAvailability({
		env: freshEnv(),
		probeTimeoutMs: 30,
		fetchImpl: (url, options) => new Promise((_, reject) => {
			options.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
		}),
		logger: initLogger()
	});
	assert.equal(result.status, SAFARI_REAL_STATUS.UNAVAILABLE);
	assert.match(result.reason, /timed out after 30ms/);
});

test('S2: results are TTL-cached — a second call within TTL does not re-probe', async () => {
	resetSafariRealAvailabilityCache();
	let calls = 0;
	const fetchImpl = async () => { calls++; return okFetch()(); };
	await resolveSafariRealAvailability({ env: freshEnv(), fetchImpl, logger: initLogger() });
	const again = await resolveSafariRealAvailability({ env: freshEnv(), fetchImpl, logger: initLogger() });
	assert.equal(again.status, SAFARI_REAL_STATUS.READY);
	assert.equal(calls, 1, 'cached within TTL');
});

test('S2: overlay — READY gives real-Safari support with webkit engine label, never CDP', async () => {
	resetSafariRealAvailabilityCache();
	const availability = await resolveSafariRealAvailability({ env: freshEnv(), fetchImpl: okFetch(), logger: initLogger() });
	const overlay = safariSupportOverlay(availability);
	assert.ok(overlay);
	assert.equal(overlay.status, 'supported');
	assert.equal(overlay.engine, 'webkit');
	assert.equal(overlay.realSafari, true);
	assert.equal(overlay.engineEquivalent, false);
	assert.equal(overlay.provider, 'safari-webdriver');
	assert.match(overlay.reason, /WebDriver, never CDP/);
	assert.equal(overlay.safariWebDriver.endpoint, 'http://mac.example:4444/wd/hub');
});

test('S2: overlay — unavailable → null (existing WebKit-equivalent resolution stands)', () => {
	assert.equal(safariSupportOverlay({ ready: false }), null);
	assert.equal(safariSupportOverlay(null), null);
});

test('S2: sync overlay only honors a cached READY result, never probes or invents', async () => {
	resetSafariRealAvailabilityCache();
	assert.equal(safariSupportOverlaySync(), null, 'no cache → null');
	await resolveSafariRealAvailability({ env: freshEnv({ QASE_SAFARI_WEBDRIVER_URL: 'http://sync.example:4444' }), fetchImpl: okFetch(), logger: initLogger() });
	const overlay = safariSupportOverlaySync();
	assert.ok(overlay);
	assert.equal(overlay.realSafari, true);
	resetSafariRealAvailabilityCache();
	assert.equal(safariSupportOverlaySync(), null, 'cache cleared → null again');
});
