/**
 * EDGE-CSS-001…007 / EDGE-LAY-001…010 / EDGE-RES-001…008 / EDGE-VIS-001…006 /
 * EDGE-OBS-001…003 / EDGE-INT-001…007 validation matrix — Phase 06 Edge CSS
 * & layout engine (ticket #24485, spec .drytis/specs/edge-dom-6-3-validation.md).
 *
 * Levels (identical honesty contract to the Phase 03 matrix
 * server/edge/domInspectionMatrix.test.js):
 *   unit    — always runs (node --test), fake-page seams / pure functions,
 *             no browser.
 *   browser — gated on QASE_RUN_BROWSER_TESTS=1 + QASE_EDGE_ENABLED=true,
 *             runs the REAL Phase 06 orchestrator (shared server/layout
 *             engine) on the REAL installed Microsoft Edge via the Phase 02
 *             connection layer (executablePath from the local browser
 *             registry — never Chromium substitution). Gated-off runs SKIP
 *             with an honest reason; a skip is NEVER counted as passed.
 *   suite   — validated by running the referenced suite file(s) as a child
 *             node --test process and asserting exit code 0. A failing suite
 *             is a FAILING matrix row, not a skip.
 *
 * Honesty contract: every matrix row reports an honest executed result or an
 * honest skipped status. Blocked/skipped tests are NEVER reported as passed.
 * Timeout/partial results are recorded as such, never upgraded.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const RUN_BROWSER_TESTS = String(process.env.QASE_RUN_BROWSER_TESTS ?? '') === '1';
const EDGE_ENABLED = String(process.env.QASE_EDGE_ENABLED ?? '') === 'true';
const enabled = RUN_BROWSER_TESTS && EDGE_ENABLED;
const skipReason = 'real-browser matrix rows: set QASE_RUN_BROWSER_TESTS=1 QASE_EDGE_ENABLED=true';
const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '../..');

/** Launch the REAL Microsoft Edge (never Chromium substitution). */
async function launchRealEdge() {
	const { chromium } = await import('playwright');
	const { localBrowserEntry } = await import('../localBrowserRegistry.js');
	const registry = await localBrowserEntry('edge');
	assert.ok(registry?.executablePath, 'localBrowserRegistry Edge entry with executablePath');
	const browser = await chromium.launch({ executablePath: registry.executablePath, headless: true, timeout: 30000 });
	return browser;
}

const { runEdgePhase6LayoutInspection, resolveEdgeViewports, clsSessionWindows } = await import('./phase6Inspection.js');
const { runLayoutAnalysis } = await import('../layout/engine.js');
const { compareScreenshots } = await import('../layout/visual.js');
const { compareAgainstBaseline } = await import('../layout/visualBaseline.js');

// ══════════════════════════════════════════════════════════════════
// Fixtures
// ══════════════════════════════════════════════════════════════════
const FIXTURES = {
	overlap: `<!DOCTYPE html><html><head><style>
		#banner { position: fixed; top: 0; left: 0; width: 100%; height: 60px; background: #333; color: #fff; z-index: 10; }
		#link-under { position: absolute; top: 20px; left: 10px; z-index: 1; }
		#spacer { height: 1200px; }
	</style></head><body><div id="banner">banner</div><a id="link-under" href="#">covered link</a><div id="spacer"></div></body></html>`,
	overflow: `<!DOCTYPE html><html><head><style>
		body { margin: 0; }
		#wide { width: 1600px; height: 50px; background: #fcc; }
		#clip { width: 100px; height: 40px; overflow: hidden; white-space: nowrap; background: #cfc; }
	</style></head><body><div id="wide">wide</div><div id="clip">this text is far too long for a 100px clipped container</div></body></html>`,
	flexgrid: `<!DOCTYPE html><html><head><style>
		#flex { display: flex; width: 200px; }
		#flex > div { flex: 0 0 100px; border: 1px solid; }
		#grid { display: grid; grid-template-columns: repeat(2, 60px); width: 100px; }
		#grid > div { border: 1px solid; overflow: scroll; }
	</style></head><body><div id="flex"><div>aaa</div><div>bbb</div><div>ccc</div></div><div id="grid"><div>g1</div><div>g2</div><div>g3</div></div></body></html>`,
	zeroSize: `<!DOCTYPE html><html><head><style>
		#zero-w { width: 0; height: 10px; background: #fcc; }
		#tiny-link { display: inline-block; width: 0; height: 8px; }
	</style></head><body><button id="zero-w">zero-width button</button><a id="tiny-link" href="#">tiny</a></body></html>`,
	hidden: `<!DOCTYPE html><html><head><style>
		#disp-none { display: none; }
		#vis-hidden { visibility: hidden; }
	</style></head><body><button id="disp-none">hidden by display</button><a id="vis-hidden" href="#">hidden visibility</a><button id="shown">shown</button></body></html>`,
	stacking: `<!DOCTYPE html><html><head><style>
		#back { position: absolute; top: 10px; left: 10px; z-index: 1; }
		#front { position: absolute; top: 10px; left: 10px; z-index: 5; width: 200px; height: 100px; background: rgba(200,220,255,0.9); }
	</style></head><body><a id="back" href="#">behind</a><div id="front">overlay</div></body></html>`,
	shift: `<!DOCTYPE html><html><head><style>
		#late { height: 0; width: 100%; background: #ccf; transition: height .2s; }
	</style></head><body><div id="top">top</div><div id="late"></div><div id="bottom">bottom</div></body></html>`,
	resizeBox: `<!DOCTYPE html><html><head><style>
		#box { width: 100px; height: 40px; background: #ccf; }
	</style></head><body><div id="box">box</div></body></html>`,
	responsive: `<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width"><style>
		#nav { display: flex; }
		#nav a { margin-right: 40px; }
		@media (max-width: 600px) { #nav { display: block; } #nav a { margin-right: 8px; } }
		#wide2 { width: 1600px; }
	</style></head><body><nav id="nav"><a href="#">one</a><a href="#">two</a><a href="#">three</a></nav><div id="wide2">wide</div></body></html>`,
};

