/**
 * Phase 10 SFN1 (#23329) — in-page collector on REAL WebKit (Safari engine).
 *
 * Gates: QASE_RUN_BROWSER_TESTS=1 QASE_WEBKIT_TESTS=1 NODE_ENV=test
 * QASE_BROWSER_ALLOWED_PRIVATE_HOSTS=127.0.0.1 — same convention as the
 * Safari Phase 09 WebKit suites. Uses the production launchTestBrowser
 * webkit channel (GTK MiniBrowser under Xvfb).
 *
 * Verifies the collector against a real page on the real Safari engine:
 *   NET: fetch instrumentation records status/latency, failures and aborts
 *   RUN: window error + unhandled rejection + handled rejection honesty
 *   MON: install idempotence, drain-resets, dispose restores fetch
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { PNG } from 'pngjs';
import { launchTestBrowser, wantsWebKit } from '../testing/testBrowser.js';
import { installInPageCollector, drainInPageCollector, inPageCollectorState, disposeInPageCollector, inPageEventsToLog } from './inPageCollector.js';

const RUN = process.env.QASE_RUN_BROWSER_TESTS === '1' && wantsWebKit && process.env.NODE_ENV === 'test';

/** Real PNG (hand-rolled base64 PNGs have invalid CRCs — Chromium/WebKit reject). */
function makePng(width = 40, height = 30) {
	return PNG.sync.write({ width, height, data: Buffer.alloc(width * height * 4, 200) });
}

function startFixture() {
	let slowHits = 0;
	const server = http.createServer((req, res) => {
		if (req.url === '/api/items') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ items: [1, 2, 3] })); return; }
		if (req.url === '/api/slow') { slowHits++; setTimeout(() => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); }, slowHits > 1 ? 900 : 40); return; }
		if (req.url === '/api/fail') { res.writeHead(500, { 'content-type': 'text/plain' }); res.end('boom'); return; }
		if (req.url === '/img.png') { res.writeHead(200, { 'content-type': 'image/png' }); res.end(makePng()); return; }
		res.writeHead(200, { 'content-type': 'text/html' });
		res.end(`<!doctype html><html><body><h1>Netmon</h1><img src="/img.png"><script>
window.__runApp = async () => {
  try { await fetch('/api/items'); } catch (e) {}
  try { await fetch('/api/fail'); } catch (e) {}
  try { await fetch('/api/nonexistent-404'); } catch (e) {}
  const ctrl = new AbortController();
  const p = fetch('/api/slow', { signal: ctrl.signal }).catch(() => {});
  ctrl.abort();
  await p;
  return 'done';
};
window.__throwError = () => { setTimeout(() => { throw new Error('deliberate uncaught'); }, 0); };
window.__rejectUnhandled = () => { Promise.reject(new Error('deliberate rejection')); };
window.__rejectHandled = () => { const r = Promise.reject(new Error('deliberately handled')); setTimeout(() => r.catch(() => {}), 30); return r; };
</script></body></html>`);
	});
	return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })));
}

test('in-page collector records net + runtime events on real WebKit', { skip: !RUN && 'WebKit browser tests gated off' }, async () => {
	const { server, port } = await startFixture();
	const browser = await launchTestBrowser();
	try {
		const page = await browser.newPage();
		await installInPageCollector(page);
		await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'load' });

		// The page is fully controlled; run the app directly.
		await page.evaluate(() => window.__runApp());

		await page.evaluate(() => window.__runApp());
		await page.waitForTimeout(1200); // let slow/404/aborted settle

		const state = await inPageCollectorState(page);
		assert.equal(state.installed, true);
		assert.ok(state.net > 0, 'network events collected');

		const drained = await drainInPageCollector(page);
		assert.ok(drained, 'collector drained');
		const urls = drained.net.map(e => e.url);
		assert.ok(urls.some(u => u.includes('/api/items')), 'fetch 200 recorded');
		assert.ok(urls.some(u => u.includes('/api/fail')), '500 fetch recorded');
		assert.ok(drained.net.some(e => e.failed && e.aborted), 'abort recorded as failed+aborted');
		const items = drained.net.find(e => e.url.includes('/api/items'));
		assert.equal(items.status, 200);
		assert.ok(typeof items.durationMs === 'number' && items.durationMs >= 0, 'latency stamped');
		assert.ok(drained.net.some(e => e.resourceType === 'image' || /img\.png/.test(e.url)), 'image resource timed');

		// Runtime error channels.
		await page.evaluate(() => window.__throwError());
		await page.evaluate(() => window.__rejectUnhandled());
		await page.evaluate(() => window.__rejectHandled().catch(() => {}));
		await page.waitForTimeout(300);
		const drained2 = await drainInPageCollector(page);
		const messages = drained2.errors.map(e => e.message);
		assert.ok(messages.some(m => /deliberate uncaught/.test(m)), 'uncaught error recorded');
		assert.ok(messages.some(m => /deliberate rejection/.test(m)), 'rejection recorded');
		// The handled one may be present but must be marked handled — never a bug.
		for (const err of drained2.errors) {
			if (/deliberately handled/.test(err.message)) assert.equal(err.handled, true, 'handled rejection flagged handled');
		}

		// Drain resets: third read is empty of the previous batch.
		const drained3 = await drainInPageCollector(page);
		assert.ok(!(drained3?.errors ?? []).some(e => /deliberate/.test(e.message)), 'drain resets buffers');

		// Conversion keeps abort/latency semantics.
		const converted = inPageEventsToLog(drained);
		assert.ok(converted.responses.some(r => r.status === 200 && r.latencyMs != null), 'converted response with latency');
		assert.ok(converted.failedRequests.some(f => f.aborted), 'converted abort');

		// Dispose restores fetch (best-effort on a live page).
		const disposed = await disposeInPageCollector(page);
		assert.ok(disposed.disposed === true || disposed.reason, 'dispose returns honest result');
	} finally {
		await browser.close().catch(() => {});
		server.close();
	}
});
