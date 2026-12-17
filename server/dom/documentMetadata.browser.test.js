/**
 * Browser-gated test for Phase 03 (#22426): full runDomInspection against a
 * real Chromium page — document facts + metadata contract end-to-end, with a
 * Phase 02 bridge shape (createQaBrowser result) supplying connectionInfo().
 * Run with QASE_RUN_BROWSER_TESTS=1 QASE_BROWSER_ALLOWED_PRIVATE_HOSTS=127.0.0.1.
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

const PAGE = `<!doctype html><html><head><title>Metadata Contract</title></head><body>
<form><label for="u">User</label><input id="u" name="email" type="text"><input id="pw" name="password" type="password" value="hunter2"></form>
<button id="go">Go</button></body></html>`;

test('runDomInspection metadata contract against real Chromium + Phase 02 bridge', { timeout: 120_000 }, async () => {
	if (process.env.QASE_RUN_BROWSER_TESTS !== '1') return;
	const { url, close } = await server({ '/': PAGE });
	const session = { id: 'run-docmeta-1', projectId: 'prj-docmeta', mode: 'qa', activities: [] };
	const store = { commit: async (s, type, payload) => (s.lastCommit = { type, payload }, s), addActivity: () => {} };
	const browser = await createQaBrowser({
		session: { targetUrl: url + '/', id: session.id, projectId: session.projectId },
		env: { ...process.env, QASE_BROWSER_ALLOWED_ORIGINS: url, QASE_LOG_LEVEL: 'warn' }
	});
	try {
		const { page, log } = await browser.openPage(url + '/');
		await browser.goto(page, url + '/', log, { quietMs: 100 });
		const result = await runDomInspection({ session, runStore: store, bridge: browser, page, url: url + '/', limits: { quietMs: 100 } });

		// Document facts from the live page.
		assert.equal(result.document.doctype.name, 'html');
		assert.equal(result.document.title, 'Metadata Contract');
		assert.equal(result.document.readyState, 'complete');
		assert.equal(result.document.url, url + '/');

		// Metadata contract through the Phase 02 connection result.
		assert.equal(result.metadata.browserName, 'Chromium');
		assert.ok(result.metadata.browserVersion, `browserVersion present (${result.metadata.browserVersion})`);
		assert.equal(result.metadata.browserEngine, 'chromium');
		assert.equal(result.metadata.projectId, session.projectId);
		assert.equal(result.metadata.runId, session.id);
		assert.ok(result.metadata.viewport?.width > 0 && result.metadata.viewport?.height > 0, `viewport present (${JSON.stringify(result.metadata.viewport)})`);
		assert.equal(result.metadata.lifecycle, 'completed');

		// Inspection completed and the password never persisted.
		assert.equal(result.status.inspectionStatus, 'completed');
		const serialized = JSON.stringify(result.elements);
		assert.ok(!serialized.includes('hunter2'), 'password value never in element records');
		assert.ok(session.lastCommit?.payload?.inspection?.document?.title === 'Metadata Contract', 'document facts survive the commit');
	} finally {
		await browser.close();
		await close();
	}
});