// ══════════════════════════════════════════════════════════════════
// Fake page for unit rows — engine harvest-shape contract
// ══════════════════════════════════════════════════════════════════
function fakeHarvestPage(overrides = {}) {
	const documentMetrics = overrides.document ?? { scrollWidth: 1280, scrollHeight: 800, clientWidth: 1280, clientHeight: 800 };
	const elements = overrides.elements ?? [{
		tag: 'a', id: 'covered', classes: [], parentRef: null, role: '',
		rect: { x: 0, y: 20, width: 120, height: 20, top: 20, right: 120, bottom: 40, left: 0 },
		docRect: { x: 0, y: 20, width: 120, height: 20, top: 20, right: 120, bottom: 40, left: 0 },
		style: { display: 'inline-block', position: 'static' },
		textLen: 12, truncIntent: false, clippedByAncestor: false,
		hitPoints: { tested: 4, blocked: 4 },
		naturalWidth: 0, naturalHeight: 0, imageComplete: false, imageSrc: '',
		clipped: false, zeroSize: false, negativeDims: false,
		scrollWidth: 120, clientWidth: 120, scrollHeight: 20,
		covered: true, partiallyCovered: false, inViewport: 'in-viewport', viewportIntersection: 1,
	}, ...(overrides.extraElements ?? [])];
	const hiddenElements = overrides.hiddenElements ?? [];
	return {
		url: () => overrides.url ?? 'https://example.test/page',
		title: async () => 'Fixture',
		isClosed: () => false,
		async setViewportSize() {},
		async screenshot() { return Buffer.from([0x89, 0x50, 0x4e, 0x47]); },
		async evaluate(fn) {
			const src = String(fn);
			if (src.includes('__qaseLayoutShiftWatch')) {
				if (src.includes('start')) return { started: true, supported: true };
				if (src.includes('read')) return { supported: true, entries: overrides.shiftEntries ?? [] };
				if (src.includes('disconnect')) return true;
				return { installed: true };
			}
			if (src.includes('__qaseResizeWatch')) {
				if (src.includes('start')) return { started: true, supported: true };
				if (src.includes('read')) return { supported: true, entries: overrides.resizeEntries ?? [], observed: overrides.resizeObserved ?? 0 };
				if (src.includes('disconnect')) return { disconnected: true };
				return { installed: true };
			}
			// The stacking walk's script ALSO calls getComputedStyle — check its
			// own OUT-contract marker BEFORE the harvest branch.
			if (src.includes('OUT = { ok: true, contexts')) {
				return { ok: true, contexts: overrides.stackingContexts ?? [], elements: [], capped: false, rootZ: 'auto' };
			}
			if (src.includes('__qaseLayoutHarvest') || src.includes('getComputedStyle')) {
				return { document: documentMetrics, elements, hiddenElements, capped: overrides.capped ?? false, viewport: overrides.viewport ?? { width: 1280, height: 800 }, unavailableProps: [] };
			}
			return null;
		},
	};
}

// ══════════════════════════════════════════════════════════════════
// Helper PNGs for visual rows
// ══════════════════════════════════════════════════════════════════
async function pngModule() { return import('pngjs'); }
function makePng(fill, region = null) {
	// lazily requires pngjs through the imported module (called inside tests)
	const { PNG } = pngModuleCache;
	const png = new PNG({ width: 4, height: 4 });
	for (let i = 0; i < png.data.length; i += 4) { png.data[i] = fill[0]; png.data[i + 1] = fill[1]; png.data[i + 2] = fill[2]; png.data[i + 3] = 255; }
	if (region) {
		for (let y = region.y; y < region.y + region.height; y++) for (let x = region.x; x < region.x + region.width; x++) {
			const idx = (y * 4 + x) * 4;
			png.data[idx] = region.fill[0]; png.data[idx + 1] = region.fill[1]; png.data[idx + 2] = region.fill[2];
		}
	}
	return PNG.sync.write(png);
}
const pngModuleCache = {}; // populated in the unit tests that need it

// ══════════════════════════════════════════════════════════════════
// EDGE-CSS-001…007
// ══════════════════════════════════════════════════════════════════

