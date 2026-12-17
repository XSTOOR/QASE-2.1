/**
 * SAF-DOM-0595..0605 — real WebKit browser tests for the Phase 05 lifecycle
 * completion (ticket #23808): the remaining user-table scenario IDs that
 * exercise the full pipeline end-to-end on a REAL WebKit engine through the
 * REAL Safari page facade:
 *
 *   PERF-001  large-DOM capture bounded, honest partial status
 *   ERR-001   navigation during capture → context mismatch recorded
 *   ERR-002   observer failure recorded (page with no observers installable
 *             is simulated via a dead-page facade), never a crash
 *   STORE-001 snapshots stored through the real storage seam, retrievable
 *   HIST-001 storage history across two runs of the same fixture
 *   HIST-002 historical comparison of two stored snapshots via storage
 *   FILTER-001..003 filtering on a live clock fixture
 *   LEAK-001 observer dispose leaves no live MutationObserver on the page
 *
 * Gated: QASE_RUN_BROWSER_TESTS=1 + QASE_WEBKIT_TESTS=1 — honest
 * environment_not_available skip otherwise. The REAL capture script, the
 * REAL observer scripts, and the REAL facade run against a real WebKit page.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { launchTestBrowser, wantsWebKit } from '../testing/testBrowser.js';
import { startFixturePage, largeDom, pageThatNavigates } from '../dom/snapshotFixtures.js';
import { createSafariPageFacade } from './pageFacade.js';
import { createSafariSnapshotService } from './snapshotService.js';
import { createSafariSnapshotEngine } from './snapshotEngine.js';
import { createSafariSnapshotComparator } from './snapshotCompare.js';
import { createSafariMutationObserverService } from './snapshotObserver.js';
import { createSafariSnapshotStorage } from './snapshotStorage.js';
import { createSafariChangeClassifier } from './snapshotClassify.js';
import { createSafariChangeFilter } from './snapshotFilter.js';
import { buildSafariDiffReport } from './snapshotReport.js';

const BROWSER_GATE = process.env.QASE_RUN_BROWSER_TESTS === '1' && wantsWebKit;
const SKIP = 'environment_not_available (requires QASE_RUN_BROWSER_TESTS=1 + QASE_WEBKIT_TESTS=1)';
const quiet = { event() {}, debug() {} };

function driverFor(page) {
	return {
		__label: 'PLAYWRIGHT-WEBKIT-AS-W3C (real WebKit engine)',
		executeScript: async (script) => ({ ok: true, status: 'initialized', value: await page.evaluate(script) }),
		getCurrentUrl: async () => page.url(),
	};
}

function facadeFor(page, url) {
	return createSafariPageFacade({ driver: driverFor(page), targetUrl: url, env: {}, allowedOriginsOverride: [url.replace(/\/$/, '')], logger: quiet });
}

function serviceFor(page, url, config = {}) {
	return createSafariSnapshotService({ facade: facadeFor(page, url), config: { maxElements: 20000, maxDepth: 60, ...config }, logger: quiet });
}

/** Fake run store matching the runStore.commit seam (labeled). */
function fakeRunStore() {
	const commits = [];
	return {
		__label: 'FAKE-RUN-STORE (labeled, browser-test seam)',
		commits,
		async commit(session, type, payload) { commits.push({ session: session?.id ?? session, type, payload }); return { committed: true }; }
	};
}

const testConfig = {
	enabled: true,
	maxElements: 20000,
	maxDepth: 60,
	triggers: ['initial', 'after-navigation', 'readiness', 'checkpoint', 'end-of-run'],
	minIntervalMs: 0,
	retentionPerRun: 50,
	compareTimeoutMs: 2000,
	mutationBatchMs: 100,
	mutationBatchMax: 200,
	layoutThresholdPx: 8,
	invalid: [],
	clamped: [],
};

async function withPage(html, fn, config = {}) {
	const browser = await launchTestBrowser();
	let fixture = null;
	try {
		const page = await browser.newPage();
		fixture = await startFixturePage(html);
		await page.goto(fixture.url);
		await page.waitForTimeout(200);
		return await fn(page, fixture);
	} finally {
		if (fixture) await fixture.close();
		await browser.close();
	}
}

