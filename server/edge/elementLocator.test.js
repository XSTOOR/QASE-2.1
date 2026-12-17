/**
 * Edge DOM Phase 08 · element locator tests (ticket #24490).
 *
 * EDGE-ELE-001..008 unit tests run against a LABELED FAKE Playwright page
 * (fake locators with canned counts/states) — they prove the server-side
 * ladder, ambiguity, honesty and stale logic. They do NOT prove native
 * Edge behavior.
 *
 * EDGE-ELE-B01/B02 browser-gated tests run against the REAL Microsoft
 * Edge install (QASE_RUN_BROWSER_TESTS=1 + QASE_EDGE_ENABLED=true) via
 * the same wired resolver as layer.js. If Edge is unavailable the gated
 * tests report BLOCKED honestly — never a substituted Chromium.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEdgeElementLocator } from './elementLocator.js';
import { EDGE_LOCATOR_LADDER, EDGE_LOCATOR_STRATEGIES } from './elementStrategies.js';

/** Labeled fake: a minimal Playwright-page-shaped object. */
function fakePage({ counts = {}, states = {} } = {}) {
	const described = [];
	return {
		__kind: 'fake-playwright-page',
		locators: [],
		getByRole(role, opts) { return makeLocator('role', { role, ...opts }); },
		getByLabel(text) { return makeLocator('label', text); },
		getByPlaceholder(text) { return makeLocator('placeholder', text); },
		getByText(text) { return makeLocator('text', text); },
		locator(selector) {
			if (selector.startsWith('xpath=')) return makeLocator('xpath', selector.slice(6));
			return makeLocator('css', selector);
		},
		frame() { return null; },
		frames() { return []; },
	};
	function makeLocator(strategy, value) {
		const key = strategy + '|' + (typeof value === 'object' ? JSON.stringify(value) : value);
		const count = counts[key] ?? counts['*'] ?? 0;
		const locator = {
			__kind: 'fake-locator', strategy, value, key,
			count: async () => count,
			nth: (index) => ({
				evaluateHandle: async () => makeHandle(strategy, value, index),
			}),
		};
		return locator;
	}
	function makeHandle(strategy, value, index) {
		const key = strategy + '|' + index;
		const state = states[key] ?? states['*'];
		return {
			evaluate: async (fn) => {
				// Simulate the in-page describe over a fake element node.
				const el = state?.node ?? { tagName: 'BUTTON', id: 'btn-' + index, className: '', getAttribute: () => null, textContent: 'Submit', disabled: false, readOnly: false, isContentEditable: false };
				if (state?.error) throw new Error(state.error);
				// Evaluate the function the service passed, with `el` bound
				// as its argument, using the same helper shims the real
				// script defines internally — here we simply return the
				// object the real script would produce from `el`.
				return state?.described ?? {
					attached: true, stale: false,
					tagName: el.tagName.toLowerCase(),
					id: el.id || null,
					classes: null, name: null, accessibleName: el.textContent?.trim()?.slice(0, 120) ?? null,
					role: null, type: null,
					rect: { x: 0, y: 0, width: 40, height: 20 },
					visible: true, disabled: false, readOnly: false, editable: false,
				};
			},
			dispose: async () => {},
		};
	}
}

test('EDGE-ELE-001: resolves via the ladder — accessible role+name first', async () => {
	const page = fakePage({ counts: { 'role|{"role":"button","name":"Submit"}': 1 }, states: { '*': {} } });
	const locator = createEdgeElementLocator({ page });
	const result = await locator.resolve({ role: 'button', name: 'Submit' });
	assert.equal(result.ok, true);
	assert.equal(result.status, 'resolved');
	assert.equal(result.strategy, 'role');
	assert.equal(result.count, 1);
	assert.ok(result.element && result.element.attached);
});

test('EDGE-ELE-002: ladder order falls through when the primary strategy misses', async () => {
	// role misses (count 0), id resolves uniquely.
	const page = fakePage({
		counts: {
			'role|{"role":"button","name":"Submit"}': 0,
			'css|#submit': 1,
		},
		states: { '*': {} },
	});
	const locator = createEdgeElementLocator({ page });
	const result = await locator.resolve({ role: 'button', name: 'Submit', id: 'submit' });
	assert.equal(result.status, 'resolved');
	assert.equal(result.strategy, 'id');
	assert.ok(result.tried.some(t => t.strategy === 'role' && t.outcome === 'no-match'));
});