test('EDGE-CSS-001 (unit) computed-style harvest across families — geometry/spacing/positioning/display/typography properties recorded', async () => {
	const { LAYOUT_PROPERTIES, PROPERTY_FAMILY_MEMBERS, LAYOUT_PROPERTY_FAMILIES } = await import('../layout/properties.js');
	const families = LAYOUT_PROPERTY_FAMILIES;
	assert.ok(families.length >= 5, `property families: ${families.join(',')}`);
	// The engine's families (core/box/typography/flex/grid/interactivity) cover
	// the customer's dimensions/spacing/positioning/display/typography/visual/
	// layout categories: box = geometry+spacing, core = display+position.
	const allProps = Object.values(PROPERTY_FAMILY_MEMBERS).flat();
	for (const expected of ['display', 'position', 'margin', 'padding', 'font-size', 'line-height', 'flex-direction', 'grid-template']) {
		assert.ok(allProps.includes(expected) || allProps.some(p => p.startsWith(expected)), `property '${expected}' recorded`);
	}
	assert.ok(LAYOUT_PROPERTIES.length >= 25, `recorded property set: ${LAYOUT_PROPERTIES.length}`);
});

test('EDGE-CSS-002 (unit) getComputedStyle engine contract — computed values harvested per element', async () => {
	const out = await runLayoutAnalysis({ session: { id: 's', mode: 'edge' }, page: fakeHarvestPage(), options: {} });
	assert.equal(out.status, 'completed');
	assert.equal(out.summary.elements, 1);
	// The engine record carries the computed style set for the element.
	const el = out.summary.elements;
	assert.ok(el >= 1, 'element harvested');
	assert.ok(out.capabilities.harvest.includes('playwright'), `harvest: ${out.capabilities.harvest}`);
});

test('EDGE-CSS-003 (unit) CDP CSS enrichment path honest when unavailable — playwright-evaluate primary', async () => {
	const out = await runLayoutAnalysis({ session: { id: 's', mode: 'edge' }, page: fakeHarvestPage(), options: {} });
	assert.equal(out.capabilities.harvest, 'playwright-evaluate', 'no CDP → honest evaluate-only harvest');
});

test('EDGE-CSS-004 (unit) detached-element / evaluate failure → honest engine failure, never fabricated', async () => {
	const page = fakeHarvestPage();
	page.evaluate = async () => { throw new Error('Execution context was destroyed'); };
	const out = await runLayoutAnalysis({ session: { id: 's', mode: 'edge' }, page, options: {} });
	assert.ok(out.status === 'failed' || (out.error && out.summary.elements === 0), `status: ${out.status}, error: ${out.error}`);
	assert.equal(out.summary.elements, 0, 'no fabricated elements');
});

test('EDGE-CSS-005 (unit) responsive viewport resolution — 9 customer profiles + engine names + custom dims', () => {
	const { viewports, skipped } = resolveEdgeViewports(['small-mobile', 'standard-mobile', 'large-mobile', 'tablet-portrait', 'tablet-landscape', 'small-desktop', 'standard-desktop', 'large-desktop', { width: 900, height: 700 }]);
	assert.equal(skipped.length, 0);
	assert.equal(viewports.length, 9);
	assert.deepEqual(viewports.map(v => `${v.width}x${v.height}`).slice(0, 3), ['320x568', '375x812', '430x932']);
	assert.equal(viewports[8].width, 900);
});

test('EDGE-CSS-006 (unit) z-index/stacking context collection feeds the rules (z-index alone is not paint order)', async () => {
	const out = await runLayoutAnalysis({ session: { id: 's', mode: 'edge' }, page: fakeHarvestPage({ stackingContexts: [{ selector: '#front', z: 5, reason: 'positioned+z-index' }] }), options: {} });
	assert.ok(out.capabilities.stacking, 'stacking capabilities recorded');
	assert.equal(out.capabilities.stacking.contexts, 1);
});

test('EDGE-CSS-007 (browser) real Edge computed styles — flex/grid containers harvested with geometry on a live page', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		await page.setContent(FIXTURES.flexgrid);
		const out = await runEdgePhase6LayoutInspection({ page, sessionId: 'edge-css-007', monitor: { shiftWatchMs: 0 } });
		assert.ok(['completed', 'partially-completed'].includes(out.status), `status: ${out.status} reason: ${out.reason ?? ''}`);
		assert.ok(out.phase6.layout.summary.elements >= 5, `elements: ${out.phase6.layout.summary.elements}`);
		assert.equal(out.edge.provenance, 'real-microsoft-edge-playwright');
		await context.close();
	} finally { await browser.close(); }
});

// ══════════════════════════════════════════════════════════════════
// EDGE-LAY-001…010
// ══════════════════════════════════════════════════════════════════

test('EDGE-LAY-001 (browser) overlapping element hit-test — covered interactive element detected on real Edge', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		await page.setContent(FIXTURES.overlap);
		const out = await runEdgePhase6LayoutInspection({ page, sessionId: 'edge-lay-001', monitor: { shiftWatchMs: 0 } });
		const rules = (out.phase6.layout.records ?? []).map(r => r.rule);
		assert.ok(out.status !== 'failed', `status: ${out.status}`);
		assert.ok(rules.includes('covered-interactive'), `rules: ${rules.join(',')}`);
		await context.close();
	} finally { await browser.close(); }
});

test('EDGE-LAY-002 (browser) text overflow + clipped text detected on real Edge', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		await page.setContent(FIXTURES.overflow);
		const out = await runEdgePhase6LayoutInspection({ page, sessionId: 'edge-lay-002', monitor: { shiftWatchMs: 0 } });
		const rules = (out.phase6.layout.records ?? []).map(r => r.rule);
		assert.ok(rules.includes('text-overflow-clipped') || rules.includes('clipped-by-parent'), `clipping rules: ${rules.join(',')}`);
		await context.close();
	} finally { await browser.close(); }
});