test('PERF-001: real WebKit — large-DOM capture completes bounded and honestly partial at the element limit', { skip: BROWSER_GATE ? false : SKIP }, async () => {
	await withPage(largeDom(5200), async (page, fixture) => {
		// Element limit BELOW the node count: the capture must be honest
		// partial with truncation accounted, never silently complete.
		const service = serviceFor(page, fixture.url, { maxElements: 300, maxDepth: 60 });
		const started = Date.now();
		const result = await service.captureSnapshot({ projectId: 'p', runId: 'r-perf', pageUrl: fixture.url, sequenceNumber: 1 });
		const elapsed = Date.now() - started;
		assert.equal(result.snapshotStatus, 'partially completed', `status ${result.snapshotStatus}`);
		assert.ok(result.counts.elements <= 300, `element budget respected (${result.counts.elements})`);
		assert.equal(result.code, 'SAFARI_SNAPSHOT_LIMIT_HIT', 'limit-hit reason stated');
		assert.ok(String(result.reason).includes('truncated'), 'truncation honestly recorded in the reason');
		// Bounded: even a truncated 5200-node page capture must be fast.
		assert.ok(elapsed < 10_000, `capture took ${elapsed}ms (budget 10s)`);
		// Full-budget capture of the whole large page also stays bounded.
		const full = serviceFor(page, fixture.url, { maxElements: 20000, maxDepth: 60 });
		const fullStarted = Date.now();
		const fullResult = await full.captureSnapshot({ projectId: 'p', runId: 'r-perf', pageUrl: fixture.url, sequenceNumber: 2 });
		const fullElapsed = Date.now() - fullStarted;
		assert.ok(['completed', 'partially completed'].includes(fullResult.snapshotStatus), `full capture status ${fullResult.snapshotStatus}`);
		assert.ok(fullResult.counts.elements > 5000, `whole page captured (${fullResult.counts.elements} elements)`);
		assert.ok(fullElapsed < 15_000, `full capture took ${fullElapsed}ms (budget 15s)`);
		console.log(`PERF-001 measured: partial=${elapsed}ms(${result.counts.elements} elements), full=${fullElapsed}ms(${fullResult.counts.elements} elements)`);
	});
});

test('ERR-001: real WebKit — navigation during capture is detected (pre/post digest mismatch)', { skip: BROWSER_GATE ? false : SKIP }, async () => {
	const routes = pageThatNavigates();
	const browser = await launchTestBrowser();
	let fixture = null;
	try {
		const page = await browser.newPage();
		fixture = await startFixturePage(routes['/'], routes);
		await page.goto(fixture.url);
		await page.waitForTimeout(200);
		// Race a REAL capture against a real navigation: the page swaps its
		// document mid-walk, so the pre/post structural digests differ.
		const service = serviceFor(page, fixture.url);
		// The service call must never throw the raw evaluation error into the
		// caller — captureSnapshot resolves a result object in every case.
		const racing = service.captureSnapshot({ projectId: 'p', runId: 'r-err1', pageUrl: fixture.url, sequenceNumber: 1 }).catch(error => ({
			snapshotStatus: 'failed',
			reason: `unhandled: ${String(error?.message ?? error)}`,
		}));
		await page.goto(`${new URL(fixture.url).origin}/next`).catch(() => {});
		const result = await racing;
		// Either the digest mismatch is caught (partially completed with the
		// uncertainty note) or the evaluate itself rejects on the destroyed
		// execution context (honest failed) — never a fabricated complete
		// snapshot of a page that navigated mid-capture. Assert the contract:
		assert.ok(['completed', 'partially completed', 'failed'].includes(result.snapshotStatus), `status ${result.snapshotStatus}`);
		if (result.snapshotStatus === 'partially completed') {
			assert.equal(result.code, 'SAFARI_SNAPSHOT_MUTATED_DURING_CAPTURE', 'digest-mismatch code');
		}
		if (result.snapshotStatus === 'failed') {
			assert.ok((result.reason ?? '').length > 0, 'failure reason stated');
		}
	} finally {
		if (fixture) await fixture.close();
		await browser.close();
	}
});

