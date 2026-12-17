/**
 * Phase 03 (#22429): real-Chromium verification of cancellation, closed
 * shadow-root reporting, and frame-record enrichment. Run with
 * QASE_RUN_BROWSER_TESTS=1 QASE_BROWSER_ALLOWED_PRIVATE_HOSTS=127.0.0.1.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createQaBrowser } from '../qa/browser.js';
import { runDomInspection } from './engine.js';

function server(pages) {
	const srv = http.createServer((request, response) => {
		const page = pages[request.url] ?? pages['/'];
		if (!page) { response.writeHead(404).end(); return; }
		response.writeHead(200, { 'Content-Type': 'text/html' });
		response.end(page);
	});
	return new Promise(resolve => srv.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${srv.address().port}`, close: () => new Promise(done => srv.close(done)) })));
}

const PAGE = `<!doctype html><html><head><title>Cancel + Shadow</title></head><body>
	<button id="go">Go</button>
	<my-closed-widget></my-closed-widget>
	<div id="host"></div>
	<script>
		// Closed shadow root: script-attached, invisible to page scripts.
		customElements.define('my-closed-widget', class extends HTMLElement {
			constructor() { super(); this.attachShadow({ mode: 'closed' }).innerHTML = '<button>secret</button>'; }
		});
		// Open shadow root for contrast.
		const host = document.getElementById('host');
		const openRoot = host.attachShadow({ mode: 'open' });
		openRoot.innerHTML = '<span id="in-shadow">shadow text</span>';
	</script>
</body></html>`;

test('cancellation preserves partial records; closed shadow roots reported; frame records enriched', { timeout: 120_000 }, async () => {
	if (process.env.QASE_RUN_BROWSER_TESTS !== '1') return;
	const { url, close } = await server({ '/': PAGE });
	const session = { id: 'run-cancel-browser-1', projectId: 'prj', mode: 'qa', activities: [], domInspections: [] };
	const store = { commit: async (s, type, payload) => (s.lastCommit = { type, payload }, s), addActivity: () => {} };
	const browser = await createQaBrowser({
		session: { targetUrl: url + '/', id: session.id, projectId: session.projectId },
		env: { ...process.env, QASE_BROWSER_ALLOWED_ORIGINS: url, QASE_LOG_LEVEL: 'warn' }
	});
	try {
		const { page, log } = await browser.openPage(url + '/');
		await browser.goto(page, url + '/', log, { quietMs: 100 });

		// 1) Full (uncancelled) inspection: closed roots reported, open tree walked.
		const full = await runDomInspection({ session, runStore: store, bridge: browser, page, url: url + '/', limits: { quietMs: 100 } });
		assert.equal(full.status.inspectionStatus, 'completed');
		assert.equal(full.shadow.closedRoots.length, 1, 'closed root detected');
		assert.match(full.shadow.closedRoots[0].hostSelector, /my-closed-widget/i);
		assert.match(full.shadow.closedRoots[0].reason, /closed/i);
		assert.ok(full.shadow.trees.length >= 1, 'open shadow tree walked');
		assert.match(full.shadow.closedRootsNote, /invisible/i);

		// 2) Cancelled inspection: status cancelled, partial elements preserved.
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 250);
		const cancelled = await runDomInspection({
			session: { ...session, id: 'run-cancel-browser-2' }, runStore: store, bridge: browser, page,
			url: url + '/', limits: { quietMs: 150 }, signal: controller.signal,
		});
		assert.equal(cancelled.status.inspectionStatus, 'cancelled');
		assert.ok(cancelled.elements.length >= 1, `partial elements preserved (${cancelled.elements.length})`);
		assert.ok(cancelled.events.some(event => event.kind === 'cancelled'));
		assert.equal(cancelled.metadata.lifecycle, 'cancelled');
	} finally {
		await browser.close();
		await close();
	}
});

const FRAMES_PAGE = `<!doctype html><html><head><title>Frames</title></head><body>
	<button id="go">Go</button>
	<iframe src="/frame" id="f1" name="frame-one"></iframe>
</body></html>`;
const FRAME_INNER = `<!doctype html><html><head><title>Inner</title></head><body>
	<a href="#" id="inner-link">Inner link</a>
</body></html>`;

test('frame element records are enriched with cssSelector and frame linkage', { timeout: 120_000 }, async () => {
	if (process.env.QASE_RUN_BROWSER_TESTS !== '1') return;
	const { url, close } = await server({ '/': FRAMES_PAGE, '/frame': FRAME_INNER });
	const session = { id: 'run-frames-browser-1', projectId: 'prj', mode: 'qa', activities: [], domInspections: [] };
	const store = { commit: async (s, type, payload) => (s.lastCommit = { type, payload }, s), addActivity: () => {} };
	const browser = await createQaBrowser({
		session: { targetUrl: url + '/', id: session.id, projectId: session.projectId },
		env: { ...process.env, QASE_BROWSER_ALLOWED_ORIGINS: url, QASE_LOG_LEVEL: 'warn' }
	});
	try {
		const { page, log } = await browser.openPage(url + '/');
		await browser.goto(page, url + '/', log, { quietMs: 200 });
		const result = await runDomInspection({ session, runStore: store, bridge: browser, page, url: url + '/', limits: { quietMs: 200 } });
		// Frame inspection ran: at least one inspected frame with element records.
		assert.ok(result.frames.inspected.length >= 1, `frames inspected: ${result.frames.inspected.map(f => f.frameUrl).join(', ')}`);
		const frameElements = result.frames.elements;
		assert.ok(frameElements.length >= 1, `frame element records present (${frameElements.length})`);
		// #22429: every frame record carries a cssSelector.
		for (const record of frameElements) {
			assert.ok(record.cssSelector, `frame record ${record.elementId} carries a cssSelector`);
			assert.ok(record.frameId, 'frame record carries its frameId');
		}
		const innerLink = frameElements.find(r => r.attributes?.id === 'inner-link');
		assert.ok(innerLink, 'the inner link is among the frame records');
		assert.equal(innerLink.cssSelector, '#inner-link');
	} finally {
		await browser.close();
		await close();
	}
});
