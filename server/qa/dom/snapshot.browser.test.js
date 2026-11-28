/**
 * Phase 12 T3 — snapshot capture + change detection, browser-driven.
 * Real pages via Playwright (QASE_RUN_BROWSER_TESTS=1): honest metrics,
 * digest stability, real diff counts on a mutating fixture, redaction of
 * sensitive input values.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { captureSnapshot, compareSnapshots } from './snapshot.js';
import { domModulesFor } from './modules.js';

const RUNS_BROWSER = process.env.QASE_RUN_BROWSER_TESTS === '1';
const FIXTURE = new URL('./fixtures/dom-fixture.html', import.meta.url).href;

(RUNS_BROWSER ? test : test.skip)('captureSnapshot: real page metrics + digest stable across reloads, redacts sensitive values', { timeout: 60_000 }, async () => {
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		await page.goto(FIXTURE);
		const a = await captureSnapshot(page);
		assert.ok(a.elementCount > 10, `elementCount: ${a.elementCount}`);
		assert.ok(a.maxDepth >= 3, `maxDepth: ${a.maxDepth}`);
		assert.ok((a.tagHistogram.p ?? 0) >= 1 && (a.tagHistogram.div ?? 0) >= 0, 'tag histogram has real tags');
		assert.ok(a.interactiveCount >= 3, `interactiveCount: ${a.interactiveCount}`);
		assert.equal(a.formCount, 1, 'fixture has one form');
		assert.equal(a.url, FIXTURE);
		// Reload the SAME page → same structure → same digest (stability).
		await page.reload();
		const b = await captureSnapshot(page);
		assert.equal(a.structuralDigest, b.structuralDigest, 'digest stable across reload of identical structure');
		const unchanged = compareSnapshots(a, b);
		assert.equal(unchanged.changed, false, 'identical page reports no structural change');
		assert.equal(unchanged.summary, 'no structural change detected');
		// Redaction: the fixture's password + email inputs must appear as
		// structure only — no value, no PII anywhere in the snapshot JSON.
		const json = JSON.stringify(a);
		assert.ok(!/hunter2|secret-password/.test(json), 'no password value in snapshot');
		assert.ok(!/jane\.doe@example/.test(json), 'no PII value in snapshot');
		assert.ok(/input/.test(json), 'input elements ARE captured structurally');
	} finally {
		await browser.close();
	}
});

(RUNS_BROWSER ? test : test.skip)('change detection: real mutations produce honest added/removed counts', { timeout: 60_000 }, async () => {
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		await page.goto(FIXTURE);
		const before = await captureSnapshot(page);
		// Mutation: add 3 buttons, remove 1 paragraph, change an attribute.
		await page.evaluate(() => {
			for (let i = 0; i < 3; i++) {
				const b = document.createElement('button');
				b.textContent = `added ${i}`;
				document.body.appendChild(b);
			}
			document.querySelector('p.to-remove')?.remove();
			document.getElementById('headline')?.setAttribute('aria-label', 'changed');
		});
		const after = await captureSnapshot(page);
		const diff = compareSnapshots(before, after);
		assert.equal(diff.changed, true, 'mutated page reports change');
		assert.equal(diff.counts.added, 3, `added: ${diff.counts.added} (3 buttons)`);
		assert.equal(diff.counts.removed, 1, `removed: ${diff.counts.removed} (1 paragraph)`);
		assert.ok(/structural change: 3 added, 1 removed/.test(diff.summary), `summary: ${diff.summary}`);
	} finally {
		await browser.close();
	}
});

(RUNS_BROWSER ? test : test.skip)('snapshot module: second scan of the same URL in one run compares against the first', { timeout: 60_000 }, async () => {
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		await page.goto(FIXTURE);
		const module = domModulesFor();
		const snapshotModule = module[0];
		const { createSharedResults } = await import('./orchestrator.js');
		const shared = createSharedResults();
		const ctx1 = { page, url: FIXTURE, shared };
		const r1 = await snapshotModule.run(ctx1);
		assert.equal(r1.status, 'completed');
		assert.equal(r1.metrics.comparison, 'first snapshot for this URL in this run');
		// Second scan, same URL, same shared bag: comparison against the first.
		const ctx2 = { page, url: FIXTURE, shared };
		const r2 = await snapshotModule.run(ctx2);
		assert.equal(r2.metrics.changed, false, 'same page → no structural change');
		assert.equal(r2.metrics.comparison, 'no structural change detected');
		// Mutate, then a third scan sees the change honestly.
		await page.evaluate(() => { const d = document.createElement('div'); d.textContent = 'late'; document.body.appendChild(d); });
		const ctx3 = { page, url: FIXTURE, shared };
		const r3 = await snapshotModule.run(ctx3);
		assert.equal(r3.metrics.changed, true, 'mutation detected on the third scan');
		assert.ok(r3.metrics.counts.added >= 1, 'real added count');
	} finally {
		await browser.close();
	}
});
