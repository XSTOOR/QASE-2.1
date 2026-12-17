/**
 * SF4 (#23276): infinite scroll validation on REAL WebKit (Safari engine).
 * Gated: QASE_RUN_BROWSER_TESTS=1 QASE_WEBKIT_TESTS=1 NODE_ENV=test
 * QASE_BROWSER_ALLOWED_PRIVATE_HOSTS=127.0.0.1
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { launchTestBrowser, wantsWebKit } from '../testing/testBrowser.js';
import { validateInfiniteScroll, SCROLL_STATUSES } from './infiniteScroll.js';

const GATE = process.env.QASE_RUN_BROWSER_TESTS === '1' && process.env.QASE_WEBKIT_TESTS === '1' && process.env.NODE_ENV === 'test';
const skipReason = !GATE || !wantsWebKit ? 'requires QASE_RUN_BROWSER_TESTS=1 QASE_WEBKIT_TESTS=1' : false;

const SCROLL_PAGE = `<!doctype html><html><head><style>
main { height: auto; }
.batch { height: 300px; border: 1px solid #ccc; margin: 8px 0; }
</style></head><body><main id="feed">
<div class="batch">Batch 1 — items one</div>
<div class="batch">Batch 2 — items two</div>
<div class="batch">Batch 3 — items three</div>
<div class="load-more sentinel" id="sentinel" style="height:40px">Loading more…</div>
</main>
<script>
const feed = document.getElementById('feed');
const sentinel = document.getElementById('sentinel');
let batches = 3;
let guard = 0;
const observer = new IntersectionObserver((entries) => {
  if (!entries.some(e => e.isIntersecting)) return;
  if (guard > 3) return; // healthy: stops after a few loads
  guard += 1;
  const div = document.createElement('div');
  div.className = 'batch';
  div.textContent = 'Batch ' + (++batches) + ' — dynamic items ' + batches;
  feed.insertBefore(div, sentinel);
}, { rootMargin: '0px 600px' });
observer.observe(sentinel);
</script>
</body></html>`;

const STUCK_PAGE = `<!doctype html><html><head><style>
.batch { height: 300px; border: 1px solid #ccc; margin: 8px 0; }
</style></head><body><main id="feed">
<div class="batch">Batch 1</div>
<div class="batch">Batch 2</div>
<div class="loading spinner" id="sentinel" style="height:40px">Loading…</div>
</main>
<script>
// A page whose sentinel NEVER resolves (no content ever arrives).
</script>
</body></html>`;

const ENDED_PAGE = `<!doctype html><html><body><main id="feed">
<div style="height:300px">One item</div>
</main>
<script>window.scrollTo(0, document.documentElement.scrollHeight);</script>
</body></html>`;

function serve(pages) {
	return new Promise(resolve => {
		const server = http.createServer((req, res) => {
			const html = pages[req.url] ?? pages['/'];
			res.writeHead(200, { 'content-type': 'text/html' });
			res.end(html);
		});
		server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
	});
}

test('SF4 healthy infinite scroll — real WebKit, content loads per cycle', { skip: skipReason }, async () => {
	const { server, port } = await serve({ '/': SCROLL_PAGE });
	let browser = null;
	try {
		browser = await launchTestBrowser('webkit');
		const page = await browser.newPage();
		await page.setViewportSize({ width: 400, height: 500 });
		await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded' });
		const record = await validateInfiniteScroll({ page, options: { maxIterations: 4, settleMs: 700 }, runtimeFacts: { browser: 'webkit', engine: 'webkit', pageUrl: page.url() } });
		assert.equal(record.status, SCROLL_STATUSES.MORE_CONTENT_LOADED, `healthy scroll should load content: ${record.reason}`);
		assert.ok(record.cycles.some(c => c.newContent), 'at least one cycle appended new content');
		assert.ok(record.reproduction.length >= 2, 'reproduction steps recorded');
	} finally {
		await browser?.close?.().catch(() => {});
		server.close();
	}
});

test('SF4 stuck loading loop — real WebKit, sentinel never resolves', { skip: skipReason }, async () => {
	const { server, port } = await serve({ '/': STUCK_PAGE });
	let browser = null;
	try {
		browser = await launchTestBrowser('webkit');
		const page = await browser.newPage();
		await page.setViewportSize({ width: 400, height: 500 });
		await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded' });
		const record = await validateInfiniteScroll({ page, options: { maxIterations: 4, settleMs: 300 }, runtimeFacts: { browser: 'webkit', engine: 'webkit' } });
		assert.equal(record.status, SCROLL_STATUSES.LOADING_LOOP, `stuck sentinel should be flagged: ${record.reason} (${record.status})`);
	} finally {
		await browser?.close?.().catch(() => {});
		server.close();
	}
});

test('SF4 ended page — real WebKit, no sentinel, no more content (honest skip)', { skip: skipReason }, async () => {
	const { server, port } = await serve({ '/': ENDED_PAGE });
	let browser = null;
	try {
		browser = await launchTestBrowser('webkit');
		const page = await browser.newPage();
		await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded' });
		const record = await validateInfiniteScroll({ page, options: { maxIterations: 3, settleMs: 200 }, runtimeFacts: { browser: 'webkit', engine: 'webkit' } });
		assert.equal(record.status, SCROLL_STATUSES.NO_MORE_CONTENT, `finite page should be an honest observation, not a finding: ${record.reason} (${record.status})`);
	} finally {
		await browser?.close?.().catch(() => {});
		server.close();
	}
});