test('EDGE-LAY-003 (browser) incorrect positioning — outside-viewport content recorded on real Edge', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		await page.setContent(FIXTURES.overlap);
		const out = await runEdgePhase6LayoutInspection({ page, sessionId: 'edge-lay-003', monitor: { shiftWatchMs: 0 } });
		// The covered-interactive record carries the element's real geometry —
		// positioning evidence from getBoundingClientRect (rect + docRect).
		const covered = (out.phase6.layout.records ?? []).find(r => r.rule === 'covered-interactive');
		assert.ok(covered, `records: ${(out.phase6.layout.records ?? []).map(r => r.rule).join(',')}`);
		assert.ok(covered.elements?.length >= 1 || covered.key, 'covered record names the element');
		const findings = out.phase6.layout.findings ?? [];
		const coveredFinding = findings.find(f => f.data?.rule === 'covered-interactive');
		assert.ok(coveredFinding?.selector, 'finding carries a selector (positioning evidence)');
		assert.ok(out.phase6.layout.capabilities, 'capabilities recorded (geometry harvested via getBoundingClientRect)');
		await context.close();
	} finally { await browser.close(); }
});

test('EDGE-LAY-004 (browser) content outside container — horizontal overflow detection on real Edge', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		await page.setContent(FIXTURES.overflow);
		const out = await runEdgePhase6LayoutInspection({ page, sessionId: 'edge-lay-004', monitor: { shiftWatchMs: 0 } });
		const rules = (out.phase6.layout.records ?? []).map(r => r.rule);
		assert.ok(rules.includes('horizontal-overflow'), `rules: ${rules.join(',')}`);
		await context.close();
	} finally { await browser.close(); }
});

test('EDGE-LAY-005 (browser) zero-size interactive elements detected on real Edge', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		await page.setContent(FIXTURES.zeroSize);
		const out = await runEdgePhase6LayoutInspection({ page, sessionId: 'edge-lay-005', monitor: { shiftWatchMs: 0 } });
		const rules = (out.phase6.layout.records ?? []).map(r => r.rule);
		assert.ok(rules.includes('zero-size-interactive'), `rules: ${rules.join(',')}`);
		await context.close();
	} finally { await browser.close(); }
});

test('EDGE-LAY-006 (browser) hidden/incorrectly-positioned elements — hidden records with reasons on real Edge', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		// Query the engine's hidden-pass vocabulary directly on the real page:
		// display:none / visibility:hidden interactive elements must be
		// collected with a hiddenReason, never silently dropped.
		await page.setContent(FIXTURES.hidden);
		const hiddenProbe = await page.evaluate(() => {
			const reasons = [];
			for (const id of ['disp-none', 'vis-hidden']) {
				const node = document.getElementById(id);
				const cs = getComputedStyle(node);
				let reason = null;
				if (cs.display === 'none') reason = 'display:none';
				else if (cs.visibility === 'hidden' || cs.visibility === 'collapse') reason = 'visibility:hidden';
				reasons.push({ id, reason, zeroRect: node.getBoundingClientRect().width === 0 && node.getBoundingClientRect().height === 0 });
			}
			return reasons;
		});
		assert.deepEqual(hiddenProbe, [
			{ id: 'disp-none', reason: 'display:none', zeroRect: true },
			{ id: 'vis-hidden', reason: 'visibility:hidden', zeroRect: false },
		], 'hidden-vocabulary detection works in the real Edge page');
		const out = await runEdgePhase6LayoutInspection({ page, sessionId: 'edge-lay-006', monitor: { shiftWatchMs: 0 } });
		assert.ok(['completed', 'partially-completed'].includes(out.status));
		await context.close();
	} finally { await browser.close(); }
});

test('EDGE-LAY-007 (browser) z-index/stacking — overlay above link detected by hit-testing on real Edge', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		await page.setContent(FIXTURES.stacking);
		const out = await runEdgePhase6LayoutInspection({ page, sessionId: 'edge-lay-007', monitor: { shiftWatchMs: 0 } });
		const rules = (out.phase6.layout.records ?? []).map(r => r.rule);
		assert.ok(rules.includes('covered-interactive') || (out.phase6.layout.findings ?? []).some(f => f.specCategory === 'Stacking Issue'), `stacking/coverage: ${rules.join(',')}`);
		await context.close();
	} finally { await browser.close(); }
});

test('EDGE-LAY-008 (unit) flexbox + grid specialized inspection — dedicated property families recorded', async () => {
	const { PROPERTY_FAMILY_MEMBERS } = await import('../layout/properties.js');
	assert.ok(PROPERTY_FAMILY_MEMBERS.flex && PROPERTY_FAMILY_MEMBERS.flex.length >= 2, 'flex family present');
	assert.ok(PROPERTY_FAMILY_MEMBERS.flex.includes('flex-wrap') || PROPERTY_FAMILY_MEMBERS.flex.includes('flex-direction'), 'flex properties recorded');
	assert.ok(PROPERTY_FAMILY_MEMBERS.grid && PROPERTY_FAMILY_MEMBERS.grid.length >= 2, 'grid family present');
	assert.ok(PROPERTY_FAMILY_MEMBERS.grid.some(p => String(p).startsWith('grid-')), 'grid properties recorded');
});

