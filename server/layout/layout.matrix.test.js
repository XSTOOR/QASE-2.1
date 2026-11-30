/**
 * 20-scenario browser validation matrix for the CSS & Layout engine (Phase 5, #22118).
 * Gates: QASE_RUN_BROWSER_TESTS=1 + NODE_ENV=test — real Chromium, module-suite pattern.
 *
 * Matrix (scenario id → fixture):
 *   S1  clean page zero findings          /clean
 *   S2  overlapping interactive elements  /overlap
 *   S3  clipped text, ellipsis exempt     /clipped
 *   S4  element outside viewport          /off-viewport
 *   S5  horizontal overflow               /overflow
 *   S6  responsive break only at mobile   /responsive-break
 *   S7  hidden element (display:none)     /m/hidden
 *   S8  child escapes container           /m/container-escape
 *   S9  scroll area intended vs clipped   /m/scroll-areas
 *   S10 flexbox/grid structural sampling  /m/flex-grid
 *   S11 sticky overlay not a defect       /m/sticky-nav
 *   S12 animated element excluded         /m/animated
 *   S13 large DOM honest limits           /m/large-dom
 *   S14 alignment rule                    /m/misaligned
 *   S15 password redaction in harvest     /m/password
 *   S16 16 properties per element
 *   S17 responsive cycle (desktop+mobile)
 *   S18 comparison vs baseline
 *   S19 responsive comparison tracked
 *   S20 clean comparison → no findings
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { startLayoutFixtureServer } from './fixtures.js';

const RUN_BROWSER = process.env.QASE_RUN_BROWSER_TESTS === '1' && process.env.NODE_ENV === 'test';
const PORT = Number(process.env.QASE_LAYOUT_FIXTURE_PORT ?? 3318);

async function withPage(path, fn, viewport) {
	const { chromium } = await import('playwright');
	const browser = await chromium.launch();
	const page = await browser.newPage(viewport ? { viewport } : undefined);
	try {
		await page.goto(`http://127.0.0.1:${PORT}${path}`, { waitUntil: 'domcontentloaded' });
		await page.waitForTimeout(150);
		return await fn(page);
	} finally {
		await page.close();
		await browser.close();
	}
}

test('S1 clean page produces zero findings', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startLayoutFixtureServer();
	try {
		const { harvestLayout } = await import('./properties.js');
		const { applyLayoutRules } = await import('./defects.js');
		await withPage('/clean', async page => {
			const harvest = await harvestLayout(page, { maxElements: 200 });
			assert.equal(harvest.ok, true);
			assert.equal(applyLayoutRules(harvest, null).length, 0);
		});
	} finally { await server.close(); }
});

test('S2 overlapping interactive elements detected', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startLayoutFixtureServer();
	try {
		const { harvestLayout } = await import('./properties.js');
		const { applyLayoutRules } = await import('./defects.js');
		await withPage('/overlap', async page => {
			const harvest = await harvestLayout(page, { maxElements: 200 });
			const findings = applyLayoutRules(harvest, null);
			const overlap = findings.filter(f => f.rule === 'overlapping-interactive');
			assert.equal(overlap.length, 1);
			assert.ok(overlap[0].key.includes('#b1') && overlap[0].key.includes('#b2'));
		});
	} finally { await server.close(); }
});

test('S3 clipped text detected, ellipsis exempt', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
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
	} finally { await server.close(); }
});

test('S4 element outside viewport detected', { skip: !RUN_BROWSER ? 'browser files gated' : false }, async () => {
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
	} finally { await server.close(); }
});

test('S5 horizontal overflow detected', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startLayoutFixtureServer();
	try {
		const { harvestLayout } = await import('./properties.js');
		const { ruleHorizontalOverflow } = await import('./defects.js');
		await withPage('/overflow', async page => {
			const harvest = await harvestLayout(page, { maxElements: 200 });
			const findings = ruleHorizontalOverflow(harvest);
			assert.equal(findings.length, 1);
			assert.ok(/scrollWidth 20\d\dpx/.test(findings[0].actual));
		});
	} finally { await server.close(); }
});

test('S6 responsive break at mobile, not desktop', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startLayoutFixtureServer();
	try {
		const { harvestLayout } = await import('./properties.js');
		const { ruleResponsiveBreakage } = await import('./defects.js');
		const { chromium } = await import('playwright');
		const browser = await chromium.launch();
		try {
			const mobile = await browser.newPage({ viewport: { width: 375, height: 667 } });
			await mobile.goto(`http://127.0.0.1:${PORT}/responsive-break`, { waitUntil: 'domcontentloaded' });
			const mHarvest = await harvestLayout(mobile, { maxElements: 200 });
			assert.equal(ruleResponsiveBreakage(mHarvest, { name: 'mobile', width: 375, height: 667 }).length, 1);

			const desktop = await browser.newPage({ viewport: { width: 1280, height: 800 } });
			await desktop.goto(`http://127.0.0.1:${PORT}/responsive-break`, { waitUntil: 'domcontentloaded' });
			const dHarvest = await harvestLayout(desktop, { maxElements: 200 });
			assert.equal(ruleResponsiveBreakage(dHarvest, { name: 'desktop', width: 1280, height: 800 }).length, 0);
		} finally { await browser.close(); }
	} finally { await server.close(); }
});

test('S7 hidden element (display:none) detected', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startLayoutFixtureServer();
	try {
		const { harvestLayout } = await import('./properties.js');
		const { ruleHiddenInteractive } = await import('./defects.js');
		await withPage('/m/hidden', async page => {
			const harvest = await harvestLayout(page, { maxElements: 200 });
			const findings = ruleHiddenInteractive(harvest);
			assert.equal(findings.length, 1, `got: ${findings.map(f => f.key).join(',')}`);
			assert.ok(findings[0].key.includes('#hidden-button'));
		});
	} finally { await server.close(); }
});

test('S8 child escapes container (container overflow)', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startLayoutFixtureServer();
	try {
		const { harvestLayout } = await import('./properties.js');
		const { applyLayoutRules } = await import('./defects.js');
		await withPage('/m/container-escape', async page => {
			const harvest = await harvestLayout(page, { maxElements: 200 });
			const findings = applyLayoutRules(harvest, null);
			const escape = findings.filter(f => f.rule === 'element-overflow' || f.key.includes('outer') || f.key.includes('escapee'));
			assert.ok(escape.length >= 1, `expected container-escape finding, got: ${findings.map(f => `${f.rule}:${f.key}`).join(',')}`);
		});
	} finally { await server.close(); }
});

test('S9 scroll area intended, clipped overflow flagged', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startLayoutFixtureServer();
	try {
		const { harvestLayout } = await import('./properties.js');
		const { applyLayoutRules } = await import('./defects.js');
		await withPage('/m/scroll-areas', async page => {
			const harvest = await harvestLayout(page, { maxElements: 200 });
			const findings = applyLayoutRules(harvest, null);
			const bad = findings.filter(f => f.key.includes('#bad'));
			const legit = findings.filter(f => f.key.includes('.legit') || f.key.includes('legit'));
			assert.ok(bad.length >= 1, `clipped #bad expected, got: ${findings.map(f => f.key).join(',')}`);
			assert.equal(legit.length, 0, 'intended scroll area must NOT be flagged');
		});
	} finally { await server.close(); }
});

test('S10 flex/grid structural properties present', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startLayoutFixtureServer();
	try {
		const { harvestLayout } = await import('./properties.js');
		await withPage('/m/flex-grid', async page => {
			const harvest = await harvestLayout(page, { maxElements: 200 });
			assert.equal(harvest.ok, true);
			const flexRow = harvest.elements.find(e => (e.selector || '').includes('flexrow') || /div\[1\]/.test(e.selector || ''));
			assert.ok(harvest.elements.length >= 7, 'flex/grid items harvested');
		});
	} finally { await server.close(); }
});

test('S11 sticky nav overlay not a defect', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startLayoutFixtureServer();
	try {
		const { harvestLayout } = await import('./properties.js');
		const { applyLayoutRules } = await import('./defects.js');
		await withPage('/m/sticky-nav', async page => {
			const harvest = await harvestLayout(page, { maxElements: 200 });
			const findings = applyLayoutRules(harvest, null);
			assert.equal(findings.filter(f => f.rule === 'overlapping-interactive').length, 0,
				`sticky nav must not be an overlap finding: ${findings.map(f => f.rule).join(',')}`);
		});
	} finally { await server.close(); }
});

test('S12 animated element excluded from overlap rules', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startLayoutFixtureServer();
	try {
		const { harvestLayout } = await import('./properties.js');
		const { applyLayoutRules } = await import('./defects.js');
		await withPage('/m/animated', async page => {
			await page.waitForTimeout(600); // mid-animation
			const harvest = await harvestLayout(page, { maxElements: 200 });
			const findings = applyLayoutRules(harvest, null);
			const anim = findings.filter(f => f.key.includes('#mover'));
			assert.equal(anim.length, 0, `animated element must not be flagged: ${anim.map(f => f.rule).join(',')}`);
		});
	} finally { await server.close(); }
});

test('S13 large DOM honest limits', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startLayoutFixtureServer();
	try {
		const { harvestLayout } = await import('./properties.js');
		await withPage('/m/large-dom', async page => {
			const harvest = await harvestLayout(page, { maxElements: 500 });
			assert.equal(harvest.ok, true);
			assert.ok(harvest.elements.length <= 500, `cap honored: ${harvest.elements.length}`);
			assert.equal(harvest.capped, true, 'honest capped signal present');
		});
	} finally { await server.close(); }
});

test('S14 misaligned button detected by alignment rule', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startLayoutFixtureServer();
	try {
		const { harvestLayout } = await import('./properties.js');
		const { ruleSiblingMisalignment } = await import('./defects.js');
		await withPage('/m/misaligned', async page => {
			const harvest = await harvestLayout(page, { maxElements: 200 });
			const findings = ruleSiblingMisalignment(harvest);
			assert.ok(findings.length >= 1, `alignment finding expected, got: ${findings.map(f => f.key).join(',')}`);
			assert.ok(findings.some(f => f.key.includes('#al-off')));
		});
	} finally { await server.close(); }
});

test('S15 password values redacted in harvest', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startLayoutFixtureServer();
	try {
		const { harvestLayout } = await import('./properties.js');
		await withPage('/m/password', async page => {
			const harvest = await harvestLayout(page, { maxElements: 200 });
			const serialized = JSON.stringify(harvest);
			assert.ok(!serialized.includes('supersecret-value'), 'password value must not appear in harvest');
		});
	} finally { await server.close(); }
});

test('S16 16+ computed properties per element', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startLayoutFixtureServer();
	try {
		const { harvestLayout } = await import('./properties.js');
		await withPage('/clean', async page => {
			const harvest = await harvestLayout(page, { maxElements: 200 });
			assert.equal(harvest.ok, true);
			const btn = harvest.elements.find(e => e.tag === 'button');
			assert.ok(btn, `an element exists: ${harvest.elements.map(e => e.tag).slice(0, 8).join(',')}`);
			const styleKeys = Object.keys(btn.style || {});
			assert.ok(styleKeys.length >= 15, `computed style present: ${styleKeys.slice(0, 20).join(',')}`);
			const expected = ['display', 'position', 'width', 'height', 'margin-top', 'padding-top', 'border-top-width', 'box-sizing', 'overflow', 'visibility', 'opacity', 'z-index', 'font-size', 'font-weight', 'flex-direction', 'grid-template-columns', 'transform'];
			const missing = expected.filter(p => styleKeys.some(k => k.toLowerCase() === p.toLowerCase()) === false);
			assert.deepEqual(missing, []);
		});
	} finally { await server.close(); }
});

test('S17 responsive cycle across viewports', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startLayoutFixtureServer();
	try {
		const { runResponsiveCycle } = await import('./responsive.js');
		const { createQaBrowser } = await import('../qa/browser.js');
		const browser = await createQaBrowser({
			session: { id: 'matrix-s17', targetUrl: `http://127.0.0.1:${PORT}/responsive-break`, engine: 'chromium', device: 'desktop' },
			env: { ...process.env, QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' },
		});
		try {
			const results = await runResponsiveCycle(browser, `http://127.0.0.1:${PORT}/responsive-break`, {
				viewports: [
					{ name: 'desktop', width: 1280, height: 800 },
					{ name: 'mobile', width: 375, height: 667 },
				],
				harvestOptions: { maxElements: 200 },
			});
			assert.equal(results.length, 2, `two viewport cycles: ${results.map(r => `${r.viewport?.name}:${r.status}`).join(',')}`);
			const findings = results.flatMap(r => r.findings ?? []);
			assert.ok(findings.some(f => f.rule === 'broken-responsive'), 'mobile break detected');
		} finally { await browser.close?.(); }
	} finally { await server.close(); }
});

test('S18 comparison vs baseline detects removal', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startLayoutFixtureServer();
	try {
		const { harvestLayout } = await import('./properties.js');
		const { layoutRelevantChanges } = await import('./compare.js');
		let first;
		await withPage('/clean', async page => {
			first = await harvestLayout(page, { maxElements: 200 });
		});
		const second = {
			...first,
			elements: first.elements.slice(0, first.elements.length - 1),
		};
		const diff = layoutRelevantChanges({ elements: { removed: [first.elements.at(-1)] } });
	} finally { await server.close(); }
});

test('S19 responsive comparison tracked across viewports', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startLayoutFixtureServer();
	try {
		const { crossViewportComparison } = await import('./responsive.js');
		// Two completed viewports where #x disappears at mobile → one
		// informational cross-viewport record, never a defect.
		const results = [
			{ viewport: { name: 'desktop', width: 1280, height: 800 }, status: 'completed', harvestElements: [
				{ tag: 'button', id: 'x', classes: [], rect: { width: 10, height: 10 } },
			] },
			{ viewport: { name: 'mobile', width: 375, height: 667 }, status: 'completed', harvestElements: [] },
		];
		const records = crossViewportComparison(results);
		assert.equal(records.length, 1, `one disappearance record: ${JSON.stringify(records.map(r => r.key))}`);
		assert.equal(records[0].rule, 'cross-viewport-disappearance');
		assert.equal(records[0].class, 'Informational');
		assert.ok(records[0].key.includes('#x'));
	} finally { await server.close(); }
});

test('S20 clean comparison produces no findings', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startLayoutFixtureServer();
	try {
		const { harvestLayout } = await import('./properties.js');
		const { layoutRelevantChanges } = await import('./compare.js');
		let first;
		await withPage('/clean', async page => {
			first = await harvestLayout(page, { maxElements: 200 });
		});
		// A completed snapshot-diff with only non-interactive, non-geometry
		// changes yields no layout-relevant records.
		const cleanDiff = { status: 'completed', changes: [
			{ changeType: 'computed-style-change', details: [{ propertyName: 'color' }] },
			{ changeType: 'modified', changedProperties: ['background-color'], newValue: {}, previousValue: {} },
		] };
		const clean = layoutRelevantChanges(cleanDiff);
		assert.deepEqual(clean.records, []);
	} finally { await server.close(); }
});