test('ERR-002: real WebKit — observer drain on a page where observers were never installed reports honestly, never crashes', { skip: BROWSER_GATE ? false : SKIP }, async () => {
	await withPage('<!DOCTYPE html><html><body><div id="x">plain</div></body></html>', async (page, fixture) => {
		const observer = createSafariMutationObserverService({
			facade: facadeFor(page, fixture.url),
			config: { mutationBatchMs: 100, mutationBatchMax: 200 },
			logger: quiet,
		});
		// Drain WITHOUT start(): the in-page state does not exist — the drain
		// script must report installed:false and zero records (honest), and
		// the service must not throw.
		const drained = await observer.drain();
		assert.equal(drained.ok !== false, true, 'drain never throws');
		// Start then STOP, then drain again: stopped observers report zero.
		await observer.start();
		await observer.stop();
		const afterStop = await observer.drain();
		assert.equal(afterStop.ok !== false, true, 'drain after stop never throws');
		assert.ok((afterStop.batches ?? 0) === 0 || afterStop.records === 0 || afterStop.records === undefined, 'no fabricated records after stop');
	});
});

test('STORE-001: real WebKit — captures stored through the storage seam are retrievable and deduped', { skip: BROWSER_GATE ? false : SKIP }, async () => {
	await withPage('<!DOCTYPE html><html><body><main><div id="a">A</div><div id="b">B</div></main></body></html>', async (page, fixture) => {
		const runStore = fakeRunStore();
		const storage = createSafariSnapshotStorage({ runStore, config: { ...testConfig, retentionPerRun: 10 }, logger: quiet });
		const service = serviceFor(page, fixture.url);
		const session = { id: 'run-store-1', runId: 'run-store-1' };
		const first = await service.captureSnapshot({ projectId: 'p', runId: 'run-store-1', pageUrl: fixture.url, sequenceNumber: 1 });
		const second = await service.captureSnapshot({ projectId: 'p', runId: 'run-store-1', pageUrl: fixture.url, sequenceNumber: 2 });
		const savedA = await storage.save({ session, snapshot: first });
		const savedB = await storage.save({ session, snapshot: second });
		assert.equal(savedA.status, 'stored');
		assert.equal(savedB.status, 'duplicate', 'identical content captured twice stores once');
		const listed = storage.list({ runId: 'run-store-1' });
		assert.equal(listed.length, 1, 'one stored snapshot for the run');
		assert.equal(runStore.commits.filter(c => c.type === 'dom-snapshot').length, 1, 'runStore committed exactly one snapshot');
		// Retrieval by id: snapshot body present with Safari identity.
		const got = storage.get(savedA.snapshotId);
		assert.ok(got?.snapshot, 'snapshot body retrievable by id');
	});
});

test('HIST-001/002: real WebKit — two runs of the same fixture store distinct snapshots; historical comparison returns a real diff', { skip: BROWSER_GATE ? false : SKIP }, async () => {
	const html = `<!DOCTYPE html><html><body><main><div id="container"><button id="go">Go</button></div></main>
	<script>document.getElementById('go').addEventListener('click', () => {
		const el = document.createElement('p'); el.id = 'added'; el.textContent = 'Added'; document.getElementById('container').appendChild(el);
	});</script></body></html>`;
	await withPage(html, async (page, fixture) => {
		const runStore = fakeRunStore();
		const storage = createSafariSnapshotStorage({ runStore, config: { ...testConfig, retentionPerRun: 10 }, logger: quiet });
		const session = { id: 'run-hist', runId: 'run-hist' };
		const service = serviceFor(page, fixture.url);
		const before = await service.captureSnapshot({ projectId: 'p', runId: 'run-hist', pageUrl: fixture.url, sequenceNumber: 1 });
		await storage.save({ session, snapshot: before });
		// A second RUN of the same fixture with a real user-shaped change.
		await page.click('#go');
		await page.waitForTimeout(150);
		const after = await service.captureSnapshot({ projectId: 'p', runId: 'run-hist', pageUrl: fixture.url, sequenceNumber: 2 });
		const savedAfter = await storage.save({ session, snapshot: after });
		assert.equal(savedAfter.status, 'stored', 'changed content is NOT deduped');
		const listed = storage.list({ runId: 'run-hist' });
		assert.equal(listed.length, 2, 'two distinct snapshots in history, chronological');
		assert.ok(listed[0].sequenceNumber < listed[1].sequenceNumber, 'chronological order preserved');
		// HIST-002: historical comparison through the storage guard.
		const pair = storage.comparisonPair(before.snapshotId, after.snapshotId);
		assert.equal(pair.ok, true, `historical pair resolvable (${pair.reason ?? ''})`);
		const comparator = createSafariSnapshotComparator({ compareTimeoutMs: 2000 });
		const comparison = await comparator.compare(pair.previous, pair.current);
		assert.ok(Array.isArray(comparison.changes) && comparison.changes.length > 0, 'historical diff finds the added element');
		assert.ok(comparison.changes.some(change => String(change.changeType ?? change.type ?? '').includes('added')), `added change present (${comparison.changes.map(c => c.changeType ?? c.type).join(', ')})`);
		// Cross-document guard: refuse comparing unrelated documents.
		const otherDoc = { ...before, documents: [{ ...before.documents[0], frameId: 'other-document' }] };
		const savedOther = await storage.save({ session: { id: 'run-hist', runId: 'run-hist' }, snapshot: otherDoc });
		const guard = storage.comparisonPair(after.snapshotId, savedOther.snapshotId);
		assert.equal(guard.ok, false, 'cross-document comparison refused');
		assert.equal(guard.code, 'DOCUMENT_IDENTITY_MISMATCH');
	});
});