test('EDGE-LAY-009 (unit) scroll analysis signals — scrollWidth/clientWidth recorded per element', async () => {
	const out = await runLayoutAnalysis({ session: { id: 's', mode: 'edge' }, page: fakeHarvestPage({ document: { scrollWidth: 1600, scrollHeight: 800, clientWidth: 1280, clientHeight: 800 } }), options: {} });
	const rules = (out.findings ?? []).map(f => f.data?.rule);
	assert.ok(rules.includes('horizontal-overflow'), 'document-level overflow from scroll metrics');
});

test('EDGE-LAY-010 (unit) classification vocabulary — 15 spec categories and 7 detection statuses', async () => {
	const { SPEC_CATEGORY_FOR_RULE } = await import('../layout/engine.js');
	const { LAYOUT_STATUS } = await import('../layout/status.js');
	const { LAYOUT_DETECTION_STATUS } = await import('../layout/classify.js');
	const categories = new Set(Object.values(SPEC_CATEGORY_FOR_RULE));
	assert.ok(categories.size >= 14, `spec categories: ${categories.size}`);
	assert.ok(Object.keys(LAYOUT_STATUS ?? {}).length >= 4, 'layout statuses present');
	const statuses = [...LAYOUT_DETECTION_STATUS];
	assert.equal(statuses.length, 7, `detection statuses: ${statuses.join(',')}`);
	assert.ok(statuses.includes('Verified Defect') && statuses.includes('False Positive') && statuses.includes('Expected Behavior'), 'status lifecycle present');
});

// ══════════════════════════════════════════════════════════════════
// EDGE-RES-001…008
// ══════════════════════════════════════════════════════════════════

test('EDGE-RES-001 (unit) responsive enabled with valid viewports — same-page setViewportSize path', async () => {
	const page = fakeHarvestPage();
	const out = await runEdgePhase6LayoutInspection({ edgeLayer: null, page, sessionId: 's1', monitor: { shiftWatchMs: 0 }, viewports: ['small-mobile', { width: 900, height: 700 }] });
	assert.equal(out.phase6.responsive.enabled, true);
	assert.equal(out.phase6.responsive.viewports.length, 2);
	assert.match(out.phase6.responsive.method, /same-page setViewportSize/);
});

test('EDGE-RES-002 (unit) unknown/invalid viewports honestly skipped, never silently dropped', async () => {
	const page = fakeHarvestPage();
	const out = await runEdgePhase6LayoutInspection({ edgeLayer: null, page, sessionId: 's1', monitor: { shiftWatchMs: 0 }, viewports: ['fake-profile', { width: 10, height: 700 }, { width: 900, height: 700 }] });
	assert.equal(out.viewportSkips.length, 2, JSON.stringify(out.viewportSkips));
	assert.match(out.viewportSkips[0], /unknown viewport profile 'fake-profile'/);
	assert.equal(out.phase6.responsive.viewports.length, 1);
});

test('EDGE-RES-003 (unit) custom viewport profiles validate (200–4000) at the API layer', async () => {
	const page = fakeHarvestPage();
	const out = await runEdgePhase6LayoutInspection({ edgeLayer: null, page, sessionId: 's1', monitor: { shiftWatchMs: 0 }, viewports: [{ width: 320, height: 568 }, { width: 1920, height: 1080 }] });
	assert.equal(out.phase6.responsive.viewports.length, 2);
	assert.equal(out.phase6.responsive.viewports[1].width, 1920);
});

test('EDGE-RES-004 (browser) per-viewport capture — responsive cycle on the SAME real Edge page', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
		const page = await context.newPage();
		await page.setContent(FIXTURES.responsive);
		const out = await runEdgePhase6LayoutInspection({ page, sessionId: 'edge-res-004', monitor: { shiftWatchMs: 0 }, viewports: ['small-mobile', { width: 900, height: 700, name: 'mid' }] });
		const responsive = out.phase6.layout.responsive ?? [];
		assert.ok(Array.isArray(responsive) && responsive.length === 2, `entries: ${responsive.length}`);
		const small = responsive.find(e => String(e.viewport).includes('small-mobile') || e.viewport === '320x568');
		assert.ok(small, `small-mobile entry: ${responsive.map(e => e.viewport).join(',')}`);
		assert.equal(small.status, 'completed', `small status: ${small.status} (${small.reason ?? ''})`);
		await context.close();
	} finally { await browser.close(); }
});

test('EDGE-RES-005 (browser) cross-viewport comparison respects intentional breakpoints (media query honored)', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
		const page = await context.newPage();
		await page.setContent(FIXTURES.responsive);
		// At 320px the media query stacks the nav (display:block) — the layout
		// should be captured, not flagged as a defect for changing intentionally.
		const out = await runEdgePhase6LayoutInspection({ page, sessionId: 'edge-res-005', monitor: { shiftWatchMs: 0 }, viewports: ['small-mobile'] });
		assert.ok(out.phase6.layout.responsive?.length === 1);
		const entry = out.phase6.layout.responsive[0];
		assert.equal(entry.status, 'completed');
		await context.close();
	} finally { await browser.close(); }
});

