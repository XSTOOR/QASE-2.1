/**
 * Unit tests for Phase 8.3 SPA navigation + soft-navigation detection.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { SPA_SCRIPT, installSpaWatch, readSpaWatch, createSpaMonitor } from './spa.js';
import { mainContentFingerprint, contentSimilarity, evaluateSoftNavigation, DEFAULT_ROUTE_CONTENT_OPTIONS } from './routeContent.js';

test('SPA_SCRIPT is self-contained, __qase-prefixed, guards double install', () => {
	assert.ok(!/\bimport\s*\(/.test(SPA_SCRIPT));
	assert.ok(!/\brequire\s*\(/.test(SPA_SCRIPT));
	assert.ok(!/\bfetch\s*\(/.test(SPA_SCRIPT));
	assert.match(SPA_SCRIPT, /window\.__qaseSpaWatch/);
	assert.match(SPA_SCRIPT, /already:\s*true/);
	assert.match(SPA_SCRIPT, /pushState/);
	assert.match(SPA_SCRIPT, /replaceState/);
	assert.match(SPA_SCRIPT, /popstate/);
	assert.match(SPA_SCRIPT, /hashchange/);
	new Function(SPA_SCRIPT);
});

test('SPA_SCRIPT never modifies the DOM it observes', () => {
	assert.ok(!/\.innerHTML\s*=/.test(SPA_SCRIPT));
	assert.ok(!/\.appendChild\s*\(/.test(SPA_SCRIPT));
	assert.ok(!/document\.write/.test(SPA_SCRIPT));
});

// ---- spa monitor (Node side) ----

function stubPage({ entries = [], documentKey = 'https://x.test/a|100', currentUrl = 'https://x.test/a' } = {}) {
	return {
		evaluate: async (fn) => {
			if (typeof fn !== 'function') return fn;
			return (new Function('window', `return (${fn.toString()})()`))({ __qaseSpaWatch: { read: () => ({ entries, documentKey, currentUrl }) } });
		},
	};
}

test('monitor classifies pushState with stable document key as spa-navigation', async () => {
	const navigations = [];
	const monitor = createSpaMonitor({
		page: stubPage({ entries: [{ signal: 'pushState', from: 'https://x.test/a', to: 'https://x.test/b', timestamp: 1000, documentKeyAtSignal: 'https://x.test/a|100', urlBeforeSignal: 'https://x.test/a' }] }),
		session: { runId: 'r1' },
		onNavigation: r => navigations.push(r),
	});
	const result = await monitor.drain();
	assert.equal(result.status, 'completed');
	assert.equal(result.navigations.length, 1);
	assert.equal(result.navigations[0].kind, 'spa-navigation');
	assert.equal(result.navigations[0].runId, 'r1');
	assert.equal(navigations.length, 1, 'onNavigation callback fired');
	assert.equal(result.navigations[0].from, 'https://x.test/a');
	assert.equal(result.navigations[0].to, 'https://x.test/b');
});

test('monitor classifies popstate and hashchange with their own kinds', async () => {
	const monitor = createSpaMonitor({
		page: stubPage({ entries: [
			{ signal: 'popstate', from: 'https://x.test/b', to: 'https://x.test/a', timestamp: 1000, documentKeyAtSignal: 'https://x.test/a|100', urlBeforeSignal: 'https://x.test/b' },
			{ signal: 'hashchange', from: 'https://x.test/a', to: 'https://x.test/a#x', timestamp: 1100, documentKeyAtSignal: 'https://x.test/a|100', urlBeforeSignal: 'https://x.test/a' },
		] }),
	});
	const result = await monitor.drain();
	assert.equal(result.navigations.length, 2);
	assert.equal(result.navigations[0].kind, 'spa-navigation', 'popstate → spa-navigation (history walk)');
	assert.equal(result.navigations[0].signal, 'popstate');
	assert.equal(result.navigations[1].kind, 'hashchange');
});

test('monitor classifies replaceState as url-update, not navigation', async () => {
	const monitor = createSpaMonitor({
		page: stubPage({ entries: [{ signal: 'replaceState', from: 'https://x.test/a', to: 'https://x.test/a?page=2', timestamp: 1000, documentKeyAtSignal: 'https://x.test/a|100', urlBeforeSignal: 'https://x.test/a' }] }),
	});
	const result = await monitor.drain();
	assert.equal(result.navigations[0].kind, 'url-update');
});

test('monitor detects document-key change → document-navigation, never SPA', async () => {
	const monitor = createSpaMonitor({
		// Entry recorded on the OLD document; the watch now reports a NEW
		// document key (full reload happened between signal and drain).
		page: stubPage({
			entries: [{ signal: 'pushState', from: 'https://x.test/a', to: 'https://x.test/b', timestamp: 1000, documentKeyAtSignal: 'https://x.test/OLD|100', urlBeforeSignal: 'https://x.test/a' }],
			documentKey: 'https://x.test/NEW|220',
		}),
	});
	const result = await monitor.drain();
	assert.equal(result.navigations[0].kind, 'document-navigation');
});

test('monitor dedups identical signals within the 50ms idempotency window', async () => {
	const entries = [
		{ signal: 'pushState', from: 'a', to: 'b', timestamp: 1000, documentKeyAtSignal: 'k|1', urlBeforeSignal: 'a' },
		{ signal: 'pushState', from: 'a', to: 'b', timestamp: 1010, documentKeyAtSignal: 'k|1', urlBeforeSignal: 'a' },
		{ signal: 'pushState', from: 'a', to: 'b', timestamp: 5000, documentKeyAtSignal: 'k|1', urlBeforeSignal: 'a' },
	];
	const monitor = createSpaMonitor({ page: stubPage({ entries }) });
	const result = await monitor.drain();
	assert.equal(result.navigations.length, 2, 'same-window duplicates collapse; later one kept');
});

test('monitor: no watch installed → skipped; read throws → failed; disposed → skipped', async () => {
	// No __qaseSpaWatch key on the stubbed window → read() returns null.
	const missing = createSpaMonitor({ page: { evaluate: async fn => (typeof fn === 'function' ? (new Function('window', `return (${fn.toString()})()`))({}) : fn) } });
	assert.equal((await missing.drain()).status, 'skipped');
	const throwing = createSpaMonitor({ page: { evaluate: async () => { throw new Error('browser gone'); } } });
	assert.equal((await throwing.drain()).status, 'failed');
	const disposed = createSpaMonitor({ page: stubPage() });
	disposed.dispose();
	assert.equal((await disposed.drain()).status, 'skipped');
});

test('onNavigation callback failure never breaks the drain', async () => {
	const monitor = createSpaMonitor({
		page: stubPage({ entries: [{ signal: 'pushState', from: 'a', to: 'b', timestamp: 1000, documentKeyAtSignal: 'k|1', urlBeforeSignal: 'a' }] }),
		onNavigation: () => { throw new Error('callback bug'); },
	});
	const result = await monitor.drain();
	assert.equal(result.status, 'completed');
	assert.equal(result.navigations.length, 1);
});

// ---- routeContent (soft navigation) ----

test('contentSimilarity basics: identical, disjoint, partial', () => {
	assert.equal(contentSimilarity('a b c', 'a b c'), 1);
	assert.equal(contentSimilarity('a b c', 'x y z'), 0);
	const s = contentSimilarity('a b c d e', 'a b c f g');
	assert.ok(s > 0 && s < 1, `partial similarity (got ${s})`);
});

test('mainContentFingerprint normalizes whitespace and caps length', () => {
	assert.equal(mainContentFingerprint('  hello \n\n world  '), 'hello world');
	const long = mainContentFingerprint('x '.repeat(5000));
	assert.equal(long.length <= DEFAULT_ROUTE_CONTENT_OPTIONS.maxFingerprintLength, true);
});

test('soft navigation: >25% content change with same URL + same document → soft-navigation', () => {
	const verdict = evaluateSoftNavigation({
		beforeText: 'Products catalog list of all items',
		afterText: 'Account settings profile password security preferences',
		urlBefore: 'https://x.test/app',
		urlAfter: 'https://x.test/app',
		documentKeyBefore: 'k|1',
		documentKeyAfter: 'k|1',
	});
	assert.equal(verdict.isSoftNavigation, true);
	assert.equal(verdict.kind, 'soft-navigation');
	assert.ok(verdict.changedRatio >= 0.25);
});

test('below threshold → honest content-update, never inflated', () => {
	const verdict = evaluateSoftNavigation({
		beforeText: 'Products catalog list of all items for sale',
		afterText: 'Products catalog list of all items for sale today',
		urlBefore: 'https://x.test/app',
		urlAfter: 'https://x.test/app',
		documentKeyBefore: 'k|1',
		documentKeyAfter: 'k|1',
	});
	assert.equal(verdict.isSoftNavigation, false);
	assert.equal(verdict.kind, 'content-update');
	assert.match(verdict.reason, /below the 25% threshold/);
});

test('URL change or document change disqualify soft navigation', () => {
	const urlChanged = evaluateSoftNavigation({ beforeText: 'a b c', afterText: 'x y z', urlBefore: 'u1', urlAfter: 'u2', documentKeyBefore: 'k', documentKeyAfter: 'k' });
	assert.equal(urlChanged.kind, 'url-present');
	const docChanged = evaluateSoftNavigation({ beforeText: 'a b c', afterText: 'x y z', urlBefore: 'u', urlAfter: 'u', documentKeyBefore: 'k1', documentKeyAfter: 'k2' });
	assert.equal(docChanged.kind, 'document-navigation');
});

test('custom threshold respected', () => {
	const options = { threshold: 0.9 };
	const verdict = evaluateSoftNavigation({
		beforeText: 'a b c', afterText: 'a b c d', urlBefore: 'u', urlAfter: 'u', documentKeyBefore: 'k', documentKeyAfter: 'k', options,
	});
	assert.equal(verdict.isSoftNavigation, false, '10% change vs 90% threshold → content update');
});