test('EDGE-ELE-003: duplicate matches are AMBIGUOUS — never an auto-pick', async () => {
	const page = fakePage({ counts: { 'text|Submit': 3 }, states: { '*': {} } });
	const locator = createEdgeElementLocator({ page });
	const result = await locator.resolve({ text: 'Submit' });
	assert.equal(result.status, 'ambiguous');
	assert.equal(result.ok, false);
	assert.equal(result.count, 3);
	assert.match(result.reason, /ambiguous/);
	assert.match(result.reason, /no element was picked/);
});

test('EDGE-ELE-004: ambiguity recorded, unique fallback wins (honest trail)', async () => {
	// label (ladder rank 2) is ambiguous; css (rank 6) resolves uniquely.
	// The higher-ranked ambiguous candidate is tried first, recorded, and
	// the unique lower-ranked fallback wins — trail shows both.
	const page = fakePage({
		counts: {
			'label|Submit': 2,
			'css|#login-submit': 1,
		},
		states: { '*': {} },
	});
	const locator = createEdgeElementLocator({ page });
	const result = await locator.resolve({ label: 'Submit', css: '#login-submit' });
	assert.equal(result.status, 'resolved');
	assert.equal(result.strategy, 'css');
	assert.ok(result.tried.some(t => t.outcome === 'ambiguous(2)'));
});

test('EDGE-ELE-005: not-found lists every tried strategy honestly', async () => {
	const page = fakePage({ counts: { '*': 0 } });
	const locator = createEdgeElementLocator({ page });
	const result = await locator.resolve({ id: 'missing', css: '.gone' });
	assert.equal(result.status, 'not-found');
	assert.ok(result.tried.length >= 2);
	assert.match(result.reason, /No element matched/);
});

test('EDGE-ELE-006: matched-but-stale is skipped, not returned as resolved', async () => {
	const page = fakePage({ counts: { 'css|#flaky': 1 }, states: { '*': { described: { attached: false, stale: true } } } });
	const locator = createEdgeElementLocator({ page });
	const result = await locator.resolve({ css: '#flaky' });
	assert.notEqual(result.status, 'resolved');
	assert.ok(result.tried.some(t => t.outcome === 'matched-but-stale'));
});

test('EDGE-ELE-007: revalidate reports fresh for a still-attached element', async () => {
	const page = fakePage({ counts: { 'css|#submit': 1 }, states: { '*': {} } });
	const locator = createEdgeElementLocator({ page });
	const resolved = await locator.resolve({ css: '#submit' });
	const fresh = await locator.revalidate(resolved);
	assert.equal(fresh.status, 'fresh');
	assert.ok(fresh.element.attached);
});

test('EDGE-ELE-007b: revalidate reports stale when the element is gone', async () => {
	const page = fakePage({ counts: { 'css/#submit': 1, 'css|#submit': 1 }, states: { '*': {} } });
	const locator = createEdgeElementLocator({ page });
	const resolved = await locator.resolve({ css: '#submit' });
	// Element removed from the page after resolution.
	page.__remove = true;
	const counts = { 'css|#submit': 0 };
	const page2 = fakePage({ counts, states: { '*': {} } });
	const locator2 = createEdgeElementLocator({ page: page2 });
	const stale = await locator2.revalidate(resolved);
	assert.equal(stale.status, 'stale');
	assert.match(stale.reason, /no longer uniquely attached/);
});

test('EDGE-ELE-008: missing/invalid definitions are blocked, not guessed', async () => {
	const page = fakePage({ counts: { '*': 0 } });
	const locator = createEdgeElementLocator({ page });
	const empty = await locator.resolve(null);
	assert.equal(empty.status, 'page-failed');
	const noDescriptors = await locator.resolve({ context: 'document' });
	assert.equal(noDescriptors.status, 'blocked');
	assert.match(noDescriptors.reason, /No usable locator descriptor/);
});

test('EDGE-ELE-009: ladder vocabulary and order match the required priority', () => {
	assert.deepEqual([...EDGE_LOCATOR_LADDER], ['role', 'label', 'placeholder', 'test-id', 'id', 'css', 'text', 'xpath']);
	for (const strategy of EDGE_LOCATOR_LADDER) {
		assert.ok(EDGE_LOCATOR_STRATEGIES.includes(strategy), `ladder strategy ${strategy} missing from vocabulary`);
	}
});

