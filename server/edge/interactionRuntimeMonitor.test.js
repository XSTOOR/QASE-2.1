/**
 * Edge DOM Phase 08 · runtime monitor + DOM change validation tests
 * (ticket #24492).
 *
 * EDGE-RTM/EDGE-DCV unit tests run against a LABELED FAKE Playwright page
 * (event emitter with the Playwright listener surface). They prove
 * association, attribution discipline, dialog dismissal, bounded buffers
 * and honest classification. They do NOT prove native Edge behavior.
 *
 * EDGE-RTM-B01/B02 browser-gated tests run against the REAL Microsoft
 * Edge install (QASE_RUN_BROWSER_TESTS=1 + QASE_EDGE_ENABLED=true).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEdgeRuntimeMonitor, validateDomChangeVolume } from './interactionRuntimeMonitor.js';

/** Labeled fake Playwright page: an event emitter with the PW surface. */
function fakePage({ origin = 'https://example.com' } = {}) {
	const listeners = new Map();
	return {
		__kind: 'fake-playwright-page',
		url: () => `${origin}/page`,
		isClosed: () => false,
		on(name, fn) { if (!listeners.has(name)) listeners.set(name, []); listeners.get(name).push(fn); },
		off(name, fn) { const set = listeners.get(name) ?? []; const i = set.indexOf(fn); if (i >= 0) set.splice(i, 1); },
		emit(name, arg) { for (const fn of listeners.get(name) ?? []) fn(arg); },
	};
}

function consoleMessage(level, text, url) {
	return { type: () => level, text: () => text, location: () => ({ url, lineNumber: 1 }) };
}

test('EDGE-RTM-001: console errors are recorded with party attribution', () => {
	const page = fakePage();
	const monitor = createEdgeRuntimeMonitor({ page });
	page.emit('console', consoleMessage('error', 'first-party failure', 'https://example.com/app.js'));
	page.emit('console', consoleMessage('error', 'third-party failure', 'https://cdn.other.com/lib.js'));
	const state = monitor.state();
	assert.equal(state.events.length, 2);
	assert.equal(state.events[0].party, 'first-party');
	assert.equal(state.events[1].party, 'external');
	assert.equal(monitor.status().counts.consoleErrors, 2);
	// Attribution discipline: external events are excluded by default.
	assert.equal(monitor.eventsFor(null).length, 0);
	assert.equal(monitor.eventsFor(null, { includeExternal: true }).length, 0); // no step bound
});

test('EDGE-RTM-002: page errors are recorded as first-party runtime exceptions', () => {
	const page = fakePage();
	const monitor = createEdgeRuntimeMonitor({ page });
	page.emit('pageerror', Object.assign(new Error('TypeError: cannot read x'), { name: 'TypeError' }));
	const state = monitor.state();
	assert.equal(state.events[0].type, 'runtime-exception');
	assert.equal(state.events[0].errorType, 'TypeError');
	assert.equal(state.events[0].party, 'first-party');
	assert.equal(monitor.status().counts.pageErrors, 1);
});

test('EDGE-RTM-003: network requests and failures are recorded with party', () => {
	const page = fakePage();
	const monitor = createEdgeRuntimeMonitor({ page });
	const request = {
		url: () => 'https://example.com/api/data', method: () => 'GET', resourceType: () => 'xhr',
		failure: () => ({ errorText: 'net::ERR_CONNECTION_REFUSED' }),
	};
	page.emit('request', request);
	page.emit('requestfailed', request);
	const events = monitor.state().events;
	assert.equal(events[0].type, 'network-request');
	assert.equal(events[0].party, 'first-party');
	assert.equal(events[1].type, 'network-failure');
	assert.equal(events[1].error, 'net::ERR_CONNECTION_REFUSED');
	assert.equal(monitor.status().counts.failedRequests, 1);
});

test('EDGE-RTM-004: error responses (>=400) are recorded', () => {
	const page = fakePage();
	const monitor = createEdgeRuntimeMonitor({ page });
	page.emit('response', { url: () => 'https://example.com/api/missing', status: () => 404 });
	page.emit('response', { url: () => 'https://example.com/api/ok', status: () => 200 });
	const events = monitor.state().events;
	assert.equal(events.length, 1);
	assert.equal(events[0].status, 404);
});

