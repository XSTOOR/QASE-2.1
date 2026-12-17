/**
 * Real-Chromium verification of the DOMContextService wiring (Phase 04 A, #22498).
 *
 * Serves a local page with one same-origin iframe and one open shadow root,
 * runs the actual inspection engine, and asserts the payload's context tree
 * and record context ids.
 *
 * Gated behind QASE_RUN_BROWSER_TESTS=1 QASE_BROWSER_ALLOWED_PRIVATE_HOSTS=127.0.0.1
 * (same convention as every other real-browser suite in this codebase).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { runDomInspection } from './engine.js';

const runBrowserTests = process.env.QASE_RUN_BROWSER_TESTS === '1';
const html = `<!doctype html>
<html><head><title>Phase 04 A context tree</title></head>
<body>
  <h1>Host page</h1>
  <iframe id="embedded" src="/frame" title="embedded frame"></iframe>
  <my-widget id="widget"></my-widget>
  <script>
    const root = document.getElementById('widget').attachShadow({ mode: 'open' });
    root.innerHTML = '<div><button id="inner">Inside Shadow</button></div>';
  </script>
</body></html>`;
const frameHtml = `<!doctype html>
<html><head><title>frame</title></head><body><p>frame content</p><a href="/other">frame link</a></body></html>`;

async function startServer() {
	const server = http.createServer((req, res) => {
		if (req.url === '/frame') { res.writeHead(200, { 'content-type': 'text/html' }); res.end(frameHtml); return; }
		res.writeHead(200, { 'content-type': 'text/html' }); res.end(html);
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	return { server, url: `http://127.0.0.1:${server.address().port}/` };
}

test('inspection payload exposes a page→frame/shadow context tree with record membership', { skip: !runBrowserTests }, async () => {
	const { createQaBrowser } = await import('../qa/browser.js');
	const { server, url } = await startServer();
	let browser;
	try {
		browser = await createQaBrowser({
			env: { ...process.env, QASE_BROWSER_ALLOWED_ORIGINS: url, QASE_LOG_LEVEL: 'warn', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' },
			headless: true,
			// Phase 02 createQaBrowser requires a runtime-policy session shape.
			session: { targetUrl: url, id: 'RUN-P04A-1', projectId: 'PRJ-P04A' },
		});
		const { page, log } = await browser.openPage(url);
		await browser.goto(page, url, log, { quietMs: 100 });

		const payload = await runDomInspection({
			session: { projectId: 'PRJ-P04A', id: 'RUN-P04A-1', domInspections: [] },
			runStore: { commit: async () => ({}), addActivity: async () => ({}) },
			bridge: { connectionInfo: () => ({ browserName: 'Chromium', browserVersion: 'test', engine: 'chromium' }) },
			page, url,
			env: {},
		});

		assert.ok(payload.contexts, 'payload lacks the contexts section');
		const tree = payload.contexts.tree;
		assert.equal(tree.length, 1, 'exactly one page context');
		const pageCtx = tree[0];
		assert.match(pageCtx.contextId, /^ctx-page-1$/);
		assert.equal(pageCtx.kind, 'page');

		const childKinds = pageCtx.children.map(c => c.kind).sort();
		assert.deepEqual(childKinds, ['frame', 'shadow'], 'one frame context + one shadow context under the page');
		const frameCtx = pageCtx.children.find(c => c.kind === 'frame');
		const shadowCtx = pageCtx.children.find(c => c.kind === 'shadow');
		assert.ok(frameCtx.contextId, 'frame context has an id');
		assert.equal(shadowCtx.hostId, 'sh1');

		// Frame context completed with its element count; shadow context completed.
		assert.equal(frameCtx.status, 'completed');
		assert.ok(frameCtx.elementCount > 0, 'frame context has a nonzero element count');
		assert.equal(shadowCtx.status, 'completed');
		assert.ok(shadowCtx.elementCount > 0, 'shadow context has a nonzero element count');

		// Every element record carries contextId + parentContextId and belongs
		// to a context that exists in the tree.
		const contextIds = new Set([pageCtx.contextId, frameCtx.contextId, shadowCtx.contextId]);
		const unreachable = new Set();
		const treeContexts = pageCtx.children.map(c => c.contextId);
		for (const record of payload.elements) {
			assert.ok(typeof record.contextId === 'string' && record.contextId, `record ${record.elementId} has a contextId`);
			assert.ok(contextIds.has(record.contextId) || treeContexts.includes(record.contextId) || unreachable.has(record.contextId),
				`record ${record.elementId} contextId ${record.contextId} not in tree`);
			assert.ok(record.parentContextId === null || typeof record.parentContextId === 'string');
		}

		// Frame records belong to the frame context, shadow records to the
		// shadow context, main-doc records to the page context.
		const frameRecords = payload.frames.elements.filter(r => r.frameId === frameCtx.frameId);
		assert.ok(frameRecords.length > 0, 'frame records present');
		assert.ok(frameRecords.some(r => r.contextId === frameCtx.contextId), 'frame records carry the frame context id');
		const shadowRecords = payload.elements.filter(r => r.shadowHostSelector);
		assert.ok(shadowRecords.length > 0, 'shadow records present');
		assert.ok(shadowRecords.some(r => r.contextId === shadowCtx.contextId), 'shadow records carry the shadow context id');

		// Frames/summaries carry context ids for compatibility.
		assert.ok(payload.frames.inspected.every(entry => entry.contextId), 'frames.inspected entries carry contextId');
		assert.ok(payload.shadow.trees.every(t => t.contextId), 'shadow.trees entries carry contextId');

		// Re-inspection of the unchanged page yields identical context shapes.
		const second = await runDomInspection({
			session: { projectId: 'PRJ-P04A', id: 'RUN-P04A-2', domInspections: [] },
			runStore: { commit: async () => ({}), addActivity: async () => ({}) },
			bridge: { connectionInfo: () => ({ browserName: 'Chromium', browserVersion: 'test', engine: 'chromium' }) },
			page, url,
			env: {},
		});
		const firstCounts = tree.map(c => [c.kind, c.elementCount, c.children.length]);
		const secondCounts = second.contexts.tree.map(c => [c.kind, c.elementCount, c.children.length]);
		assert.deepEqual(secondCounts, firstCounts, 'context tree shape is stable across re-inspection');
	} finally {
		if (browser?.close) await browser.close().catch(() => {});
		await new Promise(resolve => server.close(resolve));
	}
});