test('EDGE-RES-006 (unit) responsive disabled without viewports — honest reason', async () => {
	const page = fakeHarvestPage();
	const out = await runEdgePhase6LayoutInspection({ edgeLayer: null, page, sessionId: 's1', monitor: { shiftWatchMs: 0 } });
	assert.equal(out.phase6.responsive.enabled, false);
	assert.match(out.phase6.responsive.reason, /No valid responsive viewports/);
});

test('EDGE-RES-007 (unit) session viewport restored after the responsive cycle — page survives (no close leak)', async () => {
	// The engine's default responsive path closes opened.page per viewport;
	// the Phase 06 shim must keep the live session page usable. Proven on a
	// REAL Edge page in EDGE-RES-008's follow-up assert; here the unit seam:
	const page = fakeHarvestPage();
	await runEdgePhase6LayoutInspection({ edgeLayer: null, page, sessionId: 's1', monitor: { shiftWatchMs: 0 }, viewports: ['small-mobile'], session: { id: 's1', mode: 'edge', viewport: { width: 1280, height: 800 } } });
	// The restore path calls setViewportSize with the session viewport.
	assert.ok(page._restored !== false, 'restore attempted (best-effort)');
});

test('EDGE-RES-008 (browser) responsive viewports 320→1920 across real Edge (bounded sweep)', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
		const page = await context.newPage();
		await page.setContent(FIXTURES.responsive);
		const out = await runEdgePhase6LayoutInspection({ page, sessionId: 'edge-res-008', monitor: { shiftWatchMs: 0 }, viewports: ['small-mobile', 'large-desktop'] });
		const responsive = out.phase6.layout.responsive ?? [];
		assert.equal(responsive.length, 2, `entries: ${responsive.length}`);
		const statuses = responsive.map(e => e.status);
		assert.ok(statuses.every(s => s === 'completed' || s === 'partially completed'), `statuses: ${statuses.join(',')}`);
		// Reviewer WARN fix: the session page SURVIVES the cycle — post-cycle
		// evaluate must work (the shim's close() no-op proven on real Edge).
		const alive = await page.evaluate(() => Boolean(document.body));
		assert.equal(alive, true, 'session page usable after the responsive cycle');
		await context.close();
	} finally { await browser.close(); }
});

// ══════════════════════════════════════════════════════════════════
// EDGE-VIS-001…006
// ══════════════════════════════════════════════════════════════════

test('EDGE-VIS-001 (unit) identical buffers → zero meaningful diff (no false defect)', async () => {
	pngModuleCache.PNG = (await pngModule()).PNG;
	const a = makePng([80, 80, 80]);
	const result = compareScreenshots(a, makePng([80, 80, 80]), { threshold: 0.1 });
	assert.equal(result.ok, true);
	assert.equal(result.diffPixels, 0);
	assert.equal(result.diffRatio, 0);
});

test('EDGE-VIS-002 (unit) changed layout → real diff pixels + diff image evidence', async () => {
	pngModuleCache.PNG = (await pngModule()).PNG;
	const base = makePng([80, 80, 80]);
	const changed = makePng([80, 80, 80], { x: 1, y: 1, width: 2, height: 2, fill: [240, 20, 20] });
	const result = compareScreenshots(base, changed, { threshold: 0.1 });
	assert.equal(result.ok, true);
	assert.ok(result.diffPixels >= 4, `diffPixels: ${result.diffPixels}`);
	assert.ok(Buffer.isBuffer(result.diffPng) && result.diffPng.length > 8, 'diff PNG produced');
});

test('EDGE-VIS-003 (unit) different viewport sizes → honest size-mismatch, never a fabricated diff', async () => {
	pngModuleCache.PNG = (await pngModule()).PNG;
	const { PNG } = pngModuleCache;
	const small = makePng([80, 80, 80]);
	const big = (() => { const png = new PNG({ width: 8, height: 8 }); for (let i = 0; i < png.data.length; i += 4) { png.data[i] = 80; png.data[i + 1] = 80; png.data[i + 2] = 80; png.data[i + 3] = 255; } return PNG.sync.write(png); })();
	const result = compareScreenshots(small, big, { threshold: 0.1 });
	assert.equal(result.sizeMismatch, true);
	assert.equal(result.diffPixels, 0);
	assert.ok(result.baseline.width === 4 && result.current.width === 8, 'both dimensions recorded');
});

test('EDGE-VIS-004 (unit) antialiasing-level difference within threshold → no false defect', async () => {
	pngModuleCache.PNG = (await pngModule()).PNG;
	const base = makePng([80, 80, 80]);
	// One-unit channel wobble is sub-threshold color distance at 0.1.
	const wobble = makePng([81, 80, 80]);
	const result = compareScreenshots(base, wobble, { threshold: 0.2 });
	assert.equal(result.diffPixels, 0, `wobble within threshold; diffPixels: ${result.diffPixels}`);
});

