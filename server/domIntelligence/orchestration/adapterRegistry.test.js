/**
 * Phase 14 central orchestration — production adapter-registry wiring tests
 * (ticket #24237, restores wiped #24229).
 *
 * Verifies with REAL objects (no mocked allow/deny outcomes):
 *   - the Safari WebDriver adapter registers on a live instance,
 *   - registration is validated against ADAPTER_CONTRACT (loud at startup),
 *   - resolution with real Safari requested + no endpoint → honest BLOCKED,
 *   - default/engine selection resolves the playwright adapter unchanged,
 *   - the getAdapterWiring singleton wires the REAL server/safari/ layer,
 *   - live status exposes registered adapters + honest availability,
 *   - engine-session delegation reports honest 'not attached' when no
 *     engine browser is attached (never fabricated results).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAdapterWiring, getAdapterWiring, ADAPTER_WIRING_VERSION } from './adapterRegistry.js';
import { validateAdapter } from './browserAdapters.js';

function fakeProbe(status) {
	return async () => ({ status, reason: `injected probe (${status})`, endpoint: status === 'ready' });
}

test('adapter wiring registers both adapters on a live instance', async () => {
	const wiring = createAdapterWiring({ env: { QASE_SAFARI_WEBDRIVER_URL: undefined }, realAvailabilityProbe: fakeProbe('environment_not_available') });
	assert.equal(wiring.version, ADAPTER_WIRING_VERSION);
	assert.deepEqual(wiring.registrations.map(r => r.adapterId), ['playwright', 'safari-webdriver']);
	assert.deepEqual(wiring.registry.listAdapters(), ['playwright', 'safari-webdriver']);
});

test('registered adapters satisfy the ADAPTER_CONTRACT (loud at startup)', async () => {
	const wiring = createAdapterWiring({ env: {}, realAvailabilityProbe: fakeProbe('environment_not_available') });
	const playwright = wiring.registry.lookupAdapter({}, { status: 'unavailable' });
	assert.ok(playwright.adapter);
	assert.equal(validateAdapter(playwright.adapter).ok, true);
	// Safari adapter lookup via a ready probe (contract check only).
	const safariResolved = wiring.registry.lookupAdapter({ realSafari: true }, { status: 'ready' });
	assert.ok(safariResolved.adapter);
	assert.equal(validateAdapter(safariResolved.adapter).ok, true);
	assert.equal(safariResolved.adapter.id, 'safari-webdriver');
	assert.equal(safariResolved.adapter.capabilities().then(() => true) instanceof Promise, true);
});

test('real Safari requested without an endpoint resolves honestly BLOCKED', async () => {
	const wiring = createAdapterWiring({ env: { QASE_SAFARI_WEBDRIVER_URL: undefined }, realAvailabilityProbe: fakeProbe('environment_not_available') });
	const resolved = await wiring.resolve({ realSafari: true });
	assert.equal(resolved.blocked, true);
	assert.equal(resolved.honest, true);
	assert.equal(resolved.adapterId, null);
	assert.match(resolved.reason, /environment_not_available/);
	assert.match(resolved.reason, /no silent engine-equivalent substitution/);
	assert.equal(resolved.resolvedAvailability.status, 'environment_not_available');
});

test('default engine selection resolves the playwright adapter (Chrome path unchanged)', async () => {
	const wiring = createAdapterWiring({ env: {}, realAvailabilityProbe: fakeProbe('environment_not_available') });
	const resolved = await wiring.resolve({});
	assert.equal(resolved.adapterId, 'playwright');
	assert.equal(resolved.honest, true);
	assert.equal(resolved.blocked, undefined);
	assert.equal(resolved.engine, 'chromium');
});

test('engine-session delegation reports honest "not attached" without a browser', async () => {
	const wiring = createAdapterWiring({ env: {}, realAvailabilityProbe: fakeProbe('environment_not_available') });
	const resolved = await wiring.resolve({});
	assert.ok(resolved.adapter, 'default resolution returns the adapter instance');
	const notAttached = await resolved.adapter.inspect({ selector: '#x' });
	assert.equal(notAttached.ok, false);
	assert.equal(notAttached.honest, true);
	assert.match(notAttached.reason, /engine session not attached/);
	const shot = await resolved.adapter.screenshot();
	assert.equal(shot.ok, false);
	assert.match(shot.reason, /engine session not attached/);
	// After attaching a fake engine browser carrying the dom contracts,
	// delegation forwards to it (real delegation, not stubbed success).
	wiring.attachEngineSession({ version: '999', domInspect: async sel => ({ ok: true, selector: sel }), domScreenshot: async () => ({ ok: true, data: 'png' }) });
	const attached = await resolved.adapter.inspect({ selector: '#y' });
	assert.deepEqual(attached, { ok: true, selector: '#y' });
	const meta = resolved.adapter.metadata();
	assert.equal(meta.attached, true);
	assert.equal(meta.browser, 'chromium 999');
	await resolved.adapter.cleanup();
	assert.equal(resolved.adapter.metadata().attached, false);
});

test('getAdapterWiring singleton wires the REAL server/safari/ layer', async () => {
	const wiring = await getAdapterWiring({ refresh: true, env: { QASE_SAFARI_WEBDRIVER_URL: undefined } });
	const status = await wiring.status();
	assert.deepEqual(status.registeredAdapters, ['playwright', 'safari-webdriver']);
	assert.equal(status.safariAvailability.status, 'environment_not_available');
	assert.equal(status.defaultEngineAdapter, 'playwright');
	const cached = await getAdapterWiring({});
	assert.equal(cached, wiring);
});

test('live status snapshot exposes registration + honest availability note', async () => {
	const wiring = createAdapterWiring({ env: {}, realAvailabilityProbe: fakeProbe('webdriver_not_available') });
	const status = await wiring.status();
	assert.ok(Array.isArray(status.registeredAdapters) && status.registeredAdapters.includes('safari-webdriver'));
	assert.equal(status.safariAvailability.status, 'webdriver_not_available');
	assert.match(status.note, /engine-equivalent WebKit execution is reported separately/);
});

test('Safari adapter capabilities are honest when availability is not ready', async () => {
	const wiring = createAdapterWiring({ env: {}, realAvailabilityProbe: fakeProbe('environment_not_available') });
	const resolved = wiring.registry.lookupAdapter({ realSafari: true }, { status: 'ready' });
	const caps = await resolved.adapter.capabilities();
	assert.equal(caps.browser, 'safari');
	assert.equal(caps.driver, 'safaridriver (W3C WebDriver)');
	assert.equal(caps.cdp, false);
	assert.equal(caps.availability.status, 'environment_not_available');
	const init = await resolved.adapter.initialize({ sessionKey: 'probe' });
	assert.equal(init.ok, false);
	assert.equal(init.honest, true);
	assert.match(String(init.reason), /not available/);
});
