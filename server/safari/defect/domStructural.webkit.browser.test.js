/**
 * Phase 12 S2 — real-WebKit structural defect detection browser test.
 * DOMBUG-001 (duplicate ids) and DOMBUG-002 (missing expected element,
 * oracle-gated) execute against a REAL WebKit inspection pass.
 * Run gate: QASE_RUN_BROWSER_TESTS=1 QASE_WEBKIT_TESTS=1 NODE_ENV=test.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { launchTestBrowser } from '../../testing/testBrowser.js';
import { createSafariPageFacade } from '../pageFacade.js';
import { createSafariDomInspectionAdapter } from '../domInspectionAdapter.js';
import { identificationDiagnostics } from '../../dom/diagnostics.js';
import { diagnosticsToCandidates, detectMissingExpectedElements } from './domStructural.js';

const wantsReal = process.env.QASE_RUN_BROWSER_TESTS === '1' && process.env.QASE_WEBKIT_TESTS === '1';
const gate = wantsReal ? test : test.skip;

function startServer(pages) {
	const server = http.createServer((req, res) => {
		const path = (req.url ?? '/').split('?')[0];
		const page = pages[path] ?? pages['/'];
		res.writeHead(200, { 'content-type': 'text/html' });
		res.end(page);
	});
	return new Promise(resolve => {
		server.listen(0, '127.0.0.1', () => resolve({
			url: `http://127.0.0.1:${server.address().port}/`,
			close: () => new Promise(done => server.close(done)),
		}));
	});
}

function facadeOver(page, baseUrl) {
	return createSafariPageFacade({
		driver: {
			executeScript: async script => page.evaluate(new Function(`"use strict"; ${String(script).replace(/^return\s+/i, 'return ')}`)),
			takeScreenshot: async () => 'x',
			getCurrentUrl: async () => page.url(),
			get: async url => page.goto(url, { waitUntil: 'domcontentloaded' }),
		},
		targetUrl: baseUrl,
		env: {},
		logger: { warn: () => {}, info: () => {}, event: () => ({}) },
	});
}
const adapterOver = facade => createSafariDomInspectionAdapter({ facade, logger: { warn: () => {}, info: () => {}, event: () => ({}) } });

gate('S2 real WebKit DOMBUG-001: duplicate HTML ids identified from a live inspection', async () => {
	const fixture = await startServer({
		'/': `<!doctype html><html><head><title>S2 fixture</title></head><body>
			<button id="save-btn" type="button">Save A</button>
			<button id="save-btn" type="button">Save B</button>
			<button type="button">Nameless</button>
		</body></html>`,
	});
	const browser = await launchTestBrowser('webkit');
	try {
		const page = await browser.newPage();
		await page.goto(fixture.url);
		const records = (await adapterOver(facadeOver(page, fixture.url)).inspect()).data.records;
		assert.ok(records.length >= 4, `real records: ${records.length}`);

		const diagnostics = identificationDiagnostics(records, new Map());
		const kinds = diagnostics.map(d => d.kind);
		assert.ok(kinds.includes('duplicate-id'), `duplicate-id emitted: ${kinds.join(',')}`);

		const { candidates } = diagnosticsToCandidates(diagnostics, { pageUrl: fixture.url });
		const dup = candidates.find(c => c.data.defectKind === 'duplicate-id');
		assert.ok(dup, 'duplicate-id converted to a candidate');
		assert.equal(dup.severity, 'medium', 'capped — identification risk is not user impact');
		assert.equal(dup.data.elementIds.length, 2);

		const nameless = candidates.find(c => c.data.defectKind === 'missing-accessible-name');
		assert.ok(nameless, 'nameless interactive element detected');
		assert.equal(nameless.severity, 'medium');
	} finally {
		await browser.close().catch(() => {});
		await fixture.close().catch(() => {});
	}
});

gate('S2 real WebKit DOMBUG-002: missing expected element detected with an approved oracle; no oracle = no candidates', async () => {
	const fixture = await startServer({
		'/': `<!doctype html><html><body><button id="present-btn" type="button">Present</button></body></html>`,
	});
	const browser = await launchTestBrowser('webkit');
	try {
		const page = await browser.newPage();
		await page.goto(fixture.url);
		const records = (await adapterOver(facadeOver(page, fixture.url)).inspect()).data.records;

		const withoutOracle = detectMissingExpectedElements(records, null, { pageUrl: fixture.url });
		assert.equal(withoutOracle.candidates.length, 0);
		assert.match(withoutOracle.skipped.reason, /never invent/);

		const withOracle = detectMissingExpectedElements(records, {
			source: 'approved',
			elements: [{ selector: '#present-btn', description: 'Primary action' }, { selector: '#absent-widget', description: 'Checkout widget' }],
		}, { pageUrl: fixture.url });
		assert.equal(withOracle.candidates.length, 1);
		assert.equal(withOracle.candidates[0].selector, '#absent-widget');
		assert.match(withOracle.candidates[0].title, /Checkout widget/);
	} finally {
		await browser.close().catch(() => {});
		await fixture.close().catch(() => {});
	}
});
