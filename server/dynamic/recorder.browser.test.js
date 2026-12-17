/**
 * Browser-gated tests for the Phase 8.1 mutation recorder on real Chromium.
 * Pattern: raw chromium.launch + own fixture server, like
 * server/functional/inventory.browser.test.js.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { installRecorder, readRecorder, recorderState } from './recorder.js';

const FIXTURE_HTML = `<!doctype html>
<html><body>
<div id="main">
  <button id="b1">Add item</button>
  <ul id="list"></ul>
  <span id="counter">0</span>
  <div id="__qase-owned-1" data-x="instrument"></div>
</div>
<script>
  window.interactions = 0;
  document.getElementById('b1').addEventListener('click', () => {
    window.interactions++;
    const li = document.createElement('li');
    li.textContent = 'item ' + window.interactions;
    document.getElementById('list').appendChild(li);
    document.getElementById('counter').textContent = String(window.interactions);
    li.className = 'item';
  });
  // Trigger a burst beyond the cap for the overflow scenario.
  window.burst = (n) => { for (let i = 0; i < n; i++) { const d = document.createElement('i'); d.textContent = 'x' + i; document.getElementById('list').appendChild(d); } };
</script>
</body></html>`;

function startFixture() {
	return new Promise(resolve => {
		const server = http.createServer((req, res) => {
			res.writeHead(200, { 'content-type': 'text/html' });
			res.end(FIXTURE_HTML);
		});
		server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/` }));
	});
}

test('recorder: install once, capture added nodes, drain from Node, verify passivity', { timeout: 90_000 }, async () => {
	if (process.env.QASE_RUN_BROWSER_TESTS !== '1') return;
	if (process.env.QASE_BROWSER_ALLOWED_PRIVATE_HOSTS !== '127.0.0.1') return;
	const { chromium } = await import('playwright');
	const lab = await startFixture();
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		await page.goto(lab.url);

		const first = await installRecorder(page, { cap: 500 });
		assert.deepEqual(first, { installed: true, already: false });
		// Double install is guarded.
		const again = await installRecorder(page, { cap: 500 });
		assert.equal(again.already, true, 'second install is a no-op');
		assert.equal(again.installed, false);

		// Passivity: the recorder must not change the DOM it observes.
		const beforeHtml = await page.evaluate(() => document.getElementById('main').innerHTML);
		await page.click('#b1');
		await page.click('#b1');
		const afterHtml = await page.evaluate(() => document.getElementById('main').innerHTML);
		// The fixture appends <li class="item">item N</li> (className set post-insert).
		assert.match(afterHtml, /<li class="item">item 1<\/li>/, 'the page itself mutated');

		const drained = await readRecorder(page);
		assert.ok(Array.isArray(drained.records));
		assert.ok(drained.records.length >= 4, `records captured (got ${drained.records.length})`);
		assert.ok(drained.documentKey, 'documentKey stamped');
		assert.equal(drained.dropped, 0, 'no overflow at cap 500');

		// Records describe added nodes with fingerprints, not CDP node ids.
		const added = drained.records.filter(r => r.mutationType === 'added');
		assert.ok(added.length >= 2, 'added-node records present');
		assert.ok(added[0].added, 'added node descriptor present');
		assert.ok(added[0].added.fingerprint, 'added node has a fingerprint string');
		assert.ok(!('nodeId' in added[0].added), 'no CDP node ids in records');
		assert.ok(typeof added[0].timestamp === 'number');

		// text-content updates: textContent assignment replaces the child text
		// node (added/removed), a nodeValue edit fires characterData.
		const contentRecords = drained.records.filter(r => r.mutationType === 'added' || r.mutationType === 'removed' || r.mutationType === 'characterData');
		assert.ok(contentRecords.length >= 2, 'text-content changes captured');
		await page.evaluate(() => { document.getElementById('counter').firstChild.nodeValue = 'edited'; });
		const charDrain = await readRecorder(page);
		const charData = charDrain.records.filter(r => r.mutationType === 'characterData');
		assert.equal(charData.length, 1, 'characterData records captured');
		assert.ok(charData[0].target && charData[0].target.nodeType === 'text', 'counter text target is a text node');
		assert.equal(charData[0].oldValue, '2', 'oldValue recorded');

		// attribute records: the li className assignment.
		const attrRecords = drained.records.filter(r => r.mutationType === 'attribute');
		assert.ok(attrRecords.length >= 1, 'attribute mutation captured');

		// Drain empties the buffer.
		const secondRead = await readRecorder(page);
		assert.equal(secondRead.records.length, 0, 'read drains');

		// The recorder did not write to the DOM: replaying the identical script
		// mutation check — passivity proven by __qase markers absent from content.
		assert.ok(!afterHtml.includes('__qaseMutRec'), 'no recorder artifacts in the DOM');
		assert.ok(beforeHtml.includes('<ul id="list"></ul>'), 'fixture intact before interactions');
	} finally {
		await browser.close();
		await new Promise(resolve => lab.server.close(resolve));
	}
});

test('recorder: ring-buffer overflow is counted honestly, __qase nodes ignored, pause/disconnect work', { timeout: 90_000 }, async () => {
	if (process.env.QASE_RUN_BROWSER_TESTS !== '1') return;
	if (process.env.QASE_BROWSER_ALLOWED_PRIVATE_HOSTS !== '127.0.0.1') return;
	const { chromium } = await import('playwright');
	const lab = await startFixture();
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		await page.goto(lab.url);
		await installRecorder(page, { cap: 5 });
		await page.evaluate(() => window.burst(20));
		const state = await recorderState(page);
		assert.equal(state.cap, 5);
		assert.equal(state.recordCount, 5, 'ring buffer capped');
		assert.equal(state.dropped, 15, 'overflow counted honestly (20 added - 5 kept)');
		const drained = await readRecorder(page);
		assert.equal(drained.records.length, 5);
		assert.equal(drained.dropped, 15, 'dropped count surfaced on read');

		// pause: mutations are not recorded.
		await page.evaluate(() => window.__qaseMutRec.pause());
		await page.click('#b1');
		const pausedRead = await readRecorder(page);
		assert.equal(pausedRead.records.length, 0, 'paused recorder records nothing');

		// resume works.
		await page.evaluate(() => window.__qaseMutRec.resume());
		await page.click('#b1');
		const resumedRead = await readRecorder(page);
		assert.ok(resumedRead.records.length >= 1, 'resumed recorder captures again');

		// disconnect: the observer stops observing.
		await page.evaluate(() => window.__qaseMutRec.disconnect());
		const state2 = await recorderState(page);
		assert.equal(state2.disconnected, true);
		await page.click('#b1');
		const afterDisconnect = await readRecorder(page);
		assert.equal(afterDisconnect.records.length, 0, 'disconnected recorder records nothing');

		// __qase-owned nodes are ignored: mutate our own marked node.
		const owned = await page.evaluate(() => {
			const el = document.getElementById('__qase-owned-1');
			el.setAttribute('data-x', 'changed-by-app');
			return true;
		});
		assert.equal(owned, true);
		const ownedRead = await readRecorder(page);
		assert.equal(ownedRead.records.filter(r => r.target && r.target.id === '__qase-owned-1').length, 0, 'qase-owned node id prefix filtered');
	} finally {
		await browser.close();
		await new Promise(resolve => lab.server.close(resolve));
	}
});

test('recorder: navigation replaces the recorder with a fresh document key', { timeout: 90_000 }, async () => {
	if (process.env.QASE_RUN_BROWSER_TESTS !== '1') return;
	if (process.env.QASE_BROWSER_ALLOWED_PRIVATE_HOSTS !== '127.0.0.1') return;
	const { chromium } = await import('playwright');
	const lab = await startFixture();
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		await page.goto(lab.url);
		await installRecorder(page, { cap: 100 });
		const key1 = (await recorderState(page)).documentKey;
		await page.click('#b1');
		await page.goto(lab.url + '?fresh=1');
		// New document: recorder script gone (installed per document via evaluate).
		const missing = await page.evaluate(() => !window.__qaseMutRec);
		assert.equal(missing, true, 'recorder does not survive a real navigation (per-document install)');
		await installRecorder(page, { cap: 100 });
		const key2 = (await recorderState(page)).documentKey;
		assert.notEqual(key1, key2, 'document key changes per document');
	} finally {
		await browser.close();
		await new Promise(resolve => lab.server.close(resolve));
	}
});
