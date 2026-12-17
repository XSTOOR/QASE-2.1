/**
 * Browser-gated integration tests for frames, Shadow DOM, dynamic pages and
 * honest statuses (Phase 3.4). Run with QASE_RUN_BROWSER_TESTS=1.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium } from 'playwright';
import { extractDomHierarchy } from './extract.js';
import { enumerateFrames, inspectFrame } from './frames.js';
import { inspectShadowDom } from './shadow.js';
import { settleDom, inspectAfterSettle } from './settle.js';
import { computeStatus } from './status.js';

function server(pages) {
	const srv = http.createServer((request, response) => {
		let page = pages[request.url] ?? pages['/'];
		// Allow fixtures to pin an explicit status/body, e.g. '/gone': { __status: 404, __body: '' }
		if (page && typeof page === 'object' && ('__status' in page || '__body' in page)) {
			response.writeHead(page.__status ?? 200, { 'Content-Type': 'text/html' });
			response.end(page.__body ?? '');
			return;
		}
		if (!page) { response.writeHead(404).end(); return; }
		response.writeHead(200, { 'Content-Type': 'text/html' });
		response.end(page);
	});
	return new Promise(resolve => srv.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${srv.address().port}`, close: () => new Promise(done => srv.close(done)) })));
}

test('elements inside an accessible same-origin iframe are extracted and frame-associated; unreachable frames are honest skips', { timeout: 60_000 }, async () => {
	if (process.env.QASE_RUN_BROWSER_TESTS !== '1') return;
	const { url, close } = await server({
		'/': `<!doctype html><html><body><h1>Main</h1><iframe id="f1" src="/embed"></iframe><iframe id="f2" src="/gone"></iframe></body></html>`,
		'/embed': `<!doctype html><html><body><button id="inside">In Frame</button></body></html>`,
		// /gone → explicit empty 404 (the helper's '/' fallback would otherwise
		// serve the main page at /gone, which the Phase 04 (#22500) recursion
		// legitimately walks into — a self-referential fixture, not an error).
		'/gone': { __status: 404, __body: '' },
	});
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		await page.goto(url, { waitUntil: 'domcontentloaded' });
		await page.waitForTimeout(300); // let the iframe load
		const { iframes, skipped } = await enumerateFrames(page);
		assert.ok(iframes.length >= 1, 'the loaded iframe maps to a Playwright frame');
		assert.equal(iframes[0].frameUrl.endsWith('/embed'), true);
		// The 404 iframe either never gained a frame (skipped) or gained an
		// error frame; both are recorded, never forced.
		assert.equal(iframes.length + skipped.length, 2, 'every iframe is accounted for');
		for (const skip of skipped) assert.match(skip.reason, /skipped|did not load|cross-origin|reachable/);
		// Frame content extraction through the Playwright frame.
		const embedFrame = page.frames().find(f => f.url().endsWith('/embed'));
		const frameRecords = await inspectFrame(embedFrame, { frameId: iframes[0].frameId });
		assert.ok(frameRecords.some(r => r.attributes?.id === 'inside'), 'in-frame button extracted');
		assert.ok(frameRecords.every(r => typeof r.frameId === 'string' && r.frameId.length > 0), 'every record carries a frame id');
		// The frame id must match what enumerateFrames reported.
		assert.ok(frameRecords.every(r => r.frameId === String(iframes[0].frameId)), 'frame association matches the enumerated frame');
	} finally { await browser.close(); await close(); }
});

test('open shadow-root elements are extracted with host linkage', { timeout: 60_000 }, async () => {
	if (process.env.QASE_RUN_BROWSER_TESTS !== '1') return;
	const { url, close } = await server({
		'/': `<!doctype html><html><body>
<div id="host"></div>
<script>
  const root = document.getElementById('host');
  root.attachShadow({ mode: 'open' });
  const btn = document.createElement('button');
  btn.textContent = 'Shadow Go';
  root.shadowRoot.appendChild(btn);
</script>
</body></html>`,
	});
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		await page.goto(url);
		const { shadowTrees } = await inspectShadowDom(page);
		assert.equal(shadowTrees.length, 1);
		assert.equal(shadowTrees[0].hostSelector, '#host');
		assert.ok(shadowTrees[0].records.some(r => r.tagName === 'button' && r.text === 'Shadow Go'));
		assert.ok(shadowTrees[0].records.every(r => r.shadowHostElementId === 'sh1'), 'host linkage preserved');
	} finally { await browser.close(); await close(); }
});

test('JS-rendered SPA yields a complete inventory after controlled settle, bounded, timestamped', { timeout: 60_000 }, async () => {
	if (process.env.QASE_RUN_BROWSER_TESTS !== '1') return;
	const { url, close } = await server({
		'/': `<!doctype html><html><body><div id="root">Loading…</div>
<script>
  setTimeout(() => {
    document.getElementById('root').innerHTML = '<button id="late">Late Button</button><a href="/x" id="late-link">Late Link</a>';
  }, 250);
</script></body></html>`,
	});
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		await page.goto(url, { waitUntil: 'domcontentloaded' });
		const started = Date.now();
		const { records, dynamic } = await inspectAfterSettle(page, { quietMs: 250, extractor: extractDomHierarchy });
		const total = Date.now() - started;
		// The late content appears only after ~250ms; the settle window catches it.
		assert.ok(records.some(r => r.attributes?.id === 'late'), 'late-rendered button captured');
		assert.ok(records.some(r => r.attributes?.id === 'late-link'), 'late-rendered link captured');
		assert.ok(dynamic.settled, 'page went quiet');
		// Bounded: no fixed sleeps — the whole flow fits in a few quiet windows.
		assert.ok(total < 8000, `bounded settle (took ${total}ms)`);
	} finally { await browser.close(); await close(); }
});

test('churning DOM is bounded and reported, never an infinite wait', { timeout: 60_000 }, async () => {
	if (process.env.QASE_RUN_BROWSER_TESTS !== '1') return;
	const { url, close } = await server({
		'/': `<!doctype html><html><body><div id="root"></div>
<script>
  let n = 0;
  setInterval(() => { document.getElementById('root').innerHTML = '<p>tick ' + (++n) + '</p>'; }, 50);
</script></body></html>`,
	});
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		await page.goto(url, { waitUntil: 'domcontentloaded' });
		const started = Date.now();
		const result = await settleDom(page, { quietMs: 200 });
		const total = Date.now() - started;
		assert.equal(result.settled, false, 'churn is detected, not faked');
		assert.ok(result.mutations > 0, 'mutations counted');
		assert.ok(total < 8000, `bounded even under churn (took ${total}ms)`);
	} finally { await browser.close(); await close(); }
});

test('depth limit excludes deep nodes with honest PARTIAL status and counts', { timeout: 60_000 }, async () => {
	if (process.env.QASE_RUN_BROWSER_TESTS !== '1') return;
	// 40 nested divs — deeper than maxDepth 8.
	const deep = `<div>${'<div>'.repeat(40)}<button id="deep-btn">Deep</button>${'</div>'.repeat(40)}</div>`;
	const { url, close } = await server({ '/': `<!doctype html><html><body>${deep}</body></html>` });
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		await page.goto(url);
		const { records, counts, stopped } = await extractDomHierarchy(page, { maxDepth: 8 });
		assert.equal(stopped, 'depth-limit');
		assert.ok(counts.uninspected > 0, 'excluded nodes counted');
		assert.ok(counts.inspected < counts.discovered);
		assert.ok(!records.some(r => r.attributes?.id === 'deep-btn'), 'the deepest button is honestly excluded');
		const status = computeStatus({ counts, skipped: [], failures: [] });
		assert.equal(status.inspectionStatus, 'partially completed');
		assert.match(status.reasons[0], /Traversal limit reached/);
	} finally { await browser.close(); await close(); }
});

test('mid-inspection navigation → the extract throws a coded error and status is honest, not COMPLETED', { timeout: 60_000 }, async () => {
	if (process.env.QASE_RUN_BROWSER_TESTS !== '1') return;
	const { url, close } = await server({
		'/': `<!doctype html><html><body><p>go</p></body></html>`,
		'/next': `<!doctype html><html><body><p>arrived</p></body></html>`,
	});
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		await page.goto(url, { waitUntil: 'domcontentloaded' });
		// Fire a navigation DURING the extraction evaluate.
		const racing = extractDomHierarchy(page);
		racing.catch(() => {}); // keep the racing promise from becoming an unhandled rejection
		await page.evaluate(() => { location.href = '/next'; }).catch(() => {});
		const failure = await racing.then(() => null, error => error);
		// Either the walk completed before the context was destroyed (it read a
		// consistent pre-navigation DOM — fine) or it failed with a coded error.
		if (failure) {
			assert.equal(failure.code, 'DOM_EXTRACT_FAILED');
			assert.equal(failure.navigation, true);
			const status = computeStatus({ counts: { discovered: 0, inspected: 0, uninspected: 0 }, failures: [{ reason: failure.message }], criticalFailure: `The page navigated mid-inspection: ${failure.message}` });
			assert.equal(status.inspectionStatus, 'failed');
			assert.match(status.reasons[0], /navigated mid-inspection/);
		} else {
			// The walk raced ahead of the navigation and read a consistent DOM.
			// A post-navigation inspection must still work (retry once if the
			// context was mid-destroy).
			const after = await extractDomHierarchy(page).catch(() => null) ?? await new Promise(resolve => setTimeout(async () => resolve(await extractDomHierarchy(page)), 300));
			assert.ok(after.records.length > 0, 'post-navigation inspection works');
		}
	} finally { await browser.close(); await close(); }
});
