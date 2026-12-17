/**
 * Safari DOM Phase 04 — Navigation monitoring + dynamic change detection
 * tests (#23655). LABELED FAKES only; live Safari validation deferred
 * (deviation authorized 2026-12-08).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createNavigationMonitor, NAVIGATION_EVENT } from './navigationMonitor.js';
import {
	collectChanges, createChangeLedger, diffShadowAndFrameChanges,
	CHANGE_KIND, SAFARI_DYNAMIC_OBSERVER_SCRIPT
} from './dynamicMonitor.js';

function urlSampler(sequence) {
	const queue = [...sequence];
	return async () => {
		const next = queue.length > 1 ? queue.shift() : queue[0];
		return next ?? null;
	};
}

test('navigation monitor captures the initial URL (NV-001 baseline)', async () => {
	const monitor = createNavigationMonitor({ getUrl: urlSampler(['https://a.test/one']) });
	const event = await monitor.observe();
	assert.equal(event.event, NAVIGATION_EVENT.INITIAL);
	assert.equal(event.url, 'https://a.test/one');
	const summary = monitor.summary();
	assert.equal(summary.initialUrl, 'https://a.test/one');
	assert.equal(summary.finalUrl, 'https://a.test/one');
});

test('URL change recorded with same-origin classification (NV-001)', async () => {
	const monitor = createNavigationMonitor({ getUrl: urlSampler(['https://a.test/one', 'https://a.test/two']) });
	await monitor.observe();
	const event = await monitor.observe();
	assert.equal(event.event, NAVIGATION_EVENT.URL_CHANGE);
	assert.equal(event.navigationKind, NAVIGATION_EVENT.SAME_ORIGIN_NAVIGATION);
	assert.equal(event.previousUrl, 'https://a.test/one');
	assert.equal(event.url, 'https://a.test/two');
	assert.ok(event.at, 'timestamp present');
});

test('cross-origin navigation classified (NV-001)', async () => {
	const monitor = createNavigationMonitor({ getUrl: urlSampler(['https://a.test/one', 'https://other.net/two']) });
	await monitor.observe();
	const event = await monitor.observe();
	assert.equal(event.navigationKind, NAVIGATION_EVENT.CROSS_ORIGIN_NAVIGATION);
});

test('page reload detected via document state at an unchanged URL (NV-002)', async () => {
	// Simulate: first observation establishes the URL; a later observation
	// reports the same URL but a reloaded document.
	const state = { reloaded: false };
	const monitor = createNavigationMonitor({
		getUrl: async () => 'https://a.test/one',
		getDocumentState: async () => state
	});
	await monitor.observe();
	state.reloaded = true;
	const event = await monitor.observe();
	assert.equal(event.event, NAVIGATION_EVENT.RELOAD);
	assert.equal(event.generation, 1, 'reload advanced the generation');
});

test('back navigation inferred from URL-sequence shape', async () => {
	const monitor = createNavigationMonitor({ getUrl: urlSampler(['https://a.test/one', 'https://a.test/two', 'https://a.test/one']) });
	await monitor.observe(); // initial: /one
	await monitor.observe(); // → /two
	const event = await monitor.observe(); // → /one (back)
	assert.equal(event.event, NAVIGATION_EVENT.BACK);
});

test('unexpected redirect detected: intended ≠ final (NV-003)', async () => {
	const monitor = createNavigationMonitor({ getUrl: urlSampler(['https://a.test/start', 'https://ads.example/redirected']) });
	await monitor.observe();
	await monitor.observe();
	const redirect = monitor.detectUnexpectedRedirect('https://a.test/intended');
	assert.equal(redirect.event, NAVIGATION_EVENT.UNEXPECTED_REDIRECT);
	assert.equal(redirect.intendedUrl, 'https://a.test/intended');
	assert.equal(redirect.finalUrl, 'https://ads.example/redirected');
	assert.ok(redirect.navigationKind, 'redirect classified');
});

test('navigation timeout recorded when the URL never settles (NV-004 adjacent)', async () => {
	const monitor = createNavigationMonitor({ getUrl: urlSampler(['https://a.test/one']) });
	await monitor.observe();
	const result = await monitor.expectNavigation('https://a.test/never', { timeoutMs: 60 });
	assert.equal(result.completed, false);
	assert.ok(result.timeout);
	const events = monitor.summary().events;
	assert.ok(events.some(e => e.event === NAVIGATION_EVENT.TIMEOUT));
});

test('expectNavigation completes when the target URL arrives', async () => {
	let calls = 0;
	const urls = ['https://a.test/start', 'https://a.test/target'];
	const monitor = createNavigationMonitor({
		getUrl: async () => { calls += 1; return urls[Math.min(1, Math.floor(calls / 2))]; }
	});
	await monitor.observe();
	const result = await monitor.expectNavigation('https://a.test/target', { timeoutMs: 2000 });
	assert.equal(result.completed, true);
});

test('URL sampling failure is an honest failed-navigation record, never a throw', async () => {
	const monitor = createNavigationMonitor({ getUrl: async () => { throw new Error('webdriver endpoint gone'); } });
	const event = await monitor.observe();
	assert.equal(event, null, 'no navigation event fabricated');
	const failure = monitor.summary().events.find(e => e.event === NAVIGATION_EVENT.FAILED_NAVIGATION);
	assert.ok(failure, 'failure recorded in history');
	assert.match(failure.reason, /URL sampling failed/);
});

test('navigation monitor documents WebDriver blind spots in every summary', () => {
	const monitor = createNavigationMonitor({ getUrl: async () => 'https://a.test/' });
	const summary = monitor.summary();
	assert.ok(summary.limitations.some(l => /no navigation events/i.test(l)), 'no-events limitation documented');
	assert.ok(summary.limitations.some(l => /redirect hops/i.test(l)), 'redirect-hops limitation documented');
});

test('navigation mid-inspection advances generation via the onNavigation callback', async () => {
	const generations = [];
	const monitor = createNavigationMonitor({
		getUrl: urlSampler(['https://a.test/one', 'https://a.test/two']),
		onNavigation: reason => generations.push(reason)
	});
	await monitor.observe();
	await monitor.observe();
	assert.deepEqual(generations, ['navigation']);
	assert.equal(monitor.generation, 1);
});

test('navigation monitor requires a getUrl sampler', () => {
	assert.throws(() => createNavigationMonitor({}), /getUrl/);
});

test('observer script is self-contained, read-only, bounded', () => {
	// Phase 14 #24100: the script is a trusted-probe marked String object —
	// coerce for regex assertions.
	const SCRIPT = String(SAFARI_DYNAMIC_OBSERVER_SCRIPT);
	assert.match(SCRIPT, /MutationObserver/);
	assert.match(SCRIPT, /new Date\(\)\.toISOString/);
	// Bounded buffer guard present.
	assert.match(SCRIPT, /buffer\.length >= cap/);
	// No network/DOM mutation calls — observation only.
	assert.equal(/fetch\(|XMLHttpRequest|document\.write|\.remove\(\)/.test(SCRIPT), false);
});

test('collectChanges dedupes identical mutations within the window', () => {
	const pageResult = {
		ok: true,
		value: {
			events: [
				{ kind: 'iframe-added', detail: { tag: 'IFRAME', id: 'f1' }, at: '2026-12-08T19:00:00.000Z' },
				{ kind: 'iframe-added', detail: { tag: 'IFRAME', id: 'f1' }, at: '2026-12-08T19:00:00.010Z' },
				{ kind: 'attribute-changed', detail: { tag: 'DIV', attribute: 'class' }, at: '2026-12-08T19:00:00.000Z' }
			]
		}
	};
	const batch = collectChanges(pageResult, { collectedAt: '2026-12-08T19:00:00.000Z' });
	assert.equal(batch.events.length, 2, 'duplicate dropped');
	assert.equal(batch.ok, true);
	assert.ok(batch.events.every(e => e.collectedAt), 'collection timestamp on every event');
});

test('collectChanges: observer failure propagates honestly', () => {
	const batch = collectChanges({ ok: false, status: 'connection_failed', reason: 'endpoint dead' });
	assert.equal(batch.ok, false);
	assert.equal(batch.status, 'connection_failed');
	assert.deepEqual(batch.events, []);
});

test('change ledger keeps bounded events with per-kind counts', () => {
	const ledger = createChangeLedger({ maxEvents: 3 });
	ledger.append([{ kind: CHANGE_KIND.IFRAME_ADDED, at: 't1' }, { kind: CHANGE_KIND.ELEMENT_ADDED, at: 't1' }]);
	ledger.append([{ kind: CHANGE_KIND.IFRAME_REMOVED, at: 't2' }]);
	ledger.append([{ kind: CHANGE_KIND.TEXT_CHANGED, at: 't3' }]);
	const summary = ledger.summary();
	assert.equal(summary.eventCount, 3);
	assert.equal(summary.droppedDuplicates, 1, 'overflow counted, never silent');
	assert.equal(summary.counts[CHANGE_KIND.IFRAME_ADDED], 1);
});

test('diffShadowAndFrameChanges: new shadow hosts, removed hosts, frame events (DY-001..003)', () => {
	const previous = {
		shadowHosts: [{ hostElementId: 'h1', tagName: 'x-a' }],
		frameChanges: []
	};
	const current = {
		shadowHosts: [
			{ hostElementId: 'h1', tagName: 'x-a' },
			{ hostElementId: 'h2', tagName: 'x-new', firstSeenAt: '2026-12-08T19:00:00Z' }
		],
		frameChanges: [
			{ event: 'added', frameId: 'safari-frame-2', at: '2026-12-08T19:00:01Z' },
			{ event: 'removed', frameId: 'safari-frame-1', at: '2026-12-08T19:00:02Z' },
			{ event: 'src-changed', frameId: 'safari-frame-3', at: '2026-12-08T19:00:03Z' }
		]
	};
	const changes = diffShadowAndFrameChanges(previous, current);
	const kinds = changes.map(c => c.kind);
	assert.ok(kinds.includes(CHANGE_KIND.SHADOW_HOST_ADDED));
	assert.ok(kinds.includes(CHANGE_KIND.IFRAME_ADDED));
	assert.ok(kinds.includes(CHANGE_KIND.IFRAME_REMOVED));
	assert.ok(kinds.includes(CHANGE_KIND.IFRAME_SRC_CHANGED));
	assert.equal(kinds.includes(CHANGE_KIND.SHADOW_HOST_REMOVED), false, 'h1 still present');
});