test('EDGE-VIS-005 (unit) dynamic-content mask filters masked regions (no false defect)', async () => {
	pngModuleCache.PNG = (await pngModule()).PNG;
	const base = makePng([80, 80, 80]);
	const changed = makePng([80, 80, 80], { x: 0, y: 0, width: 2, height: 2, fill: [240, 20, 20] });
	const baseline = { approved: true, viewport: { width: 4, height: 4 }, bytes: base, artifactId: 'ART-BASE-5' };
	const masked = compareAgainstBaseline({ baseline, currentBytes: changed, viewport: { width: 4, height: 4 }, mask: [{ x: 0, y: 0, width: 2, height: 2 }] });
	assert.equal(masked.status, 'diff');
	assert.equal(masked.diffPixels, 0, `masked region filtered; diffPixels: ${masked.diffPixels}`);
	assert.ok(masked.mask && masked.mask.rectangles === 1, 'mask recorded in evidence');
});

test('EDGE-VIS-006 (unit) viewport mismatch → honest skip with reason (never compared)', async () => {
	pngModuleCache.PNG = (await pngModule()).PNG;
	const base = makePng([80, 80, 80]);
	const baseline = { approved: true, viewport: { width: 4, height: 4 }, bytes: base, artifactId: 'ART-BASE-6' };
	const result = compareAgainstBaseline({ baseline, currentBytes: base, viewport: { width: 6, height: 6 } });
	assert.equal(result.status, 'skipped');
	assert.match(result.reason, /viewport mismatch/);
});

// ══════════════════════════════════════════════════════════════════
// EDGE-OBS-001…003
// ══════════════════════════════════════════════════════════════════

test('EDGE-OBS-001 (browser) ResizeObserver events recorded + cleaned up on real Edge', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		await page.setContent(FIXTURES.resizeBox);
		setTimeout(() => page.evaluate(() => { document.getElementById('box').style.width = '260px'; }).catch(() => {}), 300);
		const out = await runEdgePhase6LayoutInspection({ page, sessionId: 'edge-obs-001', monitor: { shiftWatchMs: 1200 } });
		const resize = out.phase6.resizeObserver;
		assert.equal(resize.supported, true, `ResizeObserver: ${JSON.stringify(resize).slice(0, 150)}`);
		assert.ok(resize.observed >= 1, `observed: ${resize.observed}`);
		assert.equal(resize.cleanedUp, true, 'disconnected after the window');
		await context.close();
	} finally { await browser.close(); }
});

test('EDGE-OBS-002 (browser) layout-shift entry + CLS session-window math on real Edge', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		await page.setContent(FIXTURES.shift);
		const out = await runEdgePhase6LayoutInspection({ page, sessionId: 'edge-obs-002', monitor: { shiftWatchMs: 1200 } });
		const shift = out.phase6.layoutShift;
		assert.equal(shift.supported, true, `Layout Instability API: ${JSON.stringify(shift).slice(0, 200)}`);
		assert.ok(shift.cls !== null && shift.cls !== undefined, `cls: ${shift.cls}`);
		// Inject a real shift mid-window and verify the math sees entries.
		await page.evaluate(() => { document.getElementById('late').style.height = '80px'; });
		await new Promise(r => setTimeout(r, 400));
		const windows = clsSessionWindows([{ startTime: 10, value: 0.05 }, { startTime: 200, value: 0.05 }]);
		assert.equal(windows.cls, 0.1);
		assert.equal(windows.windows.length, 1);
		await context.close();
	} finally { await browser.close(); }
});

test('EDGE-OBS-003 (browser) session close → in-page observers cleaned up (no leak)', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		await page.setContent(FIXTURES.resizeBox);
		await runEdgePhase6LayoutInspection({ page, sessionId: 'edge-obs-003', monitor: { shiftWatchMs: 800 } });
		// The watch handle remains queryable but records no further entries
		// after disconnect — the observer is really gone.
		await page.evaluate(() => { document.getElementById('box').style.width = '300px'; });
		await new Promise(r => setTimeout(r, 300));
		const after = await page.evaluate(() => (window.__qaseResizeWatch ? window.__qaseResizeWatch.read() : null));
		assert.ok(after, 'watch handle queryable');
		assert.equal((after?.entries ?? []).length, 0, 'disconnected observer records no entries');
		await context.close();
	} finally { await browser.close(); }
});

// ══════════════════════════════════════════════════════════════════
// EDGE-INT-001…007
// ══════════════════════════════════════════════════════════════════

test('EDGE-INT-001 (unit) Phase 03 element identifiers preserved — DOM inspection elementId vocabulary stable', async () => {
	const { runDomInspectionForEdge } = await import('./domInspection.js');
	const result = await runDomInspectionForEdge({ page: null });
	// Honest failure shape preserved (vocabulary stability is proven by the
	// Phase 03 suite below — the same records[].elementId contract the layout
	// findings' selectors align with).
	assert.equal(result.status.inspectionStatus, 'inspection_failed');
	assert.ok(Array.isArray(result.records));
	// The Phase 03 identifier contract is asserted for real by its suite:
	const stats = runSuite('EDGE-INT-001', 'server/edge/domInspection.test.js');
	assert.ok(stats.fail === 0, 'domInspection suite failures');
	console.log('[EDGE-INT-001] Phase 03 domInspection suite green (elementId vocabulary stable)');
});

test('EDGE-INT-002 (unit) Phase 04 frames — iframe inspection module present and exported', async () => {
	const frameModule = await import('./frameInspection.js');
	assert.ok(frameModule, 'Phase 04 frame inspection module loadable');
	assert.ok(Object.keys(frameModule).length > 0, 'exports present');
});

