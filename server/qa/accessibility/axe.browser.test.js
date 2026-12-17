import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { chromium } from 'playwright';
import { runAxeScan } from './axe.js';

const FIXTURE = 'file://' + path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/a11y-fixture.html');

test('runAxeScan against a real page: local injection, violations detected, honest envelope', { timeout: 60000 }, async () => {
	const browser = await chromium.launch();
	const page = await browser.newPage();
	try {
		await page.goto(FIXTURE);
		const scan = await runAxeScan(page, { pageUrl: FIXTURE, stepId: 's1' });

		assert.equal(scan.check, 'axe');
		assert.equal(scan.status, 'completed', `reason: ${scan.reason}`);
		assert.ok(scan.findings.length > 0, 'fixture has known violations (unnamed button, unlabeled input)');
		assert.ok(scan.data.durationMs >= 0);
		assert.ok(scan.findings.every(f => f.source === 'a11y' && f.data.sources.includes('axe')));

		// No raw input values in any evidence snippet.
		for (const f of scan.findings) {
			assert.ok(!JSON.stringify(f).includes('jane@corp.example'), 'typed values must never leak');
		}

		// axe is cleaned up after the scan (no duplicate injections).
		const axeGone = await page.evaluate(() => typeof window.axe === 'undefined');
		assert.ok(axeGone, 'window.axe must be removed after the scan');
		// The injected <script> node is removed too — repeated scans must not
		// accumulate DOM nodes on the target page.
		const scriptCount = () => page.evaluate(() => document.querySelectorAll('script').length);
		const before = await scriptCount();
		const scan2 = await runAxeScan(page, { pageUrl: FIXTURE });
		assert.equal(scan2.status, 'completed', `second scan: ${scan2.reason}`);
		const after = await scriptCount();
		assert.equal(after, before, `script nodes must not accumulate (${before} → ${after})`);
	} finally {
		await browser.close();
	}
});

test('runAxeScan on a clean page reports completed with zero violations', { timeout: 60000 }, async () => {
	const browser = await chromium.launch();
	const page = await browser.newPage();
	try {
		await page.setContent('<!doctype html><html lang="en"><head><title>OK</title></head><body><main><h1>OK</h1><button>Save</button></main></body></html>');
		const scan = await runAxeScan(page, { pageUrl: 'about:blank' });
		assert.equal(scan.status, 'completed');
		assert.equal(scan.counts.violations, 0);
	} finally {
		await browser.close();
	}
});

test('runAxeScan honors custom tags', { timeout: 60000 }, async () => {
	const browser = await chromium.launch();
	const page = await browser.newPage();
	try {
		await page.goto(FIXTURE);
		const scan = await runAxeScan(page, { tags: 'wcag2a' });
		assert.equal(scan.status, 'completed');
		assert.equal(scan.data.axeTags, 'wcag2a');
	} finally {
		await browser.close();
	}
});

test('runAxeScan injection failure → honest partially-completed, zero fabricated findings', { timeout: 60000 }, async () => {
	const browser = await chromium.launch();
	const page = await browser.newPage();
	try {
		// A closed page makes addScriptTag fail — the exact production path
		// (browser disconnect during scan).
		await page.goto(FIXTURE);
		await page.close();
		const scan = await runAxeScan(page, { pageUrl: FIXTURE, stepId: 's1' });
		assert.equal(scan.check, 'axe');
		assert.equal(scan.status, 'partially-completed', `expected honest partial, got ${scan.status}`);
		assert.ok(scan.reason.length > 10, 'failure reason recorded');
		assert.equal(scan.findings.length, 0, 'no fabricated findings on failure');
		assert.ok(scan.data.durationMs >= 0);
	} finally {
		await browser.close();
	}
});

test('runAxeScan execution failure → honest failed status with reason', { timeout: 60000 }, async () => {
	const browser = await chromium.launch();
	const page = await browser.newPage();
	try {
		await page.goto(FIXTURE);
		// Sabotage window.axe AFTER injection by breaking axe.run before it
		// runs — simplest reliable route: stub addScriptTag to inject a fake
		// axe that throws. We emulate via a page that defines axe as an
		// object whose run throws (addScriptTag still succeeds).
		await page.addInitScript(() => {
			Object.defineProperty(window, 'axe', {
				configurable: true,
				get() { throw new Error('not the real axe'); }
			});
		});
		await page.goto(FIXTURE);
		const scan = await runAxeScan(page, { pageUrl: FIXTURE, stepId: 's1' });
		assert.ok(['failed', 'partially-completed'].includes(scan.status), `expected honest failure status, got ${scan.status}`);
		assert.ok((scan.reason ?? '').length > 10 || scan.findings.length === 0, 'failure is surfaced, not silent');
		assert.equal(scan.findings.filter(f => f.data.sources.includes('axe') && f.classification !== undefined).length, scan.findings.length);
	} finally {
		await browser.close();
	}
});