test('EDGE-ELE-010: service requires a live page — constructor honesty', () => {
	assert.throws(() => createEdgeElementLocator({ page: null }), /requires a live Playwright page/);
	assert.throws(() => createEdgeElementLocator({}), /requires a live Playwright page/);
});

/* ------------------------------------------------------------------ */
/* Real-Edge gated tests — never a substituted browser.               */
/* ------------------------------------------------------------------ */
const GATED = process.env.QASE_RUN_BROWSER_TESTS === '1' && process.env.QASE_EDGE_ENABLED === 'true';

async function realEdgeBrowser() {
	const { createEdgeLaunchResolver } = await import('./launchResolver.js');
	const { createEdgeAdapter } = await import('./adapter.js');
	const { localBrowserEntry } = await import('../localBrowserRegistry.js');
	const { resolveEdgeConnectionConfig } = await import('./connectionConfig.js');
	const chromium = (await import('playwright')).chromium;
	const config = resolveEdgeConnectionConfig(process.env);
	const launchResolver = createEdgeLaunchResolver({
		configResolver: () => resolveEdgeConnectionConfig(process.env),
		channelLauncher: ({ channel, headless, args }) => chromium.launch({ channel, headless, args, timeout: config.launchTimeoutMs }),
		executableLauncher: ({ executablePath, headless, args }) => chromium.launch({ executablePath, headless, args, timeout: config.launchTimeoutMs }),
		registryEntry: (code) => localBrowserEntry(code),
	});
	const adapter = createEdgeAdapter({ env: process.env, launchResolver });
	const init = await adapter.initialize();
	if (!init.ok) {
		await adapter.cleanup?.();
		return { ok: false, reason: init.reason ?? 'Edge initialization failed', adapter: null, browser: null };
	}
	return { ok: true, adapter, browser: adapter._browser() };
}

test('EDGE-ELE-B01: real Edge — ladder resolution, ambiguity, fallback', { skip: !GATED }, async () => {
	const { ok, reason, adapter, browser } = await realEdgeBrowser();
	assert.ok(ok, reason ?? 'Edge must initialize');
	try {
		const page = await browser.newPage();
		await page.setContent(`<button id="submit">Submit</button><button id="other">Submit</button><button id="cancel">Cancel</button>`);
		const locator = createEdgeElementLocator({ page });
		const unique = await locator.resolve({ css: '#submit' });
		assert.equal(unique.status, 'resolved');
		assert.equal(unique.element.tagName, 'button');
		assert.equal(unique.element.id, 'submit');
		const ambiguous = await locator.resolve({ text: 'Submit' });
		assert.equal(ambiguous.status, 'ambiguous');
		assert.equal(ambiguous.count, 2);
		assert.match(ambiguous.reason, /no element was picked/);
		const missing = await locator.resolve({ css: '#nope' });
		assert.equal(missing.status, 'not-found');
	} finally {
		await adapter.cleanup();
	}
});

test('EDGE-ELE-B02: real Edge — role/label strategies and state probing', { skip: !GATED }, async () => {
	const { ok, reason, adapter, browser } = await realEdgeBrowser();
	assert.ok(ok, reason ?? 'Edge must initialize');
	try {
		const page = await browser.newPage();
		await page.setContent(`<label for="email">Email address</label><input id="email" name="email" placeholder="you@example.com" type="text"><button aria-label="Sign in now">Go</button>`);
		const locator = createEdgeElementLocator({ page });
		const byRole = await locator.resolve({ role: 'button', name: 'Sign in now' });
		assert.equal(byRole.status, 'resolved');
		assert.equal(byRole.strategy, 'role');
		assert.equal(byRole.element.accessibleName, 'Sign in now');
		const byLabel = await locator.resolve({ label: 'Email address' });
		assert.equal(byLabel.status, 'resolved');
		assert.equal(byLabel.strategy, 'label');
		assert.equal(byLabel.element.tagName, 'input');
		assert.equal(byLabel.element.editable, true);
		const fresh = await locator.revalidate(byLabel);
		assert.equal(fresh.status, 'fresh');
	} finally {
		await adapter.cleanup();
	}
});
