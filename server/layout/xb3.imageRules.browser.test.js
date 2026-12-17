/**
 * Phase XB3 (#23155, Gap 6) — REAL browser proof that the DOM-engine layout
 * module now detects image rendering defects. Same gating + fixture pattern
 * as layout.browser.test.js. Run sequentially with the other layout browser
 * suites (shared fixture port 3318).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { startLayoutFixtureServer } from './fixtures.js';

const RUN_BROWSER = process.env.QASE_RUN_BROWSER_TESTS === '1' && process.env.NODE_ENV === 'test';
const PORT = Number(process.env.QASE_LAYOUT_FIXTURE_PORT ?? 3318);

async function withPage(path, fn) {
	const { chromium } = await import('playwright');
	const browser = await chromium.launch();
	const page = await browser.newPage();
	try {
		await page.goto(`http://127.0.0.1:${PORT}${path}`, { waitUntil: 'domcontentloaded' });
		// images need a moment to attempt + settle
		await page.waitForTimeout(400);
		return await fn(page);
	} finally {
		await browser.close();
	}
}

test('browser: broken image + aspect distortion detected through the REAL harvest + rules (BUG-010-style)', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startLayoutFixtureServer();
	try {
		const { harvestLayout } = await import('./properties.js');
		const { applyLayoutRules } = await import('./defects.js');
		await withPage('/image-defects', async page => {
			const harvest = await harvestLayout(page, { maxElements: 200 });
			const findings = applyLayoutRules(harvest, null);
			const rules = findings.map(f => f.rule);
			const broken = findings.find(f => f.rule === 'broken-image' && f.key.includes('#broken'));
			assert.ok(broken, `broken image finding present (rules: ${rules.join(',')})`);
			assert.match(broken.actual, /missing\.png/);
			// The healthy image must NOT be flagged.
			const healthyFlagged = findings.find(f => (f.rule === 'broken-image' || f.rule === 'image-aspect-distortion') && f.key.includes('#healthy'));
			assert.ok(!healthyFlagged, 'healthy image not flagged');
			// The distorted image (60×40 natural rendered 300×100) IS flagged.
			const distorted = findings.find(f => f.rule === 'image-aspect-distortion' && f.key.includes('#distorted'));
			assert.ok(distorted, `aspect distortion finding present (rules: ${rules.join(',')})`);
			assert.match(distorted.actual, /natural ratio 1\.50 is rendered at 3\.00/);
		});
	} finally {
		await server.close();
	}
});

test('browser: clean page still produces ZERO findings (no regression, no false positives from the new rule)', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startLayoutFixtureServer();
	try {
		const { harvestLayout } = await import('./properties.js');
		const { applyLayoutRules } = await import('./defects.js');
		await withPage('/clean', async page => {
			const harvest = await harvestLayout(page, { maxElements: 200 });
			const findings = applyLayoutRules(harvest, null);
			assert.deepEqual(findings, [], `clean page must stay clean (got: ${findings.map(f => f.rule).join(', ')})`);
		});
	} finally {
		await server.close();
	}
});
