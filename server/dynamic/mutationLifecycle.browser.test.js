/**
 * Browser-gated integration tests for Phase 8.2: collector + grouping +
 * lifecycle + noise filter against a real fixture page on Chromium.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { installRecorder } from './recorder.js';
import { collectMutations } from './collector.js';
import { groupMutations } from './grouping.js';
import { deriveLifecycleEvent } from './lifecycle.js';
import { createDynamicNoiseFilter } from './noiseFilter.js';

const FIXTURE_HTML = `<!doctype html>
<html><body>
<div id="app">
  <div id="panel" class="panel">Panel content</div>
  <button id="re-render">Re-render</button>
  <button id="toggle">Toggle panel</button>
  <button id="remove">Remove panel</button>
  <span id="live-counter" aria-live="polite" role="status">0</span>
  <div id="spinner" class="spinner"></div>
</div>
<script>
  window.clock = 0;
  setInterval(() => {
    window.clock += 1;
    document.getElementById('live-counter').textContent = String(window.clock);
  }, 30);
  document.getElementById('re-render').addEventListener('click', () => {
    const list = document.getElementById('panel');
    // Remove children and re-add them — one burst.
    while (list.firstChild) list.removeChild(list.firstChild);
    for (let i = 0; i < 3; i++) {
      const p = document.createElement('p');
      p.textContent = 'row ' + i;
      list.appendChild(p);
    }
  });
  document.getElementById('toggle').addEventListener('click', () => {
    const p = document.getElementById('panel');
    p.classList.toggle('hidden');
  });
  document.getElementById('remove').addEventListener('click', () => {
    const p = document.getElementById('panel');
    if (p.parentNode) p.parentNode.removeChild(p);
  });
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

test('8.2 integration: re-render burst groups to ONE event; toggle/removal classify; live counter ignored by noise', { timeout: 120_000 }, async () => {
	if (process.env.QASE_RUN_BROWSER_TESTS !== '1') return;
	if (process.env.QASE_BROWSER_ALLOWED_PRIVATE_HOSTS !== '127.0.0.1') return;
	const { chromium } = await import('playwright');
	const lab = await startFixture();
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		await page.goto(lab.url);
		await installRecorder(page, { cap: 2000 });

		// One re-render burst. NOTE: the fixture's live counter churns alongside
		// (text updates every 30ms) — its records are filtered as noise and the
		// RE-RENDER groups to exactly one event.
		await page.click('#re-render');
		await page.waitForTimeout(80);
		const burst = await collectMutations({ page, session: { runId: 'r-it' } });
		assert.equal(burst.status, 'completed');
		assert.ok(burst.records.length >= 4, 'the burst records removed+added rows');

		// Filter noise (live counter) BEFORE grouping.
		const noiseFilter = createDynamicNoiseFilter();
		const signalRecords = [];
		const noiseRecords = [];
		for (const record of burst.records) {
			const result = noiseFilter.evaluate({ record, element: record.target });
			if (result.ignored) noiseRecords.push(record);
			else signalRecords.push(record);
		}
		assert.ok(signalRecords.length >= 4, 're-render records survive noise filtering');
		assert.ok(noiseRecords.length >= 2, 'live-counter churn is filtered as noise');

		const groups = groupMutations(signalRecords, { windowMs: 150 });
		// The re-render is one grouped UI update event.
		assert.equal(groups.length, 1, `re-render burst → ONE group (got ${groups.length})`);
		assert.equal(groups[0].memberCount, signalRecords.length, 'records preserved inside the group, none discarded');
		assert.ok(['component-render', 'content-removal', 'dom-update'].includes(groups[0].kind));

		// Toggle → became-hidden / became-visible lifecycle. The live counter
		// churns alongside; find the PANEL's group specifically.
		await page.click('#toggle');
		await page.waitForTimeout(80);
		const toggleDrain = await collectMutations({ page, session: { runId: 'r-it' } });
		const toggleGroups = groupMutations(toggleDrain.records, { windowMs: 150 });
		const panelGroup = toggleGroups.find(g => (g.container ?? '').startsWith('div|#panel') || g.records.some(r => (r.target?.fingerprint ?? '').startsWith('div|#panel')));
		assert.ok(panelGroup, 'panel class-flip group found');
		const toggleEvent = deriveLifecycleEvent(panelGroup, { runId: 'r-it' });
		assert.ok(toggleEvent, 'toggle yields a lifecycle record');
		assert.ok(toggleEvent.events.some(e => e.type === 'became-hidden'), 'hidden class flip → became-hidden, not removed');
		await page.click('#toggle');
		await page.waitForTimeout(80);
		const unhideDrain = await collectMutations({ page });
		const unhideGroups = groupMutations(unhideDrain.records, { windowMs: 150 });
		const unhidePanelGroup = unhideGroups.find(g => (g.container ?? '').startsWith('div|#panel') || g.records.some(r => (r.target?.fingerprint ?? '').startsWith('div|#panel')));
		assert.ok(unhidePanelGroup, 'unhide panel group found');
		const unhideEvent = deriveLifecycleEvent(unhidePanelGroup, {});
		assert.ok(unhideEvent.events.some(e => e.type === 'became-visible'), 'unhide → became-visible');

		// Removal → removed lifecycle (never-ignore signal). Find the group
		// that carries the removed panel (the counter churns in parallel).
		await page.click('#remove');
		await page.waitForTimeout(80);
		const removalDrain = await collectMutations({ page });
		const removalGroups = groupMutations(removalDrain.records, { windowMs: 150 });
		const removalGroup = removalGroups.find(g => g.records.some(r => r.mutationType === 'removed' && ((r.changed?.fingerprint ?? '').startsWith('div|#panel'))));
		assert.ok(removalGroup, 'panel removal group found');
		const removalEvent = deriveLifecycleEvent(removalGroup, {});
		assert.ok(removalEvent, 'removal yields a lifecycle record');
		assert.ok(removalEvent.events.some(e => e.type === 'removed'), 'true DOM removal → removed');

		// Noise: live counter churn is ignored WITH the rule recorded; the
		// removal is never ignored.
		const filter = createDynamicNoiseFilter();
		const counterCtx = {
			element: { classes: [], attributes: [['aria-live', 'polite'], ['role', 'status']] },
			record: { target: { classes: [], attributes: [], text: '5' }, oldValue: '4' },
		};
		const counterResult = filter.evaluate(counterCtx);
		assert.equal(counterResult.ignored, true, 'live counter churn is noise');
		assert.ok(counterResult.appliedRuleIds.includes('live-counter'), 'rule id recorded');
		const removalResult = filter.evaluate({
			record: { target: { classes: [], attributes: [] } },
			lifecycle: removalEvent,
		});
		assert.equal(removalResult.ignored, false, 'disappearance is never noise');
		assert.ok(removalResult.neverIgnore.includes('element-disappearance'));
	} finally {
		await browser.close();
		await new Promise(resolve => lab.server.close(resolve));
	}
});

test('8.2 integration: attribute-flip dedup collapses rapid toggles to the final state', { timeout: 120_000 }, async () => {
	if (process.env.QASE_RUN_BROWSER_TESTS !== '1') return;
	if (process.env.QASE_BROWSER_ALLOWED_PRIVATE_HOSTS !== '127.0.0.1') return;
	const { chromium } = await import('playwright');
	const lab = await startFixture();
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		await page.goto(lab.url);
		await installRecorder(page, { cap: 2000 });
		// Rapid class flips in ONE burst.
		await page.evaluate(() => {
			const el = document.getElementById('panel');
			for (let i = 0; i < 6; i++) el.classList.toggle('hidden');
		});
		await page.waitForTimeout(80);
		const drain = await collectMutations({ page });
		const classFlips = drain.records.filter(r => r.mutationType === 'attribute' && r.attributeName === 'class');
		// The collector's dedup collapses the 6 flips to 1 surviving record.
		assert.equal(classFlips.length, 1, `6 rapid class flips collapse (got ${classFlips.length})`);
		assert.equal(classFlips[0].occurrenceCount, 6, 'occurrence count recorded honestly');
	} finally {
		await browser.close();
		await new Promise(resolve => lab.server.close(resolve));
	}
});
