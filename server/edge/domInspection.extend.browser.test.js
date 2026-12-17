/**
 * Edge DOM Inspection — extended-module real-Edge browser tests (#24449).
 *
 * Gated on QASE_RUN_BROWSER_TESTS=1 + QASE_EDGE_ENABLED=true. These exercise
 * the spec-1 additions on the REAL installed Microsoft Edge:
 *   - document probe facts on a real page
 *   - per-record 9-state visibility vocabulary with method evidence
 *   - dynamic diff: a page that inserts an element after a delay
 *   - summary + diagnostics on real content (duplicate ids)
 *   - masked pageUrl (query token redaction)
 *
 * Launch uses the local registry executable (channel 'msedge' alone does not
 * resolve in this container — executablePath + channel is the verified combo).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const RUN_BROWSER_TESTS = String(process.env.QASE_RUN_BROWSER_TESTS ?? '') === '1';
const EDGE_ENABLED = String(process.env.QASE_EDGE_ENABLED ?? '') === 'true';
const enabled = RUN_BROWSER_TESTS && EDGE_ENABLED;
const skipReason = 'real-browser suite: set QASE_RUN_BROWSER_TESTS=1 QASE_EDGE_ENABLED=true';

import { runDomInspectionForEdge, EDGE_VISIBILITY_STATES } from './domInspection.js';

async function withEdgePage({ url } = {}, fn) {
	const { chromium } = await import('playwright');
	const { localBrowserEntry } = await import('../localBrowserRegistry.js');
	const registry = await localBrowserEntry('edge');
	assert.ok(registry?.executablePath, 'registry Edge present');
	const browser = await chromium.launch({ executablePath: registry.executablePath, headless: true, timeout: 30000 });
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		if (url) await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
		return await fn(page, browser);
	} finally {
		await browser.close();
	}
}

test('EDGE-DOM-EX01 real Edge: document probe facts on a live page', { skip: enabled ? false : skipReason }, async () => {
	await withEdgePage({}, async (page) => {
		await page.setContent('<!DOCTYPE html><html lang="en"><head><title>Probe Page</title></head><body><p>hi</p></body></html>');
		const result = await runDomInspectionForEdge({ page, sessionId: 'edge-ex01' });
		assert.equal(result.document.doctype.name, 'html');
		assert.equal(result.document.title, 'Probe Page');
		assert.equal(result.document.readyState, 'complete');
		assert.equal(result.document.documentElement, 'html');
	});
});

test('EDGE-DOM-EX02 real Edge: per-record visibility vocabulary with method evidence', { skip: enabled ? false : skipReason }, async () => {
	await withEdgePage({}, async (page) => {
		await page.setContent(`
			<div id="vis" style="display:block;width:100px;height:20px">visible</div>
			<div id="hidden-vis" style="visibility:hidden">vis-hidden</div>
			<div id="not-rendered" style="display:none">gone</div>
			<div id="zero-size" style="width:0;height:0;overflow:hidden">zero</div>
			<input id="disabled-input" disabled value="x">
			<input id="readonly-input" readonly value="y">
		`);
		const result = await runDomInspectionForEdge({ page, sessionId: 'edge-ex02' });
		const byId = (id) => result.records.find(r => r.attributes?.id === id);
		assert.ok(byId('vis'), 'visible record present');
		assert.equal(byId('vis').visibility.state, EDGE_VISIBILITY_STATES.VISIBLE, 'visible div → VISIBLE');
		assert.equal(byId('hidden-vis').visibility.state, EDGE_VISIBILITY_STATES.HIDDEN, 'visibility:hidden → HIDDEN');
		assert.equal(byId('not-rendered').visibility.state, EDGE_VISIBILITY_STATES.NOT_RENDERED, 'display:none → NOT_RENDERED');
		assert.equal(byId('zero-size').visibility.state, EDGE_VISIBILITY_STATES.ZERO_SIZE, 'zero rect → ZERO_SIZE');
		assert.equal(byId('disabled-input').visibility.state, EDGE_VISIBILITY_STATES.DISABLED, 'disabled input → DISABLED');
		assert.equal(byId('readonly-input').visibility.state, EDGE_VISIBILITY_STATES.READ_ONLY, 'readonly input → READ_ONLY');
		for (const record of result.records) {
			assert.ok(record.visibility.method, `method evidence present on ${record.elementId}`);
		}
		assert.ok(result.summary.visibleElements >= 1);
		assert.ok(result.summary.hiddenElements >= 1);
		assert.ok(result.summary.disabledElements >= 1);
		assert.ok(result.summary.readOnlyElements >= 1);
	});
});

test('EDGE-DOM-EX03 real Edge: dynamic diff detects a late-inserted element', { skip: enabled ? false : skipReason }, async () => {
	await withEdgePage({}, async (page) => {
		await page.setContent('<div id="base">base</div>');
		// Insert the late element late enough that the FIRST walk has already
		// run: settle (~300ms quiet) + walk happen immediately; +1600ms lands
		// between the first and second traversals.
		await page.evaluate(() => {
			setTimeout(() => {
				const el = document.createElement('div');
				el.id = 'late-node';
				el.textContent = 'late';
				document.body.appendChild(el);
			}, 1600);
		});
		const result = await runDomInspectionForEdge({ page, sessionId: 'edge-ex03', limits: { dynamicDelayMs: 2200 } });
		assert.ok(result.dynamicDiff, 'dynamic diff ran');
		assert.equal(result.dynamicDiff.status, 'compared');
		assert.ok(result.dynamicDiff.afterCount > result.dynamicDiff.beforeCount, `afterCount (${result.dynamicDiff.afterCount}) should exceed beforeCount (${result.dynamicDiff.beforeCount})`);
		assert.ok(result.dynamicDiff.addedIds.length >= 1, `expected at least one added element id, got ${JSON.stringify(result.dynamicDiff.addedIds)}`);
	});
});

test('EDGE-DOM-EX04 real Edge: duplicate ids surface as diagnostics', { skip: enabled ? false : skipReason }, async () => {
	await withEdgePage({}, async (page) => {
		await page.setContent('<div id="dup">one</div><div id="dup">two</div><div id="unique">three</div>');
		const result = await runDomInspectionForEdge({ page, sessionId: 'edge-ex04' });
		const dupes = result.diagnostics.filter(d => d.kind === 'duplicate-id');
		assert.equal(dupes.length, 1, 'one duplicate-id finding');
		assert.equal(dupes[0].elementIds.length, 2, 'both occurrences grouped');
		assert.equal(result.summary.duplicateIds, 1);
	});
});

test('EDGE-DOM-EX05 real Edge: pageUrl masked — query token redacted in the envelope', { skip: enabled ? false : skipReason }, async () => {
	await withEdgePage({ url: 'https://example.com/?token=supersecret&ok=1' }, async (page) => {
		const result = await runDomInspectionForEdge({ page, sessionId: 'edge-ex05' });
		assert.ok(!String(result.pageUrl).includes('supersecret'), 'token value never in the envelope');
		// maskUrl URL-encodes the bullet mask; accept either raw or encoded form.
		assert.ok(/token=(?:•+|%E2%80%A2+)/.test(String(result.pageUrl)), `token param masked, got ${result.pageUrl}`);
	});
});
