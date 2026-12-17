/**
 * Layout analysis browser tests (DOM Intelligence Phase 5, #22034).
 * Gated on QASE_RUN_BROWSER_TESTS=1 — real Chromium, raw launch (established
 * module-suite pattern), exercising harvest + rules end to end.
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
		await page.waitForTimeout(150);
		return await fn(page);
	} finally {
		await browser.close();
	}
}

test('browser: clean control page produces ZERO findings', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startLayoutFixtureServer();
	try {
		const { harvestLayout } = await import('./properties.js');
		const { applyLayoutRules } = await import('./defects.js');
		await withPage('/clean', async page => {
			const harvest = await harvestLayout(page, { maxElements: 200 });
			assert.equal(harvest.ok, true);
			assert.ok(harvest.elements.length >= 4, 'elements collected');
			const findings = applyLayoutRules(harvest, null);
			assert.deepEqual(findings, [], `clean page must produce no findings (got: ${findings.map(f => f.rule).join(', ')})`);
		});
	} finally {
		await server.close();
	}
});

test('browser: overlapping buttons detected', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startLayoutFixtureServer();
	try {
		const { harvestLayout } = await import('./properties.js');
		const { applyLayoutRules } = await import('./defects.js');
		await withPage('/overlap', async page => {
			const harvest = await harvestLayout(page, { maxElements: 200 });
			const findings = applyLayoutRules(harvest, null);
			const overlap = findings.filter(f => f.rule === 'overlapping-interactive');
			assert.equal(overlap.length, 1, `one overlap finding (got ${findings.map(f => f.rule).join(',')})`);
			assert.ok(overlap[0].key.includes('#b1') && overlap[0].key.includes('#b2'));
		});
	} finally {
		await server.close();
	}
});

test('browser: clipped text detected, ellipsis NOT flagged', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startLayoutFixtureServer();
	try {
		const { harvestLayout } = await import('./properties.js');
		const { ruleTextOverflowClipped } = await import('./defects.js');
		await withPage('/clipped', async page => {
			const harvest = await harvestLayout(page, { maxElements: 200 });
			const findings = ruleTextOverflowClipped(harvest);
			assert.equal(findings.length, 1);
			assert.ok(findings[0].key.includes('#box'));
		});
	} finally {
		await server.close();
	}
});

test('browser: fixed element outside viewport detected', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startLayoutFixtureServer();
	try {
		const { harvestLayout } = await import('./properties.js');
		const { ruleOutsideViewport } = await import('./defects.js');
		await withPage('/off-viewport', async page => {
			const harvest = await harvestLayout(page, { maxElements: 200 });
			const findings = ruleOutsideViewport(harvest);
			assert.equal(findings.length, 1);
			assert.ok(findings[0].key.includes('#off'));
		});
	} finally {
		await server.close();
	}
});

test('browser: horizontal overflow detected', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startLayoutFixtureServer();
	try {
		const { harvestLayout } = await import('./properties.js');
		const { ruleHorizontalOverflow } = await import('./defects.js');
		await withPage('/overflow', async page => {
			const harvest = await harvestLayout(page, { maxElements: 200 });
			const findings = ruleHorizontalOverflow(harvest);
			assert.equal(findings.length, 1);
			assert.ok(/scrollWidth 20\d\dpx/.test(findings[0].actual), `actual mentions the wide scrollWidth: ${findings[0].actual}`);
		});
	} finally {
		await server.close();
	}
});

test('browser: responsive break at mobile viewport, not desktop', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startLayoutFixtureServer();
	try {
		const { harvestLayout } = await import('./properties.js');
		const { ruleResponsiveBreakage } = await import('./defects.js');
		const { chromium } = await import('playwright');
		const browser = await chromium.launch();
		try {
			const mobile = await browser.newPage({ viewport: { width: 375, height: 667 } });
			await mobile.goto(`http://127.0.0.1:${PORT}/responsive-break`, { waitUntil: 'domcontentloaded' });
			const mobileHarvest = await harvestLayout(mobile, { maxElements: 200 });
			const mobileFindings = ruleResponsiveBreakage(mobileHarvest, { name: 'mobile', width: 375, height: 667 });
			assert.equal(mobileFindings.length, 1, 'flagged at 375px');
			assert.equal(mobileFindings[0].rule, 'broken-responsive');

			const desktop = await browser.newPage({ viewport: { width: 1280, height: 800 } });
			await desktop.goto(`http://127.0.0.1:${PORT}/responsive-break`, { waitUntil: 'domcontentloaded' });
			const desktopHarvest = await harvestLayout(desktop, { maxElements: 200 });
			const desktopFindings = ruleResponsiveBreakage(desktopHarvest, { name: 'desktop', width: 1280, height: 800 });
			assert.equal(desktopFindings.length, 0, 'NOT flagged at 1280px');
		} finally {
			await browser.close();
		}
	} finally {
		await server.close();
	}
});
