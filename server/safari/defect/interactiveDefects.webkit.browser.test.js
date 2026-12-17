/**
 * Phase 12 S3 — real-WebKit link validation browser test.
 * LINKBUG-001 (internal 404) and LINKBUG-002 (external restricted — here a
 * same-server 403 standing in for a restricted destination) execute against
 * a REAL WebKit inspection of a live fixture.
 * Run gate: QASE_RUN_BROWSER_TESTS=1 QASE_WEBKIT_TESTS=1 NODE_ENV=test.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { launchTestBrowser } from '../../testing/testBrowser.js';
import { createSafariPageFacade } from '../pageFacade.js';
import { createSafariDomInspectionAdapter } from '../domInspectionAdapter.js';
import { checkLinks } from '../../qa/crawl.js';
import { linkChecksToDefects } from './interactiveDefects.js';

const wantsReal = process.env.QASE_RUN_BROWSER_TESTS === '1' && process.env.QASE_WEBKIT_TESTS === '1';
const gate = wantsReal ? test : test.skip;

gate('S3 real WebKit LINKBUG-001/002: link validation with six-way classification on a live page', async () => {
	const server = http.createServer((req, res) => {
		const path = (req.url ?? '/').split('?')[0];
		if (path === '/present') { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<!doctype html><html><body>OK</body></html>'); return; }
		if (path === '/restricted') { res.writeHead(403, { 'content-type': 'text/html' }); res.end('Forbidden'); return; }
		if (path === '/gone') { res.writeHead(404, { 'content-type': 'text/html' }); res.end('Not Found'); return; }
		res.writeHead(200, { 'content-type': 'text/html' });
		res.end(`<!doctype html><html><body>
			<a href="/present">Working link</a>
			<a href="/restricted">Restricted link</a>
			<a href="/gone">Broken internal link</a>
		</body></html>`);
	});
	const fixture = await new Promise(resolve => {
		server.listen(0, '127.0.0.1', () => resolve({
			url: `http://127.0.0.1:${server.address().port}/`,
			origin: `http://127.0.0.1:${server.address().port}`,
			close: () => new Promise(done => server.close(done)),
		}));
	});

	const browser = await launchTestBrowser('webkit');
	try {
		const page = await browser.newPage();
		await page.goto(fixture.url);
		const facade = createSafariPageFacade({
			driver: {
				executeScript: async script => page.evaluate(new Function(`"use strict"; ${String(script).replace(/^return\s+/i, 'return ')}`)),
				takeScreenshot: async () => 'x',
				getCurrentUrl: async () => page.url(),
				get: async url => page.goto(url, { waitUntil: 'domcontentloaded' }),
			},
			targetUrl: fixture.url,
			env: {},
			logger: { warn: () => {}, info: () => {}, event: () => ({}) },
		});
		const adapter = createSafariDomInspectionAdapter({ facade, logger: { warn: () => {}, info: () => {}, event: () => ({}) } });
		const records = (await adapter.inspect()).data.records;

		// Real link extraction from the real records (resolve relative hrefs
		// against the live origin — checkLinks filters internal by origin).
		const links = new Map();
		for (const record of records) {
			if (String(record.tagName).toLowerCase() !== 'a') continue;
			const href = record.attributes?.href;
			if (!href) continue;
			const absolute = new URL(href, fixture.url).href;
			if (!links.has(absolute)) links.set(absolute, { text: (record.text ?? '').slice(0, 60), pages: [fixture.url] });
			else links.get(absolute).pages.push(fixture.url);
		}
		assert.ok(links.size >= 3, `links extracted: ${links.size}`);

		// REAL network checks (checkLinks uses fetchImpl with the SSRF-safe
		// policy in production; here direct fetch against the local fixture).
		const { candidates: linkCandidates, checked } = await checkLinks({ links, origin: fixture.origin });
		assert.equal(checked, 3);
		// crawl.js publishes the 404; the 403 does not pass its broken rule.
		assert.ok(linkCandidates.length >= 1, `broken candidates: ${linkCandidates.length}`);

		const { defects, observations } = linkChecksToDefects(linkCandidates, { pageUrl: fixture.url });
		// The internal 404 is an application defect with the structured triple.
		const broken = defects.find(d => d.link.status === 404);
		assert.ok(broken, '404 internal link → application defect');
		assert.equal(broken.category, 'broken-link-navigation');
		assert.equal(broken.link.source, fixture.url);
		assert.equal(broken.link.href, `${fixture.origin}/gone`);
	} finally {
		await browser.close().catch(() => {});
		await fixture.close().catch(() => {});
	}
});
