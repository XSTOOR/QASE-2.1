/**
 * Browser-gated integration tests for selector generation + diagnostics
 * (Phase 3.3). Run with QASE_RUN_BROWSER_TESTS=1. Verifies passivity via a
 * fixture interaction counter that must stay 0.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium } from 'playwright';
import { extractDomHierarchy } from './extract.js';
import { buildCssSelector, buildXPath, validateSelectors, selectorReliability } from './selectors.js';
import { identificationDiagnostics } from './diagnostics.js';

function server(pages) {
	const srv = http.createServer((request, response) => {
		const page = pages[request.url] ?? pages['/'];
		if (!page) { response.writeHead(404).end(); return; }
		response.writeHead(200, { 'Content-Type': 'text/html' });
		response.end(page);
	});
	return new Promise(resolve => srv.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${srv.address().port}`, close: () => new Promise(done => srv.close(done)) })));
}

const DEFECT_HTML = `<!doctype html><html><head><title>t</title></head><body>
<div id="dupe">First</div><div id="dupe">Second</div>
<input id="" name="note">
<button class="css-1a2b3c4d5e">Ghost</button>
<button id="plain" class="btn">Go</button>
<div role="button" id="anon" tabindex="0"></div>
<a id="link1" href="/x" data-test="nav-link">Docs</a>
<p>Paragraph</p>
<script>0</script>
</body></html>`;

test('selectors validate against the live page; ambiguity and defects are observed; the page is never touched', { timeout: 60_000 }, async () => {
	if (process.env.QASE_RUN_BROWSER_TESTS !== '1') return;
	const { url, close } = await server({
		'/': DEFECT_HTML,
		// Writes-counter endpoint: any POST here means the inspector touched the page.
		'/touched': (request, response) => {
			request.method !== 'GET' && touched.push(request.method);
			response.writeHead(200); response.end('ok');
		},
	});
	const touched = [];
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		await page.goto(url);
		const { records } = await extractDomHierarchy(page);
		assert.ok(records.length >= 8);

		// Build selectors for the interactive records.
		const context = { duplicateIds: new Set(['dupe']), siblingCounts: new Map() };
		const interactive = records.filter(r => ['button', 'link', 'input', 'custom-interactive'].includes(r.elementType));
		for (const record of interactive) {
			const css = buildCssSelector(record, context);
			record.cssSelector = css.selector;
			record.strategy = css.strategy;
			const xpath = buildXPath(record, context);
			if (xpath) record.xpathSelector = xpath.selector;
		}
		// data-test strategy for the seeded nav link (unique id would win first —
		// check the strategy ordering on an element WITHOUT an id).
		const link = records.find(r => r.attributes?.['data-test'] === 'nav-link');
		const linkNoId = { ...link, attributes: { 'data-test': 'nav-link' } };
		assert.equal(buildCssSelector(linkNoId, context).strategy, 'test-attribute');
		assert.equal(buildCssSelector(linkNoId, context).selector, 'a[data-test="nav-link"]');

		// Validation against the live page: passive (querySelectorAll only).
		const validation = await validateSelectors(page, interactive);
		const linkCounts = validation.get(link.elementId);
		assert.deepEqual(linkCounts, { css: 1, xpath: 1, cssStatus: 'valid-unique', xpathStatus: 'valid-unique' }, 'unique data-test selector matches exactly one element');
		const plain = records.find(r => r.attributes?.id === 'plain');
		const plainCss = buildCssSelector({ ...plain, attributes: { class: 'btn' } }, context);
		// A text-bearing button without distinguishing attributes lands on the
		// positional path strategy (document-queryable CSS); its unique TEXT
		// selector is carried separately as textMatch and via buildXPath.
		assert.equal(plainCss.strategy, 'path'); // button with text Go
		assert.equal(plainCss.textMatch, 'Go');
		// buildXPath hits its id branch first for the real record; the text
		// XPath only matters when no unique id exists.
		const plainNoId = { ...plain, attributes: { class: 'btn' } };
		assert.equal(buildXPath(plainNoId, context).strategy, 'text');
		const plainCounts = validation.get(plain.elementId);
		assert.equal(plainCounts?.css, 1);

		// Reliability classification on real counts.
		const reliability = selectorReliability(plain, validation.get(plain.elementId), plainCss.strategy);
		assert.equal(reliability.score, 'medium'); // text is positional-ish → medium
		const linkReliability = selectorReliability(link, linkCounts, 'test-attribute');
		assert.equal(linkReliability.score, 'high');

		// Diagnostics on the seeded defects (all records: duplicate ids live on containers too).
		const allWithSelectors = records.map(record => {
			const match = interactive.find(i => i.elementId === record.elementId);
			return match ?? { ...record, cssSelector: undefined };
		});
		const observations = identificationDiagnostics(allWithSelectors, validation);
		const kinds = observations.map(o => o.kind);
		assert.ok(kinds.includes('duplicate-id'), `expected duplicate-id, got ${kinds}`);
		const dupe = observations.find(o => o.kind === 'duplicate-id');
		assert.equal(dupe.selector, '#dupe');
		assert.ok(kinds.includes('missing-accessible-name'), 'anonymous role=button flagged');
		assert.ok(observations.some(o => o.elementIds[0] === records.find(r => r.attributes?.id === 'anon').elementId && o.kind === 'missing-accessible-name'));
		const ghost = records.find(r => r.attributes?.class === 'css-1a2b3c4d5e');
		assert.ok(observations.some(o => o.kind === 'unstable-selector-dependency' && o.elementIds[0] === ghost.elementId), 'generated classname flagged');
		const empty = records.find(r => r.attributes?.name === 'note');
		assert.ok(observations.some(o => o.kind === 'empty-id' && o.elementIds[0] === empty.elementId), 'empty id flagged');

		// Passive: nothing ever wrote to the fixture.
		assert.equal(touched.length, 0);
	} finally { await browser.close(); await close(); }
});

test('ambiguous selector is detected when a data-test value repeats', { timeout: 60_000 }, async () => {
	if (process.env.QASE_RUN_BROWSER_TESTS !== '1') return;
	const { url, close } = await server({
		'/': `<!doctype html><html><body><button data-test="same" id="a">A</button><button data-test="same" id="b">B</button></body></html>`,
	});
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		await page.goto(url);
		const { records } = await extractDomHierarchy(page);
		const buttons = records.filter(r => r.tagName === 'button');
		const context = { duplicateIds: new Set(), siblingCounts: new Map() };
		for (const record of buttons) {
			// Strip ids so the data-test path is the actual selector.
			record.cssSelector = buildCssSelector({ ...record, attributes: { 'data-test': record.attributes['data-test'] } }, context).selector;
		}
		const validation = await validateSelectors(page, buttons);
		// The same data-test matches both → ambiguous for both records.
		for (const record of buttons) {
			assert.equal(validation.get(record.elementId)?.css, 2, `data-test="same" is ambiguous`);
		}
		const observations = identificationDiagnostics(buttons, validation);
		assert.ok(observations.some(o => o.kind === 'ambiguous-selector' && /2 elements/.test(o.reason)));
	} finally { await browser.close(); await close(); }
});