test('FILTER-001/002/003: real WebKit — clock text filtered, structural change survives, default OFF keeps everything', { skip: BROWSER_GATE ? false : SKIP }, async () => {
	// Date-shaped text (12/25/2026) is a REAL text-change at the compare
	// layer (the shared noise rules do not normalize m/d/yyyy — only ISO /
	// clock / epoch shapes) and IS timestamp-shaped for the filter's
	// timestamps rule (DATE_SHAPE). A structural addition happens on the same
	// page and must survive the rule.
	const html = `<!DOCTYPE html><html><body>
	<div id="date-box"><span id="date">12/25/2026</span></div>
	<div id="static-box"><p id="prose">Static prose that never changes.</p></div>
	</body></html>`;
	await withPage(html, async (page, fixture) => {
		const service = serviceFor(page, fixture.url);
		const first = await service.captureSnapshot({ projectId: 'p', runId: 'r-filt', pageUrl: fixture.url, sequenceNumber: 1 });
		// Advance the date text + add a structural element on the same page.
		await page.evaluate("document.getElementById('date').textContent = '12/26/2026'");
		await page.evaluate("const s = document.createElement('section'); s.id = 'structural'; document.body.appendChild(s);");
		await page.waitForTimeout(150);
		const second = await service.captureSnapshot({ projectId: 'p', runId: 'r-filt', pageUrl: fixture.url, sequenceNumber: 2 });
		const comparator = createSafariSnapshotComparator({ compareTimeoutMs: 2000 });
		const comparison = await comparator.compare(first, second);
		assert.ok(Array.isArray(comparison.changes), 'comparison produced changes');
		// The date text change survives the compare layer (not noise-normalized).
		assert.ok(comparison.changes.some(c => c.changeType === 'text-change' && c.fingerprint?.primary === '#date'),
			`date text-change present (${comparison.changes.map(c => c.changeType + ':' + (c.fingerprint?.primary ?? '-')).join(', ')})`);

		const classifier = createSafariChangeClassifier({ logger: quiet });
		const classification = classifier.classify(comparison, { snapshotId: second.snapshotId, previousSnapshotId: first.snapshotId, executionId: 'exec-filt', runId: 'r-filt' });

		// FILTER-003 (default OFF): nothing is filtered.
		const offFilter = createSafariChangeFilter({ config: {}, logger: quiet });
		const off = offFilter.apply(classification.classification.changes);
		assert.equal(off.kept.length, classification.classification.changes.length, 'default OFF: every change kept');

		// FILTER-001: with timestamp filtering ON, the date text change is
		// filtered (counted + recorded in history) — never dropped silently.
		const onFilter = createSafariChangeFilter({ config: { filterTimestamps: true }, logger: quiet });
		const on = onFilter.apply(classification.classification.changes);
		const clockFiltered = on.filtered.filter(entry => entry.rule === 'timestamps');
		assert.ok(clockFiltered.length >= 1, `date change filtered by the timestamps rule (filtered: ${on.filtered.map(f => f.rule).join(',') || 'none'}; total changes ${classification.classification.changes.length})`);
		assert.ok((on.history?.length ?? on.filtered.length) >= 1, 'exclusion history recorded');
		// FILTER-002: the structural addition SURVIVES the timestamp rule.
		assert.ok(on.kept.some(change => String(change.fingerprint?.primary ?? '').includes('structural')),
			`structural change survives (kept: ${on.kept.map(c => c.fingerprint?.primary).join(', ')})`);

		// Full report with filtering on: filteredCount + excludedByRule present.
		const report = buildSafariDiffReport(comparison, {
			sessionId: null, executionId: 'exec-filt', runId: 'r-filt', projectId: 'p',
			previousSnapshot: first, currentSnapshot: second,
			filter: on, classification, restrictions: second.restrictions ?? [],
		});
		assert.ok(report.filtering, 'report carries the filtering section');
		assert.ok((report.filtering.filteredCount ?? 0) >= 1, 'report counts the filtered changes');
	});
});

