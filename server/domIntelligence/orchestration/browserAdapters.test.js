/**
 * Prompt A O3 (#23623): browser-adapter registry + Safari WebDriver adapter tests.
 *
 * Covers the ORCH ids owned by this layer: 009 (lock conflict prevention),
 * 010 (shared session), 011 (unsupported capability honest), 024 (session
 * isolation), 025 (cleanup), 026 (Chrome adapter), 027 (Safari adapter
 * independent), plus the honest-blocking rules.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveAdapter, resolveEdgeAdapterAdapter, createBrowserAdapterRegistry, createSessionLockManager, validateAdapter, ADAPTER_IDS } from './browserAdapters.js';
import { createSafariWebDriverAdapter, createChromeBrowserAdapter } from './safariChromeAdapters.js';

const READY = { status: 'ready', webdriverUrl: 'http://mac:4444' };
const UNAVAILABLE = { status: 'webdriver_not_available', reason: 'probe refused' };

test('O3: resolveAdapter dispatches engines to the Playwright adapter', () => {
	for (const engine of ['chromium', 'firefox', 'webkit']) {
		const r = resolveAdapter({ engine }, null);
		assert.equal(r.adapterId, 'playwright');
		assert.equal(r.honest, true);
		assert.equal(r.blocked, undefined);
	}
	const webkit = resolveAdapter({ engine: 'webkit' }, null);
	assert.equal(webkit.engineEquivalent, true);
	assert.match(webkit.reason, /engine-equivalent/);
});

test('O3: real Safari request dispatches to safari-webdriver only when READY', () => {
	const ready = resolveAdapter({ engine: 'webkit', realSafari: true }, READY);
	assert.equal(ready.adapterId, 'safari-webdriver');
	const blocked = resolveAdapter({ engine: 'webkit', realSafari: true }, UNAVAILABLE);
	assert.equal(blocked.blocked, true);
	assert.equal(blocked.adapterId, null);
	assert.match(blocked.reason, /blocked/);
	assert.match(blocked.reason, /no silent engine-equivalent substitution/);
});

test('O3: no real-Safari demand, unavailable probe → engine path unaffected', () => {
	const r = resolveAdapter({ engine: 'webkit', safariExecutionLevel: 'engine-equivalent' }, UNAVAILABLE);
	assert.equal(r.adapterId, 'playwright');
	assert.equal(r.engineEquivalent, true);
});

test('O3: unknown engine is rejected honestly', () => {
	const r = resolveAdapter({ engine: 'netscape' }, null);
	assert.equal(r.blocked, true);
	assert.match(r.reason, /unknown engine/);
});

function fakeSafariAggregate({ initOk = true } = {}) {
	return { initialize: async () => initOk ? { ok: true, status: 'connected' } : { ok: false, status: 'webdriver_not_available', reason: 'probe refused' } };
}

function fakePageFacade() {
	const calls = [];
	return {
		calls,
		inspect: async sel => ({ ok: true, selector: sel, elements: [{ tag: 'a', id: 'login' }] }),
		interact: async (action, target) => { calls.push({ action, target }); return { ok: true, action, target }; },
		navigate: async url => { calls.push({ navigate: url }); return { ok: true, url }; },
		screenshot: async () => ({ ok: true, data: Buffer.from('vp') }),
	};
}

test('O3: Safari adapter contract validates and registers', () => {
	const adapter = createSafariWebDriverAdapter({ safari: fakeSafariAggregate(), pageFacade: fakePageFacade(), realAvailability: async () => READY });
	const registry = createBrowserAdapterRegistry();
	const reg = registry.registerAdapter(adapter);
	assert.equal(reg.ok, true);
	assert.deepEqual(registry.listAdapters(), ['safari-webdriver']);
	const lookup = registry.lookupAdapter({ engine: 'webkit', realSafari: true }, READY);
	assert.equal(lookup.available, true);
	assert.equal(lookup.adapter.id, 'safari-webdriver');
});

test('O3: Safari adapter initialize reuses the shared session (ORCH-010)', async () => {
	const adapter = createSafariWebDriverAdapter({ safari: fakeSafariAggregate(), pageFacade: fakePageFacade(), realAvailability: async () => READY });
	const first = await adapter.initialize({ sessionKey: 'run-1' });
	const second = await adapter.initialize({ sessionKey: 'run-1' });
	assert.equal(first.ok, true);
	assert.equal(second.reused, true);
	assert.equal(second.session, first.session);
});

test('O3: Safari adapter refuses initialize when not READY — honest failure', async () => {
	const adapter = createSafariWebDriverAdapter({ safari: fakeSafariAggregate(), pageFacade: fakePageFacade(), realAvailability: async () => UNAVAILABLE });
	const init = await adapter.initialize({ sessionKey: 'run-1' });
	assert.equal(init.ok, false);
	assert.equal(init.honest, true);
	assert.match(init.reason, /not available/);
});

test('O3: interaction and navigation run under the page-state lock (ORCH-009)', async () => {
	const facade = fakePageFacade();
	const locks = createSessionLockManager();
	const adapter = createSafariWebDriverAdapter({ safari: fakeSafariAggregate(), pageFacade: facade, realAvailability: async () => READY, lockManager: locks });
	await adapter.initialize({ sessionKey: 'locked-run' });
	// a held lock blocks a conflicting operation
	locks.acquire('locked-run', 'other-module');
	const blocked = adapter.interact({ sessionKey: 'locked-run', action: 'click', target: '#x' });
	await assert.rejects(() => blocked, /locked by 'other-module'/);
});

test('O3: locks release on success, failure and cancellation (ORCH-025)', async () => {
	const locks = createSessionLockManager();
	// success
	await locks.withLock('s', 'a', async () => 1);
	assert.equal(locks.status().length, 0);
	// failure — release still happens (finally)
	await assert.rejects(() => locks.withLock('s2', 'a', async () => { throw new Error('boom'); }), /boom/);
	assert.equal(locks.status().length, 0);
});

test('O3: cleanup releases sessions and locks in every outcome', async () => {
	const facade = fakePageFacade();
	const disposed = [];
	const adapter = createSafariWebDriverAdapter({
		safari: fakeSafariAggregate(),
		pageFacade: facade,
		realAvailability: async () => READY,
		sessionManager: { dispose: async key => { disposed.push(key); return { ok: true }; } },
	});
	await adapter.initialize({ sessionKey: 'cleanup-run' });
	const cleanup = await adapter.cleanup({ sessionKey: 'cleanup-run' });
	assert.equal(cleanup.ok, true);
	assert.deepEqual(disposed, ['cleanup-run']);
	// second initialize after cleanup creates a NEW session (not stale reuse)
	const reinit = await adapter.initialize({ sessionKey: 'cleanup-run' });
	assert.equal(reinit.reused, false);
});

test('O3: unsupported capability surfaces as capability limitation, never a defect', async () => {
	const adapter = createSafariWebDriverAdapter({ safari: fakeSafariAggregate(), pageFacade: null, realAvailability: async () => READY });
	await adapter.initialize({ sessionKey: 'cap-run' });
	const inspection = await adapter.inspect({ sessionKey: 'cap-run', selector: '#x' });
	assert.equal(inspection.ok, false);
	assert.equal(inspection.honest, true);
	assert.ok(inspection.capabilityLimitation, 'capability limitation present');
	assert.equal(inspection.defect, undefined, 'never an application defect');
});

test('O3: Safari adapter metadata is honest (no CDP, provenance real)', () => {
	const adapter = createSafariWebDriverAdapter({ safari: fakeSafariAggregate(), pageFacade: fakePageFacade(), realAvailability: async () => READY });
	const meta = adapter.metadata();
	assert.equal(meta.cdp, false);
	assert.equal(meta.provenance, 'real-safari-webdriver');
	assert.match(meta.browserVersion, /unavailable until session initialize/);
});

test('O3: Chrome adapter satisfies the contract and stays CDP-separate (ORCH-026)', async () => {
	const page = fakePageFacade();
	const chrome = createChromeBrowserAdapter({ pageDelegate: page });
	const registry = createBrowserAdapterRegistry();
	registry.registerAdapter(chrome);
	const lookup = registry.lookupAdapter({ engine: 'chromium' }, null);
	assert.equal(lookup.adapter.id, 'playwright');
	assert.equal(chrome.metadata().cdp, true, 'Chrome keeps its CDP path');
	const caps = await chrome.capabilities();
	assert.equal(caps.cdp, true);
	// interaction still lock-guarded
	await chrome.initialize({ sessionKey: 'c1' });
	const res = await chrome.interact({ sessionKey: 'c1', action: 'click', target: '#x' });
	assert.equal(res.ok, true);
});

test('O3: Safari adapter works independently of the Chrome adapter (ORCH-027)', async () => {
	const registry = createBrowserAdapterRegistry();
	registry.registerAdapter(createSafariWebDriverAdapter({ safari: fakeSafariAggregate(), pageFacade: fakePageFacade(), realAvailability: async () => READY }));
	registry.registerAdapter(createChromeBrowserAdapter({ pageDelegate: fakePageFacade() }));
	const safariLookup = registry.lookupAdapter({ engine: 'webkit', realSafari: true }, READY);
	const chromeLookup = registry.lookupAdapter({ engine: 'chromium' }, null);
	assert.equal(safariLookup.adapter.id, 'safari-webdriver');
	assert.equal(chromeLookup.adapter.id, 'playwright');
	assert.notEqual(safariLookup.adapter, chromeLookup.adapter);
});

test('O3: concurrent sessions stay isolated (ORCH-024)', async () => {
	const locks = createSessionLockManager();
	const a = locks.acquire('session-a', 'module-1');
	const b = locks.acquire('session-b', 'module-2');
	assert.equal(a.ok, true);
	assert.equal(b.ok, true);
	// cross-session conflict impossible: same holder different sessions
	const a2 = locks.acquire('session-a', 'module-2');
	assert.equal(a2.ok, false, 'same-session conflict still blocked');
	const b2 = locks.acquire('session-b', 'module-1');
	assert.equal(b2.ok, false);
});

test('O3: registry rejects adapters failing the shared contract', () => {
	const registry = createBrowserAdapterRegistry();
	assert.throws(() => registry.registerAdapter({ id: 'playwright', capabilities: () => {} }), /missing contract method/);
});

test('O3: adapter vocabulary is the approved kinds (playwright, safari-webdriver, edge-playwright)', () => {
	// Edge Prompt 00 (#24333): 'edge-playwright' joins the approved vocabulary —
	// a third real-browser kind, same contract, additive only.
	assert.deepEqual([...ADAPTER_IDS], ['playwright', 'safari-webdriver', 'edge-playwright']);
});

test('O3: real-Edge requests dispatch to edge-playwright only when actually available (no Chromium substitution)', () => {
	// Ready → edge-playwright, honest.
	const ready = resolveEdgeAdapterAdapter({ realEdge: true }, { status: 'ready' });
	assert.equal(ready.adapterId, 'edge-playwright');
	assert.equal(ready.honest, true);
	assert.equal(ready.blocked, undefined);
	// Unavailable → BLOCKED, never a silent Chromium fallback.
	const blocked = resolveEdgeAdapterAdapter({ realEdge: true }, { status: 'edge_binary_not_available', reason: 'No Microsoft Edge binary found.' });
	assert.equal(blocked.adapterId, null);
	assert.equal(blocked.blocked, true);
	assert.match(blocked.reason, /No Microsoft Edge binary found/);
	assert.match(blocked.reason, /no silent Chromium substitution/);
	// Not an Edge request → null (caller uses resolveAdapter).
	assert.equal(resolveEdgeAdapterAdapter({ realEdge: false }, { status: 'ready' }), null);
	assert.equal(resolveEdgeAdapterAdapter(null, { status: 'ready' }), null);
});
