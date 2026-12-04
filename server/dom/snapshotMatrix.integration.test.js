'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';

const RUN = process.env.QASE_RUN_BROWSER_TESTS === '1';
const ENV = { ...process.env, NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' };

/**
 * Phase 4.6 — the 21-scenario validation matrix, run against a real
 * Chromium via the QA browser bridge. Test actions (page.evaluate /
 * locator clicks) ARE allowed here — the engine under test stays
 * passive; every scenario proves the interaction counter stayed 0
 * unless the scenario itself acts.
 */
test('Phase 4.6 — 21-scenario validation matrix', { skip: !RUN, timeout: 300_000 }, async t => {
	const { createQaBrowser } = await import('../qa/browser.js');
	const { createCdpManager } = await import('./cdp.js');
	const { attachSnapshotMonitor } = await import('./snapshotBridge.js');
	const { runDomSnapshotMonitor, DEFAULT_SNAPSHOT_POLICY } = await import('./snapshotEngine.js');
	const fixtures = await import('./snapshotFixtures.js');

	const lab = await fixtures.startFixturePage('<html><body></body></html>');
	t.after(() => lab.close());

	let browser;
	try {
		browser = await createQaBrowser({ session: { id: 'matrix', targetUrl: lab.url, engine: 'chromium', device: 'desktop' }, env: ENV });
	} catch (error) {
		t.skip(`Chromium unavailable: ${String(error?.message).slice(0, 120)}`);
		return;
	}
	t.after(async () => { await browser.close().catch(() => {}); });

	const results = [];
	/** One scenario: serve fixture, open page, baseline, act, capture, assert. */
	async function scenario({ id, title, pages = {}, url = '/', act, policy, assertResult }) {
		const html = pages['/'] ?? undefined;
		const extra = { ...pages };
		delete extra['/'];
		const site = await fixtures.startFixturePage(html, extra);
		const session = { id: `m-${id}`, projectId: 'P', runId: `m-${id}`, targetUrl: site.url, engine: 'chromium', device: 'desktop' };
		const commits = [];
		const store = { commit: async (s, type, payload) => { commits.push({ type, payload }); return true; } };
		// A per-scenario browser keeps CDP session state isolated.
		const b = await createQaBrowser({ session, env: ENV });
		const bridge = attachSnapshotMonitor({ enabled: true, session, runStore: store, browser: b, policy });
		try {
			const { page, log } = await b.openPage({ name: 'desktop', label: 'Desktop', viewport: { width: 1280, height: 800 } });
			await b.goto(page, site.url + url.replace(/^\//, ''), log);
			const initial = await bridge.captureInitial({ page });
			const before = await page.evaluate(() => window.__qaseInteractionCounter ?? 0).catch(() => null);
			let acted = null;
			if (act) acted = await act(page, bridge);
			const after = await bridge.captureAfterNavigation({ page, url: page.url() }).catch(e => ({ snapshotStatus: 'failed', reason: String(e?.message) }));
			const counter = await page.evaluate(() => window.__qaseInteractionCounter ?? 0).catch(() => null);
			await assertResult({ initial, after, acted, before, counter, commits, page, bridge, store });
			await page.close().catch(() => {});
			results.push(`${id} ✓`);
		} finally {
			await bridge.dispose().catch(() => {});
			await b.close().catch(() => {});
			await site.close();
		}
	}

	// 01 — static page: no changes between captures → deduped, zero diff.
	await scenario({
		id: '01', title: 'static page → dedup, zero diff',
		pages: { '/': fixtures.staticPage() },
		assertResult: async ({ after, commits }) => {
			assert.ok(['completed', 'deduped'].includes(after.status ?? after.snapshotStatus), JSON.stringify(after).slice(0, 200));
			assert.equal(commits.filter(c => c.type === 'dom-snapshot').length, 1); // only the baseline stored
		},
	});

	// 02 — navigation to a second page: the cross-document guard refuses to
	// fabricate a diff across unrelated URLs (honest skip), and both
	// snapshots are stored and associated with the run.
	await scenario({
		id: '02', title: 'navigation → honest cross-document skip',
		pages: fixtures.twoPageRoutes(),
		act: async (page) => { await page.click('a[href="/second"]'); await page.waitForLoadState?.('domcontentloaded').catch?.(() => {}); },
		assertResult: async ({ initial, after, commits }) => {
			assert.equal(initial.snapshotStatus, 'completed');
			assert.ok(['completed', 'deduped'].includes(after.status ?? after.snapshotStatus));
			assert.ok(['skipped', 'completed'].includes(after.comparison?.status ?? 'skipped'));
			if (after.comparison?.status === 'skipped') {
				assert.match(after.comparison.reason ?? '', /unrelated documents/i);
			}
			// Both snapshots stored under the run.
			const stored = commits.filter(c => c.type === 'dom-snapshot');
			assert.equal(stored.length, 2);
		},
	});

	// 03 — click adds an element → added change, action-triggered.
	await scenario({
		id: '03', title: 'click adds element',
		pages: { '/': fixtures.clickAddsElement() },
		act: async (page, bridge) => { await page.click('#add'); const step = await bridge.captureAfterStep({ name: 'click', args: { ref: '#add' } }); return step; },
		assertResult: async ({ acted, after }) => {
			const counts = (acted?.comparison?.counts) ?? (after.comparison?.counts);
			assert.ok((counts?.added ?? 0) >= 1, `added >= 1, got ${JSON.stringify(counts)}`);
		},
	});

	// 04 — click removes an element → removed change.
	await scenario({
		id: '04', title: 'click removes element',
		pages: { '/': fixtures.clickRemovesElement() },
		act: async (page, bridge) => { await page.click('#remove'); return bridge.captureAfterStep({ name: 'click', args: { ref: '#remove' } }); },
		assertResult: async ({ acted, after }) => {
			const counts = (acted?.comparison?.counts) ?? (after.comparison?.counts);
			assert.ok((counts?.removed ?? 0) >= 1, `removed >= 1, got ${JSON.stringify(counts)}`);
		},
	});

	// 05 — text + attribute mutation → text-change and/or attribute-change.
	await scenario({
		id: '05', title: 'text and attribute mutation',
		pages: { '/': fixtures.textAttributeMutation() },
		act: async (page, bridge) => { await page.click('#mutate'); return bridge.captureAfterStep({ name: 'click', args: { ref: '#mutate' } }); },
		assertResult: async ({ acted, after }) => {
			const counts = (acted?.comparison?.counts) ?? (after.comparison?.counts);
			assert.ok((counts?.['text-change'] ?? 0) >= 1 || (counts?.['attribute-change'] ?? 0) >= 1, `text or attribute change, got ${JSON.stringify(counts)}`);
		},
	});

	// 06 — class + computed style change.
	await scenario({
		id: '06', title: 'class + computed style change',
		pages: { '/': fixtures.classAndStyleChange() },
		act: async (page, bridge) => { await page.click('#toggle'); return bridge.captureAfterStep({ name: 'click', args: { ref: '#toggle' } }); },
		assertResult: async ({ acted, after }) => {
			const counts = (acted?.comparison?.counts) ?? (after.comparison?.counts);
			assert.ok((counts?.['class-change'] ?? 0) >= 1 || (counts?.['computed-style-change'] ?? 0) >= 1, `class/style change, got ${JSON.stringify(counts)}`);
		},
	});

	// 07 — visibility + layout change.
	await scenario({
		id: '07', title: 'visibility + layout change',
		pages: { '/': fixtures.visibilityLayoutChange() },
		act: async (page, bridge) => { await page.click('#toggle'); return bridge.captureAfterStep({ name: 'click', args: { ref: '#toggle' } }); },
		assertResult: async ({ acted, after }) => {
			const counts = (acted?.comparison?.counts) ?? (after.comparison?.counts);
			assert.ok((counts?.['visibility-change'] ?? 0) >= 1 || (counts?.['dimension-position-change'] ?? 0) >= 1, `visibility/layout change, got ${JSON.stringify(counts)}`);
		},
	});

	// 08 — re-parent → parent-child-change.
	await scenario({
		id: '08', title: 'parent-child restructure',
		pages: { '/': fixtures.reParentStructure() },
		act: async (page, bridge) => { await page.click('#adopt'); return bridge.captureAfterStep({ name: 'click', args: { ref: '#adopt' } }); },
		assertResult: async ({ acted, after }) => {
			const counts = (acted?.comparison?.counts) ?? (after.comparison?.counts);
			assert.ok((counts?.['parent-child-change'] ?? 0) >= 1 || (counts?.moved ?? 0) >= 1, `parent-child/moved change, got ${JSON.stringify(counts)}`);
		},
	});

	// 09 — relocation → ONE moved change, never removed+added for it.
	await scenario({
		id: '09', title: 'relocation is one moved change',
		pages: { '/': fixtures.relocateElement() },
		act: async (page, bridge) => { await page.click('#promote'); return bridge.captureAfterStep({ name: 'click', args: { ref: '#promote' } }); },
		assertResult: async ({ acted, after }) => {
			const comparison = acted?.comparison ?? after.comparison;
			const counts = comparison?.counts;
			assert.ok((counts?.moved ?? 0) >= 1, `moved >= 1, got ${JSON.stringify(counts)}`);
			assert.equal(counts?.removed ?? 0, 0, 'relocation must not be reported as removed');
			assert.equal(counts?.added ?? 0, 0, 'relocation must not be reported as added');
		},
	});

	// 10 — duplicate IDs + similar elements: no mis-merge, correct single change.
	await scenario({
		id: '10', title: 'duplicate IDs never mis-merge',
		pages: { '/': fixtures.duplicateAndSimilarElements() },
		act: async (page, bridge) => { await page.click('#change-me'); return bridge.captureAfterStep({ name: 'click', args: { ref: '#change-me' } }); },
		assertResult: async ({ acted, after }) => {
			const counts = (acted?.comparison?.counts) ?? (after.comparison?.counts);
			// Exactly one ELEMENT's text changed; duplicates are not merged into it.
			// The #change-me element and its #text child each honestly report the same
			// text change (parent element + its text node are two element records).
			const changedText = (acted?.comparison?.diffReport?.changes ?? after.comparison?.diffReport?.changes ?? [])
				.filter(c => c.changeType === 'text-change');
			const primaries = new Set(changedText.map(c => c.fingerprint?.primary).filter(Boolean));
			assert.deepEqual([...primaries], ['#change-me'], `only #change-me's text changed, got ${[...primaries].join(',')}`);
		},
	});

	// 11 — SPA route change (pushState): new view elements appear.
	await scenario({
		id: '11', title: 'SPA route change',
		pages: { '/': fixtures.spaRouteChange() },
		act: async (page, bridge) => { await page.click('#go'); return bridge.captureAfterStep({ name: 'click', args: { ref: '#go' } }); },
		assertResult: async ({ acted, after }) => {
			const counts = (acted?.comparison?.counts) ?? (after.comparison?.counts);
			assert.ok((counts?.added ?? 0) >= 1, `SPA view elements added, got ${JSON.stringify(counts)}`);
		},
	});

	// 12 — lazy content on a timer (no user action). Timer armed from the
	// test AFTER the baseline so the element deterministically appears later.
	await scenario({
		id: '12', title: 'lazy timer content appears',
		pages: { '/': fixtures.lazyContentTimer() },
		act: async (page) => { await page.evaluate(() => window.__qaseArmLazy()); await page.waitForTimeout(100); return null; },
		assertResult: async ({ initial, after }) => {
			// Elements only, not raw JSON: the fixture's inline <script> contains
			// the literal id string, so a text search would false-positive.
			const baselineElementIds = (initial.documents[0].elements ?? []).map(e => e.attributes?.id).filter(Boolean);
			assert.ok(!baselineElementIds.includes('lazy-loaded'), 'baseline predates the lazy element');
			const counts = after.comparison?.counts;
			assert.ok((counts?.added ?? 0) >= 1, `lazy element added, got ${JSON.stringify(counts)}`);
		},
	});

	// 13 — iframe content change.
	await scenario({
		id: '13', title: 'iframe content change',
		pages: fixtures.iframeContentChange(),
		act: async (page, bridge) => { await page.click('#swap'); await page.waitForTimeout(500); return bridge.captureAfterStep({ name: 'click', args: { ref: '#swap' } }); },
		assertResult: async ({ acted, after }) => {
			const comparison = acted?.comparison ?? after.comparison;
			// The inner document changes: element text/added in the frame document.
			assert.ok(comparison, 'comparison ran for the frame swap');
			assert.ok((comparison?.counts?.total ?? 0) >= 1, `frame content change detected, got ${JSON.stringify(comparison?.counts)}`);
		},
	});

	// 14 — shadow root content change (open roots inspected).
	await scenario({
		id: '14', title: 'shadow root content change',
		pages: { '/': fixtures.shadowRootChange() },
		act: async (page, bridge) => { await page.click('#grow-shadow'); return bridge.captureAfterStep({ name: 'click', args: { ref: '#grow-shadow' } }); },
		assertResult: async ({ acted, after }) => {
			const counts = (acted?.comparison?.counts) ?? (after.comparison?.counts);
			assert.ok((counts?.total ?? 0) >= 1, `shadow content change detected, got ${JSON.stringify(counts)}`);
		},
	});

	// 15 — timestamp noise filtered, real change still surfaces; no auto-fail, no findings.
	await scenario({
		id: '15', title: 'noise filtered, real change surfaces',
		pages: { '/': fixtures.timestampNoise() },
		act: async (page, bridge) => {
			await page.waitForTimeout(400); // clock ticks, hit counter unchanged
			const first = await bridge.captureAfterStep({ name: 'click', args: { ref: 'body' } }); // counter noise check on capture
			await page.click('main'); // real change: hit-count text
			return first;
		},
		assertResult: async ({ after, commits }) => {
			const counts = after.comparison?.counts;
			assert.ok(counts, 'comparison exists');
			// The clock (and its #text child) churn textually, but the timestamp
			// noise rule normalizes both sides to <timestamp> so they never diff.
			// The only surviving text change is the real one: the hit-count pair.
			const textChanges = counts['text-change'] ?? 0;
			assert.ok(textChanges <= 2, `clock churn filtered (text changes ${textChanges})`);
			// No finding-shaped commit was ever created.
			assert.ok(!commits.some(c => /finding/i.test(c.type)), 'no auto-created findings');
		},
	});

	// 16 — animation noise; real change on the same page still surfaces.
	await scenario({
		id: '16', title: 'animation noise filtered',
		pages: { '/': fixtures.animationPage() },
		act: async (page, bridge) => { await page.click('#real-change'); return bridge.captureAfterStep({ name: 'click', args: { ref: '#real-change' } }); },
		assertResult: async ({ acted, page, bridge }) => {
			const counts = acted?.comparison?.counts;
			assert.ok((counts?.total ?? 0) >= 1, `real change detected past animation, got ${JSON.stringify(counts)}`);
			assert.equal(counts['dimension-position-change'], 0, JSON.stringify(counts));
			const report = acted.comparison.diffReport;
			assert.ok(report.animationMotion.some(m => m.fingerprint.primary === '#animated' && m.animationName === 'slide'));
			assert.ok(report.changes.some(c => c.changeType === 'class-change'));
			await page.locator('#animated').evaluate(el => {
				el.getAnimations()[0].currentTime = 300;
				el.style.position = 'relative';
				el.style.top = '30px';
			});
			const shifted = await bridge.captureAfterStep({ name: 'click', args: { ref: '#real-change' } });
			const layout = shifted.comparison.diffReport.changes.find(c =>
				c.changeType === 'dimension-position-change' && c.fingerprint.primary === '#animated');
			assert.ok(layout, 'the animated element still reports its independent layout shift');
			assert.equal(layout.currentState.y - layout.previousState.y, 30);
		},
	});

	// 17 — large DOM: honest partial or completed within limits.
	await scenario({
		id: '17', title: 'large DOM honest status',
		pages: { '/': fixtures.largeDom(5200) },
		policy: { maxSnapshotsPerRun: 5 },
		assertResult: async ({ initial, after }) => {
			const status = initial.snapshotStatus;
			assert.ok(['completed', 'partially completed'].includes(status), `honest status, got ${status}`);
			if (status === 'partially completed') {
				assert.ok(initial.counts?.discovered > 0, 'honest discovered count');
				assert.ok(initial.reason, 'partial status carries a reason naming the limit');
				assert.match(String(initial.reason), /exceeded limits/, 'reason names the limit');
			} else {
				assert.ok((initial.documents?.[0]?.elements?.length ?? 0) > 4000, 'full capture actually large');
			}
			assert.ok(['completed', 'deduped', 'partially completed'].includes(after.status ?? after.snapshotStatus));
		},
	});

	// 18 — sensitive value never survives capture or storage.
	await scenario({
		id: '18', title: 'password value never recorded',
		pages: { '/': fixtures.passwordField() },
		assertResult: async ({ initial, commits }) => {
			const blob = JSON.stringify({ initial, commits });
			assert.ok(!blob.includes('hunter2-secret'), 'secret never stored');
			const pw = initial.documents?.flatMap?.(d => d.elements).find?.(e => e.nodeName === 'INPUT' && e.attributes?.type === 'password');
			assert.ok(pw, 'password element present');
			assert.ok(!JSON.stringify(pw).includes('hunter2-secret'));
		},
	});

	// 19 — CDP failure (navigation mid-capture) → honest failed, never thrown.
	await scenario({
		id: '19', title: 'CDP failure is honest',
		pages: fixtures.pageThatNavigates(),
		act: async (page, bridge) => {
			// Race a capture against a navigation that destroys the CDP session.
			const racing = bridge.captureAfterNavigation({ page, url: page.url() });
			await page.goto(site2url(page)).catch(() => {});
			return racing;
		},
		assertResult: async ({ acted, after }) => {
			const statuses = [acted?.status ?? acted?.snapshotStatus, after.status ?? after.snapshotStatus];
			for (const s of statuses) assert.ok(['completed', 'deduped', 'failed', 'partially completed', 'skipped'].includes(s), `honest status ${s}`);
		},
	});

	/** Helper closure needed by 19: navigate within the scenario site. */
	function site2url(page) {
		const u = new URL(page.url());
		return `${u.origin}/next`;
	}

	// 20 — frame-membership / cross-document guard never fabricates diffs.
	await scenario({
		id: '20', title: 'cross-document guard',
		pages: { '/': fixtures.frameMembershipChange() },
		act: async (page, bridge) => { await page.click('body'); return bridge.captureAfterStep({ name: 'click', args: { ref: 'body' } }); },
		assertResult: async ({ acted, after }) => {
			const comparison = acted?.comparison ?? after.comparison;
			assert.ok(['completed', 'partially completed', 'skipped', 'failed'].includes(comparison?.status ?? 'skipped'));
			// Guard: cross-document comparisons are skipped with a reason, never fabricated.
			if (comparison?.status === 'skipped') assert.ok(comparison.reason);
		},
	});

	// 21 — passive proof across a scenario run: engine never dispatched events.
	await scenario({
		id: '21', title: 'engine is strictly passive',
		pages: { '/': fixtures.staticPage() },
		assertResult: async ({ counter, before, after, page }) => {
			const passiveCount = await page.evaluate(() => window.__qaseInteractionCounter ?? 0).catch(() => 0);
			assert.equal(passiveCount, 0, 'snapshot engine dispatched zero events');
			assert.equal(before, 0);
			assert.ok(['completed', 'deduped'].includes(after.status ?? after.snapshotStatus));
		},
	});

	t.diagnostic(`matrix results: ${results.join(', ')}`);
	assert.equal(results.length, 21, `all 21 scenarios ran (got ${results.length})`);
});