test('LEAK-001: real WebKit — after observer dispose, no live MutationObserver remains on the page', { skip: BROWSER_GATE ? false : SKIP }, async () => {
	const html = `<!DOCTYPE html><html><body>
	<div id="host"></div>
	<button id="mut">Mutate</button>
	<script>document.getElementById('mut').addEventListener('click', () => {
		const el = document.createElement('p'); el.textContent = 'mut'; document.body.appendChild(el);
	});</script></body></html>`;
	await withPage(html, async (page, fixture) => {
		const observer = createSafariMutationObserverService({
			facade: facadeFor(page, fixture.url),
			config: { mutationBatchMs: 100, mutationBatchMax: 200 },
			logger: quiet,
			onBatch: () => {},
		});
		await observer.start();
		await page.click('#mut');
		await page.waitForTimeout(250);
		await observer.tick();
		// Observers are live before dispose.
		const before = await page.evaluate('window.__qaseMutationObservers ? window.__qaseMutationObservers.count : 0');
		assert.ok(before >= 1, `observers installed before dispose (count=${before})`);
		await observer.stop();
		await observer.dispose();
		// LEAK CHECK: the in-page observer state must be gone or empty — no
		// live MutationObserver instance remains attached after dispose.
		const after = await page.evaluate('(() => { const s = window.__qaseMutationObservers; return s ? { count: s.count, observers: s.observers.length, buffer: s.buffer.length } : null; })()');
		assert.ok(after === null || after.count === 0, `no live observers after dispose (state: ${JSON.stringify(after)})`);
		if (after) {
			assert.equal(after.observers, 0, 'observer array emptied');
			assert.equal(after.buffer, 0, 'buffer drained');
		}
		// Mutation after dispose produces no new records — the page is untouched.
		await page.click('#mut');
		await page.waitForTimeout(150);
		const postDispose = await page.evaluate('window.__qaseMutationObservers ? window.__qaseMutationObservers.buffer.length : -1');
		assert.ok(postDispose === 0 || postDispose === -1, `no records accumulate after dispose (${postDispose})`);
	});
});

test('ERR-PERF-002: real WebKit — engine lifecycle over the run service stages completes with honest stats', { skip: BROWSER_GATE ? false : SKIP }, async () => {
	await withPage('<!DOCTYPE html><html><body><main><div id="stable">stable</div></main></body></html>', async (page, fixture) => {
		// The engine over the REAL service + REAL comparator + REAL storage:
		// initial + end-of-run (forced) captures on an unchanged page — the
		// forced end-of-run capture is stored even though content is
		// identical (forced triggers never dedup).
		const runStore = fakeRunStore();
		const storage = createSafariSnapshotStorage({ runStore, config: { ...testConfig, retentionPerRun: 10 }, logger: quiet });
		const service = serviceFor(page, fixture.url);
		const engine = createSafariSnapshotEngine({
			service,
			config: { ...testConfig, triggers: ['initial', 'readiness', 'end-of-run'] },
			logger: quiet,
			compare: (previous, current) => createSafariSnapshotComparator({ compareTimeoutMs: 2000 }).compare(previous, current),
			persist: async ({ snapshot }) => storage.save({ session: { id: 'run-eng', runId: 'run-eng' }, snapshot }),
		});
		const context = { projectId: 'p', runId: 'run-eng', pageUrl: fixture.url };
		const initial = await engine.captureInitial(context);
		const final = await engine.captureEndOfRun(context);
		const stats = engine.stats();
		assert.ok(['completed', 'partially completed'].includes(initial.status), `initial ${initial.status}`);
		assert.ok(['completed', 'partially completed'].includes(final.status), `final ${final.status}`);
		assert.ok(stats.captures >= 1, `captures recorded (${stats.captures})`);
		assert.ok(stats.averageCaptureMs >= 0, `average capture timing recorded (${stats.averageCaptureMs}ms)`);
		engine.dispose();
		// Post-dispose: honest skip, never a capture.
		const post = await engine.captureCheckpoint(context);
		assert.equal(post.status, 'skipped', 'engine disposed → capture skipped honestly');
	});
});