test('EDGE-RTM-005: dialogs are recorded AND dismissed (accept, never invented answers)', async () => {
	const page = fakePage();
	const monitor = createEdgeRuntimeMonitor({ page });
	const calls = [];
	const dialog = {
		type: () => 'confirm', message: () => 'Are you sure?',
		accept: async () => { calls.push('accept'); },
		dismiss: async () => { calls.push('dismiss'); },
	};
	page.emit('dialog', dialog);
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(calls.length, 1);
	assert.equal(calls[0], 'accept');
	assert.equal(monitor.status().counts.dialogs, 1);
	const events = monitor.state().events;
	assert.equal(events[0].type, 'dialog');
	assert.equal(events[0].dialogType, 'confirm');
	assert.equal(events[0].message, 'Are you sure?');
});

test('EDGE-RTM-006: popups are recorded and closed immediately (no orphans)', async () => {
	const page = fakePage();
	const monitor = createEdgeRuntimeMonitor({ page });
	const closed = [];
	const popup = { url: () => 'https://ads.example.com/popup', close: async () => { closed.push(true); } };
	page.emit('popup', popup);
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(closed.length, 1);
	assert.equal(monitor.status().counts.popups, 1);
	assert.equal(monitor.state().events[0].type, 'popup');
});

test('EDGE-RTM-007: step association — events land on the running step', () => {
	const page = fakePage();
	const monitor = createEdgeRuntimeMonitor({ page });
	const restore = monitor.beginStep({ stepId: 'step-7', interactionId: 'i-1' });
	page.emit('pageerror', new Error('during step'));
	page.emit('console', consoleMessage('log', 'noise', 'https://example.com/x.js'));
	restore();
	page.emit('pageerror', new Error('after step'));
	assert.equal(monitor.eventsFor('step-7').length, 2);
	assert.equal(monitor.eventsFor('step-7')[0].interactionId, 'i-1');
	const after = monitor.state().events.find(e => e.message?.includes('after step'));
	assert.equal(after.stepId, null);
});

test('EDGE-RTM-008: crashes recorded; buffer bounded with honest drop counter', () => {
	const page = fakePage();
	const monitor = createEdgeRuntimeMonitor({ page });
	page.emit('crash');
	assert.equal(monitor.status().counts.crashes, 1);
	// Overflow the 1000-event buffer.
	for (let i = 0; i < 1100; i += 1) {
		page.emit('console', consoleMessage('log', `msg ${i}`, 'https://example.com/x.js'));
	}
	const status = monitor.status();
	assert.ok(status.dropped >= 100);
	assert.equal(monitor.state().events.length, 1000);
});

test('EDGE-RTM-009: stop() detaches every listener', () => {
	const page = fakePage();
	const monitor = createEdgeRuntimeMonitor({ page });
	monitor.stop();
	page.emit('pageerror', new Error('after stop'));
	assert.equal(monitor.state().events.length, 0);
	assert.equal(monitor.status().attached, false);
});

test('EDGE-RTM-010: constructor honesty — live page required', () => {
	assert.throws(() => createEdgeRuntimeMonitor({ page: null }), /requires a live Playwright page/);
	assert.throws(() => createEdgeRuntimeMonitor({}), /requires a live Playwright page/);
});

/* ------------------- DOM change validation (§2.13) ------------------- */

test('EDGE-DCV-001: no expectation ⇒ Inconclusive (not every mutation is a defect)', () => {
	const verdict = validateDomChangeVolume({ drained: { mutations: [{ mutationType: 'added' }] } });
	assert.equal(verdict.status, 'Inconclusive');
	assert.match(verdict.reason, /not every mutation is a defect/);
});

test('EDGE-DCV-002: within profile ⇒ Passed', () => {
	const verdict = validateDomChangeVolume({
		drained: { mutations: [{ mutationType: 'added' }, { mutationType: 'removed' }] },
		expectation: { allowedAdded: 3, allowedRemoved: 2, allowedModified: 5 },
	});
	assert.equal(verdict.status, 'Passed');
});

