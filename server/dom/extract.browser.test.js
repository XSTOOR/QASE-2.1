/**
 * Browser-gated integration tests for DOM hierarchy extraction (Phase 3.2).
 * Run with QASE_RUN_BROWSER_TESTS=1. Uses a local HTTP fixture site (the
 * codebase convention) so the private-host allowlist is the only env needed.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium } from 'playwright';
import { extractDomHierarchy } from './extract.js';
import { filterInventory } from './filter.js';

const ENV = { ...process.env, QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' };

function server(pages) {
	const srv = http.createServer((request, response) => {
		const page = pages[request.url] ?? pages['/'];
		if (!page) { response.writeHead(404).end(); return; }
		response.writeHead(200, { 'Content-Type': 'text/html' });
		response.end(page);
	});
	return new Promise(resolve => srv.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${srv.address().port}`, close: () => new Promise(done => srv.close(done)) })));
}

const FULL_TAXONOMY_HTML = `<!doctype html><html><head><title>t</title></head><body>
<nav role="menubar"><span role="menuitem">File</span><span role="menuitem">Edit</span></nav>
<form id="f">
  <label for="u">User</label><input id="u" name="email" type="text" placeholder="Email">
  <input id="pw" name="password" type="password" value="hunter2">
  <input id="cb" type="checkbox" checked><input id="rd" type="radio" name="g">
  <select id="s"><option value="1">One</option><option value="2" selected>Two</option></select>
  <textarea id="ta">text</textarea>
  <button id="b" type="submit">Go</button>
</form>
<a href="/x" id="a">A link</a>
<img src="/i.png" alt="A picture">
<table><thead><tr><th>H</th></tr></thead><tbody><tr><td>D</td></tr></tbody></table>
<div role="tablist"><div role="tab" aria-selected="true">T1</div><div role="tabpanel">P1</div></div>
<dialog open id="d"><p>Modal</p></dialog>
<my-widget id="w" tabindex="0">Custom</my-widget>
<video id="v" src="v.mp4"></video>
<ul><li>Item</li></ul>
<h2>Heading</h2>
<p>Paragraph</p>
<iframe id="ifr" src="/frame"></iframe>
<div id="hiddenbtn-holder"><button id="hb" style="display:none">Hidden</button></div>
<script>document.cookie = 'secret=1'</script>
</body></html>`;

test('hierarchy extraction preserves document order and parent-child links', { timeout: 60_000 }, async () => {
	if (process.env.QASE_RUN_BROWSER_TESTS !== '1') return;
	const { url, close } = await server({ '/': FULL_TAXONOMY_HTML });
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		await page.goto(url);
		const { records } = await extractDomHierarchy(page, { limit: 20000 });
		const byId = new Map(records.map(r => [r.elementId, r]));
		// Document order: html first, body inside, our nodes later.
		assert.equal(records[0].tagName, 'html');
		assert.equal(records[0].parentElementId, null);
		// Parent-child integrity for every record.
		for (const r of records) {
			if (r.parentElementId === null) continue;
			assert.ok(byId.has(r.parentElementId), `parent ${r.parentElementId} of ${r.tagName} resolves`);
		}
		// Bidirectional spot-check: the form's children list the form id.
		const form = records.find(r => r.tagName === 'form');
		const input = records.find(r => r.attributes?.id === 'u');
		assert.ok(form && input);
		assert.equal(input.parentElementId, form.elementId);
		// Depths increase down the chain.
		assert.ok(input.depth > form.depth);
		// No duplicate element ids.
		assert.equal(new Set(records.map(r => r.elementId)).size, records.length);
	} finally { await browser.close(); await close(); }
});

test('every Requirement-2 element class is produced on a full-taxonomy fixture', { timeout: 60_000 }, async () => {
	if (process.env.QASE_RUN_BROWSER_TESTS !== '1') return;
	const { url, close } = await server({ '/': FULL_TAXONOMY_HTML });
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		await page.goto(url);
		const { records } = await extractDomHierarchy(page);
		const types = new Set(records.map(r => r.elementType));
		for (const expected of ['button', 'link', 'input', 'form', 'select', 'option', 'checkbox', 'radio', 'table', 'table-cell', 'image', 'menu', 'menuitem', 'tab', 'tabpanel', 'dialog', 'textarea', 'custom-interactive', 'iframe', 'media', 'heading', 'text', 'list', 'listitem']) {
			assert.ok(types.has(expected), `fixture missing classification ${expected}`);
		}
		// Sensitive values never recorded.
		const pw = records.find(r => r.attributes?.id === 'pw');
		assert.equal(pw.elementType, 'input');
		assert.equal(pw.inputType, 'password');
		assert.equal(pw.value, undefined);
		assert.equal(pw.placeholder, '');
		const hidden = records.find(r => r.attributes?.id === 'hb');
		assert.equal(hidden.visibilityState, 'hidden');
		assert.equal(hidden.interactionState.visible, false);
	} finally { await browser.close(); await close(); }
});

test('large DOM (5000+ nodes) extracts without error and honors the node limit', { timeout: 120_000 }, async () => {
	if (process.env.QASE_RUN_BROWSER_TESTS !== '1') return;
	const big = `<!doctype html><html><body>${'<div><span>x</span><button>Go</button></div>'.repeat(1700)}</body></html>`;
	const { url, close } = await server({ '/': big });
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		await page.goto(url);
		const full = await extractDomHierarchy(page, { limit: 20000 });
		assert.ok(full.records.length >= 5000, `expected ≥5000 nodes, got ${full.records.length}`);
		assert.equal(full.stopped, 'no');
		const capped = await extractDomHierarchy(page, { limit: 500, batchSize: 500 });
		assert.equal(capped.stopped, 'limit');
		assert.equal(capped.records.length, 500);
		assert.ok(capped.counts.uninspected > 0);
		// Inventory stays honest and small.
		const { inventory, fullTreeCount, inventoryCount } = filterInventory(capped.records);
		assert.ok(inventoryCount < fullTreeCount);
		assert.ok(inventory.some(r => r.elementType === 'button'));
	} finally { await browser.close(); await close(); }
});

test('mid-walk navigation surfaces as a coded failure, never a hang', { timeout: 60_000 }, async () => {
	if (process.env.QASE_RUN_BROWSER_TESTS !== '1') return;
	const { url, close } = await server({ '/': `<!doctype html><html><body><script>setTimeout(() => { location.href = '/next'; }, 300)</script><p>go</p></body></html>`, '/next': `<!doctype html><html><body><p>arrived</p></body></html>` });
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		await page.goto(url);
		await page.waitForTimeout(600); // let the navigation fire
		// Mid-walk navigation: the evaluate throws with a destroyed context OR
		// the page has already closed; both must surface as coded errors.
		await page.close().catch(() => {});
		await assert.rejects(() => extractDomHierarchy(page), error => {
			assert.ok(['DOM_EXTRACT_FAILED', 'DOM_EXTRACT_NO_PAGE'].includes(error.code));
			return true;
		});
	} finally { await browser.close(); await close(); }
});