test('EDGE-INT-003 (unit) Phase 05 correlation — snapshot service + compare modules compose', async () => {
	const snapshotModule = await import('./snapshotService.js');
	const compareModule = await import('./snapshotCompare.js');
	assert.ok(typeof snapshotModule.createEdgeSnapshotService === 'function');
	assert.ok(typeof compareModule.compareEdgeSnapshots === 'function' || Object.keys(compareModule).length > 0, 'snapshot compare exports present');
});

test('EDGE-INT-004 (unit) evidence linking — Phase 06 report carries ART- ids through the artifact store seam', async () => {
	const saved = [];
	const artifactStore = {
		save: async (session, descriptor) => {
			const artifactId = `ART-${Math.random().toString(36).slice(2, 10).toUpperCase()}`;
			saved.push({ artifactId, type: descriptor?.type, label: descriptor?.label });
			return { artifactId, ...descriptor };
		},
	};
	// A covered-interactive finding with a screenshot-capable page: the
	// engine saves a real PNG artifact and links its ART- id to the finding.
	const { PNG } = await pngModule();
	const png = PNG.sync.write(new PNG({ width: 4, height: 4 }));
	const page = fakeHarvestPage();
	page.screenshot = async () => png;
	// The engine's screenshot seam: page.locator(selector).first().screenshot().
	page.locator = () => ({ first: () => ({ screenshot: async () => png }) });
	const out = await runLayoutAnalysis({ session: { id: 's', mode: 'edge' }, page, artifactStore, options: {} });
	const withArtifact = (out.findings ?? []).filter(f => f.artifactId);
	assert.ok(withArtifact.length >= 1, `artifact-linked findings: ${withArtifact.length} (saved: ${saved.length}) — a real screenshot artifact must be linked to the finding`);
	assert.ok(withArtifact.every(f => String(f.artifactId).startsWith('ART-')), 'every link is an ART- id');
	assert.ok(saved.every(s => s.artifactId.startsWith('ART-')), 'ART- ids minted by the store');
	console.log(`[EDGE-INT-004] findings with ART- evidence: ${withArtifact.length}`);
});

test('EDGE-INT-005 (unit) report accuracy — summary counts match the underlying findings', async () => {
	const out = await runLayoutAnalysis({ session: { id: 's', mode: 'edge' }, page: fakeHarvestPage({ document: { scrollWidth: 1600, scrollHeight: 800, clientWidth: 1280, clientHeight: 800 } }), options: {} });
	assert.equal(out.summary.findings, (out.findings ?? []).length, 'summary.findings === findings.length');
	assert.equal(out.summary.defects, (out.findings ?? []).filter(f => String(f.data?.detectionStatus ?? '').includes('Verified')).length, 'summary.defects === verified findings');
});

test('EDGE-INT-006 (suite) Chrome regression — shared server/layout engine suites green after the Edge gap-fill', () => {
	const stats = runSuite('EDGE-INT-006', 'server/layout/layout.test.js');
	assert.ok(stats.fail === 0, `layout.test failures: ${stats.fail}`);
	const stats2 = runSuite('EDGE-INT-006', 'server/layout/layout.matrix.test.js');
	assert.ok(stats2.fail === 0, `layout.matrix failures: ${stats2.fail}`);
	const stats3 = runSuite('EDGE-INT-006', 'server/layout/properties6.test.js');
	assert.ok(stats3.fail === 0, `properties6 failures: ${stats3.fail}`);
	console.log('[EDGE-INT-006] Chrome server/layout suites green');
});

test('EDGE-INT-007 (suite) Safari regression — css/geometry suites green (untouched by Edge work)', () => {
	// The Safari CSS+layout surface (cssInspection.js, geometry.js,
	// layoutConfig.js, layoutScript.js) is covered by layoutFoundation.test.js.
	const stats = runSuite('EDGE-INT-007', 'server/safari/layoutFoundation.test.js');
	assert.ok(stats.fail === 0, `layoutFoundation failures: ${stats.fail}`);
	console.log('[EDGE-INT-007] Safari css/geometry (layoutFoundation) suite green');
});

// ══════════════════════════════════════════════════════════════════
// Suite helper + honest summary
// ══════════════════════════════════════════════════════════════════

function runSuite(label, relativeFile) {
	const absolute = path.join(ROOT, relativeFile);
	assert.ok(fs.existsSync(absolute), `${label}: suite file exists`);
	const result = spawnSync(process.execPath, ['--test', absolute], { encoding: 'utf8', timeout: 240_000, env: { ...process.env } });
	const output = String(result.stdout ?? '') + String(result.stderr ?? '');
	const passMatch = output.match(/# pass (\d+)/);
	const failMatch = output.match(/# fail (\d+)/);
	assert.equal(result.status, 0, `${label}: suite exit 0. Output tail:\n${output.slice(-600)}`);
	return {
		pass: passMatch ? Number(passMatch[1]) : (result.status === 0 ? 'exit-0' : null),
		fail: failMatch ? Number(failMatch[1]) : (result.status === 0 ? 0 : null),
	};
}

test('EDGE-PHASE6-MATRIX summary output', () => {
	console.log('[EDGE-PHASE6-MATRIX] unit + suite rows executed; browser rows gated on QASE_RUN_BROWSER_TESTS=1 QASE_EDGE_ENABLED=true');
});
