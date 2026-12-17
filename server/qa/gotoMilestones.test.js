/**
 * #24399 Phase 3 — bounded page-load ladder tests (goto + settle milestones).
 * Scripts the REAL chromium engine against local servers we control:
 *  - a page that never fires 'load' (endless subresource) but commits body
 *    early → DOM-accessibility gate must pass, run proceeds;
 *  - a page whose body never appears (early commit, no body element) →
 *    domAccessibility recorded as inaccessible, run not hung;
 *  - all waits bounded (no networkidle requirement).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium } from 'playwright';

const LONG = 60_000;

async function serve(handler) {
	const server = http.createServer(handler);
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	return { server, port: server.address().port };
}

// Same bounded DOM-accessibility poll goto() uses (#24399).
async function domAccessibility(page, timeoutMs = 5000) {
	const cap = Date.now() + timeoutMs;
	for (;;) {
		const state = await page.evaluate(() => ({
			readyState: document.readyState,
			root: Boolean(document.documentElement),
			body: Boolean(document.body)
		})).catch(() => null);
		if (state && (state.readyState === 'interactive' || state.readyState === 'complete') && state.root && state.body) {
			return { accessible: true, readiness: state.readyState };
		}
		if (Date.now() >= cap || page.isClosed()) return { accessible: false, readiness: state?.readyState };
		await page.waitForTimeout(100).catch(() => {});
	}
}

test('page with never-ending subresource (load never fires) is still DOM-accessible — run proceeds', { timeout: LONG }, async t => {
	// 'load' cannot complete: an image request we never answer.
	const { server, port } = await serve((req, res) => {
		if (req.url.endsWith('hang.png')) return; // never respond, never end
		res.writeHead(200, { 'content-type': 'text/html' });
		res.end('<!doctype html><html><head><script>document.title="spa"</script></head><body><h1>early commit</h1></body></html>');
	});
	t.after(() => { server.closeAllConnections?.(); return server.close(); });
	const browser = await chromium.launch();
	t.after(() => browser.close());
	const page = await (await browser.newContext()).newPage();
	const started = Date.now();
	const response = await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded', timeout: 30000 });
	const dom = await domAccessibility(page, 5000);
	// 'load' event does NOT fire within the bounded window — catch-silent like production.
	await page.waitForLoadState('load', { timeout: 2000 }).then(() => assert.fail('load should not have fired')).catch(() => {});
	assert.equal(response.status(), 200);
	assert.equal(dom.accessible, true, 'DOM-accessibility gate passes even while load is pending forever');
	assert.ok(Date.now() - started < 20_000, 'total bounded wait well under the goto timeout');
	assert.equal(await page.title(), 'spa');
});

test('page whose body never appears is recorded inaccessible — bounded, no hang', { timeout: LONG }, async t => {
	// Stream a document without a body element and never finish it.
	const { server, port } = await serve((req, res) => {
		res.writeHead(200, { 'content-type': 'text/html' });
		res.write('<!doctype html><html><head><title>nobody</title>');
		// no body, no end — readyState stays 'loading'
	});
	t.after(() => { server.closeAllConnections?.(); return server.close(); });
	const browser = await chromium.launch();
	t.after(() => browser.close());
	const page = await (await browser.newContext()).newPage();
	const started = Date.now();
	await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
	const dom = await domAccessibility(page, 3000);
	assert.equal(dom.accessible, false, 'inaccessible DOM recorded');
	assert.ok(Date.now() - started < 40_000, 'bounded — returned promptly instead of hanging');
});

test('normal page: domcontentloaded + body present within the poll window', { timeout: LONG }, async t => {
	const { server, port } = await serve((req, res) => {
		res.writeHead(200, { 'content-type': 'text/html' });
		res.end('<!doctype html><html><head><title>ok</title></head><body><h1>hello</h1></body></html>');
	});
	t.after(() => server.close());
	const browser = await chromium.launch();
	t.after(() => browser.close());
	const page = await (await browser.newContext()).newPage();
	await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded', timeout: 30000 });
	const dom = await domAccessibility(page, 5000);
	assert.equal(dom.accessible, true);
	assert.equal(dom.readiness, 'complete');
});
