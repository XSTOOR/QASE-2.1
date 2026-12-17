'use strict';
/**
 * Phase 06 §6.6 browser tests — visual baseline lifecycle on real
 * Chromium: captureBaseline registers an approved baseline through the
 * artifact store; compareAgainstBaseline with the live bytes; the
 * Potential-Issue honest path when no baseline exists.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { startLayoutFixtureServer } from './fixtures.js';
import { captureBaseline, compareAgainstBaseline, persistDiffArtifact } from './visualBaseline.js';

const RUN_BROWSER = process.env.QASE_RUN_BROWSER_TESTS === '1' && process.env.NODE_ENV === 'test';
const PORT = Number(process.env.QASE_LAYOUT_FIXTURE_PORT ?? 3318);

async function withPage(path, fn) {
	const { chromium } = await import('playwright');
	const browser = await chromium.launch();
	const page = await browser.newPage({ viewport: { width: 640, height: 480 } });
	try {
		await page.goto(`http://127.0.0.1:${PORT}${path}`, { waitUntil: 'domcontentloaded' });
		await page.waitForTimeout(150);
		return await fn(page);
	} finally {
		await browser.close();
	}
}

test('browser: capture → compare → zero diff on an unchanged page; diff artifact on change', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startLayoutFixtureServer();
	try {
		await withPage('/clean', async page => {
			const saved = [];
			const artifactStore = { save: (session, spec) => { saved.push(spec); return { artifactId: `ART-${saved.length}` }; } };
			const session = { id: 'sess-vis-1' };
			const viewport = { width: 640, height: 480, deviceScaleFactor: 1, name: 'desktop' };

			// 1. Capture and register an approved baseline.
			const captured = await captureBaseline(page, { session, artifactStore, viewport });
			assert.equal(captured.ok, true, `capture failed: ${captured.reason}`);
			assert.equal(captured.baseline.approved, true);
			assert.equal(captured.baseline.viewport.name, 'desktop');
			assert.ok(Buffer.isBuffer(captured.baseline.bytes) && captured.baseline.bytes.length > 100, 'PNG bytes captured');
			assert.equal(saved.length, 1);
			assert.match(saved[0].fileName, /layout-baseline-/);

			// 2. Identical state → guarded compare → zero diff.
			const same = await page.screenshot({ fullPage: false });
			const unchanged = compareAgainstBaseline({ baseline: captured.baseline, currentBytes: same, viewport });
			assert.equal(unchanged.status, 'diff');
			assert.equal(unchanged.diffPixels, 0, `unchanged page must not diff (got ${unchanged.diffPixels})`);

			// 3. Mutate the page, compare → pixels differ, diff PNG persisted.
			await page.evaluate(`document.querySelector('main p').textContent = 'Mutated content that changes the pixels';`);
			const changed = await page.screenshot({ fullPage: false });
			const result = compareAgainstBaseline({ baseline: captured.baseline, currentBytes: changed, viewport });
			assert.equal(result.status, 'diff');
			assert.ok(result.diffPixels > 0, `mutation must produce diff pixels (got ${result.diffPixels})`);
			assert.ok(Buffer.isBuffer(result.diffPng));
			const diffId = await persistDiffArtifact(result.diffPng, { session, artifactStore, viewport });
			assert.ok(diffId, 'diff artifact persisted');
			assert.equal(saved.length, 2);
			assert.match(saved[1].fileName, /layout-diff-desktop/);
		});
	} finally {
		await server.close();
	}
});

test('browser: no approved baseline → honest Potential Issue, no fabricated comparison', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startLayoutFixtureServer();
	try {
		await withPage('/clean', async page => {
			const current = await page.screenshot({ fullPage: false });
			const result = compareAgainstBaseline({ baseline: null, currentBytes: current, viewport: { width: 640, height: 480 } });
			assert.equal(result.status, 'potential-issue');
			assert.match(result.reason, /No approved visual baseline/);
		});
	} finally {
		await server.close();
	}
});

test('browser: viewport guard — a different viewport never compares', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startLayoutFixtureServer();
	try {
		await withPage('/clean', async page => {
			const artifactStore = { save: () => ({ artifactId: 'ART-X' }) };
			const captured = await captureBaseline(page, {
				session: { id: 'sess-vis-2' }, artifactStore,
				viewport: { width: 640, height: 480, deviceScaleFactor: 1 },
			});
			assert.equal(captured.ok, true);
			const current = await page.screenshot({ fullPage: false });
			const mismatch = compareAgainstBaseline({
				baseline: captured.baseline, currentBytes: current,
				viewport: { width: 375, height: 667 }, // mobile — different viewport
			});
			assert.equal(mismatch.status, 'skipped');
			assert.match(mismatch.reason, /viewport mismatch/);
		});
	} finally {
		await server.close();
	}
});