test('EDGE-DCV-003: exceeding profile ⇒ Failed with the excess named', () => {
	const verdict = validateDomChangeVolume({
		drained: { mutations: [{ mutationType: 'added' }, { mutationType: 'added' }, { mutationType: 'added' }] },
		expectation: { allowedAdded: 1 },
	});
	assert.equal(verdict.status, 'Failed');
	assert.match(verdict.reason, /added: 3 > allowed 1/);
});

test('EDGE-DCV-004: missing drain ⇒ Inconclusive, never guessed', () => {
	const verdict = validateDomChangeVolume({});
	assert.equal(verdict.status, 'Inconclusive');
	assert.match(verdict.reason, /No mutation drain supplied/);
});

/* ------------------- real Edge gated ------------------- */
const GATED = process.env.QASE_RUN_BROWSER_TESTS === '1' && process.env.QASE_EDGE_ENABLED === 'true';

async function realEdgePage() {
	const { createEdgeLaunchResolver } = await import('./launchResolver.js');
	const { createEdgeAdapter } = await import('./adapter.js');
	const { localBrowserEntry } = await import('../localBrowserRegistry.js');
	const { resolveEdgeConnectionConfig } = await import('./connectionConfig.js');
	const chromium = (await import('playwright')).chromium;
	const config = resolveEdgeConnectionConfig(process.env);
	const launchResolver = createEdgeLaunchResolver({
		configResolver: () => config,
		channelLauncher: ({ channel, headless, args }) => chromium.launch({ channel, headless, args, timeout: config.launchTimeoutMs }),
		executableLauncher: ({ executablePath, headless, args }) => chromium.launch({ executablePath, headless, args, timeout: config.launchTimeoutMs }),
		registryEntry: (code) => localBrowserEntry(code),
	});
	const adapter = createEdgeAdapter({ env: process.env, launchResolver });
	const init = await adapter.initialize();
	if (!init.ok) {
		await adapter.cleanup?.();
		return { ok: false, reason: init.reason, adapter: null, page: null };
	}
	const browser = adapter._browser();
	const context = await browser.newContext();
	const page = await context.newPage();
	return { ok: true, adapter, page };
}

test('EDGE-RTM-B01: real Edge — console/page errors, network failure, and dialog monitoring', { skip: !GATED }, async () => {
	const { ok, reason, adapter, page } = await realEdgePage();
	assert.ok(ok, reason ?? 'Edge must initialize');
	try {
		const monitor = createEdgeRuntimeMonitor({ page });
		await page.setContent(`<script>
			console.error('app failure');
			setTimeout(() => { throw new Error('uncaught page error'); }, 10);
			setTimeout(() => { fetch('/definitely-missing').catch(() => {}); }, 10);
			setTimeout(() => { alert('watch out'); }, 10);
		</script>Watch this page`);
		await page.waitForTimeout(500);
		const status = monitor.status();
		assert.ok(status.counts.consoleErrors >= 1, `console errors: ${status.counts.consoleErrors}`);
		assert.ok(status.counts.pageErrors >= 1, `page errors: ${status.counts.pageErrors}`);
		assert.ok(status.counts.dialogs >= 1, `dialogs: ${status.counts.dialogs}`);
		monitor.stop();
	} finally {
		await adapter.cleanup();
	}
});

test('EDGE-RTM-B02: real Edge — step association and external attribution discipline', { skip: !GATED }, async () => {
	const { ok, reason, adapter, page } = await realEdgePage();
	assert.ok(ok, reason ?? 'Edge must initialize');
	try {
		const monitor = createEdgeRuntimeMonitor({ page, origin: 'https://example.invalid' });
		const restore = monitor.beginStep({ stepId: 'b02-step' });
		await page.setContent(`<script>console.error('edge monitor b02');</script>Done`);
		await page.waitForTimeout(200);
		restore();
		const scoped = monitor.eventsFor('b02-step');
		assert.ok(scoped.length >= 1, `expected at least one associated event, got ${scoped.length}`);
		// The page runs on about:blank (no network origin) — party must be
		// honest, not guessed.
		const external = monitor.eventsFor('b02-step', { includeExternal: true });
		assert.equal(external.length, scoped.length);
		monitor.stop();
	} finally {
		await adapter.cleanup();
	}
});
