/**
 * Browser-gated tests for Phase 8.3 SPA navigation detection on real
 * Chromium: pushState link, hash link, back/forward, full reload, and a
 * URL-preserving content swap.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { installSpaWatch, readSpaWatch, createSpaMonitor } from './spa.js';
import { evaluateSoftNavigation } from './routeContent.js';
import { installRecorder } from './recorder.js';
import { collectMutations } from './collector.js';

const FIXTURE_HTML = `<!doctype html>
<html><body>
<main id="main-content">
  <nav id="app-nav">
    <a href="#" id="spa-link">SPA route</a>
    <a href="#section-2" id="hash-link">Hash link</a>
    <a href="/full" id="full-link">Full reload</a>
    <button id="content-swap">Swap content (no URL change)</button>
    <button id="minor-update">Minor update</button>
  </nav>
  <section id="view">
    <h1 id="page-title">Home view</h1>
    <p id="page-body">Products catalog list of all items for sale with prices</p>
  </section>
</main>
<script>
  document.getElementById('spa-link').addEventListener('click', (e) => {
    e.preventDefault();
    history.pushState({}, '', '/results');
    const title = document.getElementById('page-title');
    const body = document.getElementById('page-body');
    title.textContent = 'Results view';
    body.textContent = 'Search results with filters and sorting options';
  });
  document.getElementById('content-swap').addEventListener('click', () => {
    const title = document.getElementById('page-title');
    const body = document.getElementById('page-body');
    title.textContent = 'Account settings';
    body.textContent = 'Profile password security preferences and notification options';
  });
  document.getElementById('minor-update').addEventListener('click', () => {
    document.getElementById('page-body').textContent += ' updated';
  });
</script>
</body></html>`;

function startFixture() {
	return new Promise(resolve => {
		const server = http.createServer((req, res) => {
			res.writeHead(200, { 'content-type': 'text/html' });
			res.end(FIXTURE_HTML);
		});
		server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/` }));
	});
}

test('spa: pushState, popstate (back), hashchange detected with from/to + timestamps; full reload stays document-navigation', { timeout: 120_000 }, async () => {
	if (process.env.QASE_RUN_BROWSER_TESTS !== '1') return;
	if (process.env.QASE_BROWSER_ALLOWED_PRIVATE_HOSTS !== '127.0.0.1') return;
	const { chromium } = await import('playwright');
	const lab = await startFixture();
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		const base = lab.url;
		await page.goto(base);
		const installed = await installSpaWatch(page);
		assert.deepEqual(installed, { installed: true, already: false });
		const again = await installSpaWatch(page);
		assert.equal(again.already, true, 'double install guarded');

		const seen = [];
		const monitor = createSpaMonitor({ page, session: { runId: 'r-spa' }, onNavigation: r => seen.push(r) });

		// SPA route push.
		await page.click('#spa-link');
		await page.waitForTimeout(50);
		const push = await monitor.drain();
		assert.equal(push.status, 'completed');
		// Phase 09 C: the click-intent record (capture-phase) + the pushState
		// record — both honest evidence of the same user action.
		assert.equal(push.navigations.length, 2, `navigations: ${push.navigations.map(n => n.kind).join(', ')}`);
		const pushNav = push.navigations.find(n => n.signal === 'pushState');
		assert.ok(pushNav, 'pushState record present');
		const intentNav = push.navigations.find(n => n.signal === 'click-intent');
		assert.ok(intentNav, 'click-intent record present');
		assert.ok(intentNav.timestamp <= pushNav.timestamp, 'intent recorded before the pushState');
		assert.equal(pushNav.kind, 'spa-navigation');
		assert.equal(pushNav.signal, 'pushState');
		assert.ok(pushNav.from.endsWith('/'), 'from URL recorded');
		assert.ok(pushNav.to.endsWith('/results'), 'to URL recorded');
		assert.ok(typeof pushNav.timestamp === 'number');
		assert.equal(pushNav.documentKeyAfter, pushNav.documentKeyBefore, 'no document key change on SPA nav');

		// Back (popstate).
		await page.goBack();
		await page.waitForTimeout(50);
		// The watch script does not survive real navigations, but goBack on
		// same-document history entries keeps the document: reinstall is a
		// no-op guarded, watch still present.
		const pop = await monitor.drain();
		assert.equal(pop.status, 'completed');
		assert.ok(pop.navigations.length >= 1, 'popstate detected');
		const popNav = pop.navigations[0];
		assert.equal(popNav.signal, 'popstate');
		assert.equal(popNav.kind, 'spa-navigation');

		// Hash navigation. NOTE: a same-document back before the hash click can
		// leave a popstate entry in the queue; find the hashchange.
		await page.click('#hash-link');
		await page.waitForTimeout(50);
		const hash = await monitor.drain();
		assert.ok(hash.navigations.length >= 1);
		const hashNav = hash.navigations.find(n => n.signal === 'hashchange');
		assert.ok(hashNav, 'hashchange detected');
		assert.equal(hashNav.kind, 'hashchange');
		assert.ok(hashNav.to.includes('#section-2'));

		// Full reload: document key changes.
		const beforeKey = (await readSpaWatch(page)).documentKey;
		assert.ok(beforeKey, 'watch stamps document key');
		await page.goto(base + 'full');
		const afterRead = await readSpaWatch(page);
		// After a REAL navigation the watch is gone (per-document install).
		assert.equal(afterRead, null, 'watch does not survive a full navigation');
		// A full reload is never SPA: prove via a fresh install on the new doc.
		await installSpaWatch(page);
		const fresh = await readSpaWatch(page);
		assert.notEqual(fresh.documentKey, beforeKey, 'document key differs after full navigation');
		assert.ok(seen.length >= 3, `onNavigation callback fired for each (${seen.length})`);
	} finally {
		await browser.close();
		await new Promise(resolve => lab.server.close(resolve));
	}
});

test('spa: content swap with no URL change → soft-navigation above threshold; minor update stays content-update', { timeout: 120_000 }, async () => {
	if (process.env.QASE_RUN_BROWSER_TESTS !== '1') return;
	if (process.env.QASE_BROWSER_ALLOWED_PRIVATE_HOSTS !== '127.0.0.1') return;
	const { chromium } = await import('playwright');
	const lab = await startFixture();
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		await page.goto(lab.url);
		await installRecorder(page, { cap: 2000 });
		await installSpaWatch(page);

		const beforeText = await page.evaluate(() => document.getElementById('view').textContent);
		const beforeUrl = page.url();
		const beforeKey = (await readSpaWatch(page)).documentKey;

		// Soft navigation: whole view swap.
		await page.click('#content-swap');
		await page.waitForTimeout(80);
		const afterText = await page.evaluate(() => document.getElementById('view').textContent);
		const afterUrl = page.url();
		const afterKey = (await readSpaWatch(page)).documentKey;
		const soft = evaluateSoftNavigation({ beforeText, afterText, urlBefore: beforeUrl, urlAfter: afterUrl, documentKeyBefore: beforeKey, documentKeyAfter: afterKey });
		assert.equal(soft.isSoftNavigation, true, `swap verdict: ${soft.reason}`);
		assert.equal(soft.kind, 'soft-navigation');
		assert.ok(soft.changedRatio >= 0.25);

		// Minor update: below threshold, honest.
		const minorBefore = await page.evaluate(() => document.getElementById('view').textContent);
		await page.click('#minor-update');
		await page.waitForTimeout(80);
		const minorAfter = await page.evaluate(() => document.getElementById('view').textContent);
		const minor = evaluateSoftNavigation({ beforeText: minorBefore, afterText: minorAfter, urlBefore: page.url(), urlAfter: page.url(), documentKeyBefore: afterKey, documentKeyAfter: (await readSpaWatch(page)).documentKey });
		assert.equal(minor.isSoftNavigation, false, `minor verdict: ${minor.reason}`);
		assert.equal(minor.kind, 'content-update');
	} finally {
		await browser.close();
		await new Promise(resolve => lab.server.close(resolve));
	}
});
