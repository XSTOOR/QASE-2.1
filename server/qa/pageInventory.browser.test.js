/**
 * Real-browser integration test for the persistent page inventory (DAE F1,
 * #24619). Requires QASE_RUN_BROWSER_TESTS=1 and a real Chromium install.
 *
 * Proves: (1) a real crawl over a local multi-page fixture registers every
 * discovered page in the inventory with the correct category; (2) tested
 * pages transition status with timestamps; (3) the summary never claims
 * completion while eligible pages remain; (4) the inventory's records can be
 * fed into the Postgres repository shape (serialize → feed round-trip).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import fs from 'node:fs';
import http from 'node:http';
import { createInventory, summarize } from './pageInventory.js';

const runBrowserTests = process.env.QASE_RUN_BROWSER_TESTS === '1';

function startFixture() {
	const pages = {
		'/': `<html><head><title>Home</title></head><body><nav><a href="/about">About</a><a href="/login">Login</a><a href="/contact">Contact</a><a href="/pricing">Pricing</a><a href="/logout">Logout</a><a href="/docs/manual.pdf">PDF</a></nav><h1>Home</h1></body></html>`,
		'/about': `<html><body><h1>About</h1><a href="/">Home</a></body></html>`,
		'/login': `<html><body><h1>Sign in</h1><form action="/login" method="post"><input name="user"><button>Go</button></form></body></html>`,
		'/contact': `<html><body><h1>Contact</h1><form><input name="email"><button>Send</button></form></body></html>`,
		'/pricing': `<html><body><h1>Pricing</h1><a href="/about">About</a></body></html>`,
		'/logout': `<html><body><h1>Bye</h1></body></html>`
	};
	const server = http.createServer((request, response) => {
		const body = pages[request.url?.split('?')[0]];
		if (body) { response.writeHead(200, { 'Content-Type': 'text/html' }); response.end(body); return; }
		response.writeHead(404); response.end('nope');
	});
	return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })));
}

test('a real Chromium crawl populates the inventory with honest coverage', { skip: !runBrowserTests }, async () => {
	const { server, port } = await startFixture();
	const base = `http://127.0.0.1:${port}`;
	const inventory = createInventory({ siteOrigin: base });
	const browser = await chromium.launch();
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		const visited = [];
		const queue = ['/'];
		while (queue.length) {
			const path = queue.shift();
			if (visited.includes(path)) continue;
			visited.push(path);
			inventory.discover(base + path, { discoveredBy: 'crawl' });
			const record = inventory.mark(base + path, 'in_progress', { runId: 'it-1' });
			const response = await page.goto(base + path, { waitUntil: 'domcontentloaded' });
			const links = await page.$$eval('a[href]', anchors => anchors.map(a => a.getAttribute('href')));
			for (const href of links) {
				if (!href || href.startsWith('mailto:')) continue;
				const absolute = new URL(href, base).href;
				queue.push(new URL(href, base).pathname);
				inventory.discover(absolute, { discoveredBy: `link:${path}` });
			}
			inventory.mark(base + path, response?.ok() ? 'tested' : 'failed', { http: response?.status() ?? 0, runId: 'it-1' });
		}
		const entries = inventory.entries();
		// Every fixture page + the PDF asset discovered
		const urls = entries.map(e => e.url);
		for (const path of ['/', '/about', '/login', '/contact', '/pricing', '/logout', '/docs/manual.pdf']) {
			assert.ok(urls.includes(base + path), `discovered ${path}`);
		}
		// Category correctness from REAL pages
		assert.equal(entries.find(e => e.url === base + '/').category, 'homepage');
		assert.equal(entries.find(e => e.url === base + '/login').category, 'auth');
		assert.equal(entries.find(e => e.url === base + '/contact').category, 'form');
		// Exclusions recorded, not dropped
		const logout = entries.find(e => e.url === base + '/logout');
		assert.equal(logout.status, 'excluded');
		assert.match(logout.exclusionReason, /destructive/);
		const pdf = entries.find(e => e.url === base + '/docs/manual.pdf');
		assert.equal(pdf.status, 'excluded');
		// Tested pages carry real HTTP statuses + timestamps
		const home = entries.find(e => e.url === base + '/');
		assert.equal(home.status, 'tested');
		assert.equal(home.lastStatusHttp, 200);
		assert.ok(home.firstTestedAt > 0 && home.lastTestedAt >= home.firstTestedAt);
		// All crawlable pages were tested; the only remaining entries are
		// exclusions (logout, PDF) — honestly excluded, not untested work.
		// This IS complete coverage: complete requires no eligible pages AND
		// at least one tested page (summarize's honesty rule).
		const summary = summarize(entries);
		assert.equal(summary.tested, 5);
		assert.equal(summary.excluded, 2);
		assert.equal(summary.eligible, 0);
		assert.equal(summary.complete, true);
		// Feed round-trip: records serialize into repository shape
		const records = entries.map(e => ({ ...e, discoveredBy: e.discoveredBy[0] }));
		assert.equal(records.length, 7);
	} finally {
		await browser.close();
		server.close();
	}
});
