/**
 * Layout analysis unit tests (DOM Intelligence Phase 5, #22034).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PNG } from 'pngjs';
import { LAYOUT_VERSION, LAYOUT_STATUS, LAYOUT_VIEWPORTS, aggregateLayoutStatus, createLayoutReport } from './status.js';
import { rectsOverlap, rectContains, withTimeout } from './internal.js';
import { compareScreenshots, visualEvidence } from './visual.js';
import {
	ruleOverlappingInteractive, ruleTextOverflowClipped, ruleOutsideViewport,
	ruleHorizontalOverflow, ruleCoveredInteractive, ruleZeroSizeInteractive,
	ruleResponsiveBreakage, applyLayoutRules,
	ruleSiblingMisalignment, ruleUnusualSpacing, ruleElementContentOverflow,
} from './defects.js';
import { runLayoutAnalysis, SPEC_CATEGORY_FOR_RULE } from './engine.js';
import { layoutEnabled, attachLayoutMonitor } from './layoutBridge.js';
import { candidate as candidateFactory } from '../qa/findings.js';

const rect = (x, y, w, h) => ({ left: x, top: y, right: x + w, bottom: y + h, width: w, height: h });
const visible = { display: 'block', visibility: 'visible', opacity: '1' };

// --- status ---

test('status: aggregate + skeleton', () => {
	assert.equal(aggregateLayoutStatus([LAYOUT_STATUS.COMPLETED, LAYOUT_STATUS.PARTIAL]), LAYOUT_STATUS.PARTIAL);
	assert.equal(aggregateLayoutStatus([LAYOUT_STATUS.FAILED]), LAYOUT_STATUS.FAILED);
	assert.equal(aggregateLayoutStatus([]), LAYOUT_STATUS.COMPLETED);
	const { report, finalize } = createLayoutReport({ url: 'https://x.example' });
	assert.equal(report.version, LAYOUT_VERSION);
	const done = finalize();
	assert.ok(done.completedAt);
	assert.equal(LAYOUT_VIEWPORTS.length, 3);
	assert.equal(LAYOUT_VIEWPORTS[2].width, 375);
});

// --- geometry ---

test('geometry: overlap ratio and containment with tolerance', () => {
	assert.ok(rectsOverlap(rect(0, 0, 100, 50), rect(50, 0, 100, 50)) > 0.4);
	assert.equal(rectsOverlap(rect(0, 0, 10, 10), rect(100, 100, 10, 10)), 0);
	assert.ok(rectContains(rect(0, 0, 100, 100), rect(2, 2, 50, 50)));
	assert.ok(rectContains(rect(0, 0, 100, 100), rect(98, 98, 4, 4), 3), '±2px tolerance');
	assert.ok(!rectContains(rect(0, 0, 100, 100), rect(101, 0, 10, 10)));
});

test('internal: withTimeout rejects after ms', async () => {
	await assert.rejects(withTimeout(new Promise(() => {}), 30, 'op'));
});

// --- defect rules ---

test('rule: overlapping interactive buttons flagged, container/intent pairs NOT', () => {
	const harvest = {
		viewport: { width: 1280, height: 800 },
		document: { scrollWidth: 1280, scrollHeight: 800 },
		elements: [
			{ tag: 'button', id: 'a', classes: [], rect: rect(10, 10, 100, 40), style: visible, textLen: 5, inViewport: 'in-viewport' },
			{ tag: 'button', id: 'b', classes: [], rect: rect(60, 10, 100, 40), style: visible, textLen: 5, inViewport: 'in-viewport' },
			// intentional: dropdown menu over content
			{ tag: 'div', role: 'menu', id: 'menu', classes: ['dropdown'], rect: rect(0, 0, 300, 300), style: visible, textLen: 0, inViewport: 'in-viewport' },
			{ tag: 'button', id: 'inside', classes: [], rect: rect(50, 50, 80, 30), style: visible, textLen: 3, inViewport: 'in-viewport' },
			// label wrapping an input
			{ tag: 'label', id: 'lbl', classes: [], rect: rect(0, 500, 200, 40), style: visible, textLen: 10, inViewport: 'in-viewport' },
			{ tag: 'input', id: 'inp', classes: [], rect: rect(20, 510, 160, 20), style: visible, textLen: 0, inViewport: 'in-viewport' },
		],
	};
	const findings = ruleOverlappingInteractive(harvest);
	assert.equal(findings.length, 1, `only the a/b pair (got ${findings.length}: ${findings.map(f => f.key).join()})`);
	assert.equal(findings[0].rule, 'overlapping-interactive');
	assert.ok(findings[0].key.includes('#a') && findings[0].key.includes('#b'));
});

test('rule: label INSIDE input edge — label covering input is filtered by ancestor containment', () => {
	const harvest = {
		viewport: { width: 1280, height: 800 },
		elements: [
			{ tag: 'div', id: 'wrap', classes: [], rect: rect(0, 0, 300, 60), style: visible, textLen: 0, inViewport: 'in-viewport' },
			{ tag: 'input', id: 'i', classes: [], rect: rect(10, 10, 280, 40), style: visible, textLen: 0, inViewport: 'in-viewport' },
		],
	};
	const findings = ruleOverlappingInteractive(harvest);
	// wrap contains i — but wrap is not interactive so the pair rule never fires.
	assert.equal(findings.length, 0);
});

test('rule: clipped text flagged, ellipsis intent NOT', () => {
	const harvest = {
		viewport: { width: 1280, height: 800 },
		elements: [
			{ tag: 'div', id: 'clipped', classes: [], rect: rect(0, 0, 100, 20), style: { ...visible, overflow: 'hidden' }, textLen: 500, clipped: true, inViewport: 'in-viewport' },
			{ tag: 'div', id: 'ellipsis', classes: [], rect: rect(0, 40, 100, 20), style: { ...visible, overflow: 'hidden', 'text-overflow': 'ellipsis' }, textLen: 500, clipped: true, truncIntent: true, inViewport: 'in-viewport' },
		],
	};
	const findings = ruleTextOverflowClipped(harvest);
	assert.equal(findings.length, 1);
	assert.ok(findings[0].key.includes('#clipped'));
});

test('rule: fixed outside-viewport flagged; absolute below-fold scroll-reachable NOT; absolute unreachable flagged', () => {
	const harvest = {
		viewport: { width: 1280, height: 800 },
		document: { scrollWidth: 1280, scrollHeight: 3000 },
		elements: [
			{ tag: 'div', id: 'off', classes: [], rect: rect(1400, 0, 100, 50), style: { ...visible, position: 'fixed' }, textLen: 3, inViewport: 'outside-viewport' },
			{ tag: 'div', id: 'below-fold', classes: [], rect: { left: 0, top: 1500, right: 100, bottom: 1550, width: 100, height: 50 }, style: { ...visible, position: 'absolute' }, textLen: 3, inViewport: 'outside-viewport' },
			{ tag: 'div', id: 'unreachable', classes: [], rect: { left: 0, top: 5000, right: 100, bottom: 5050, width: 100, height: 50 }, style: { ...visible, position: 'absolute' }, textLen: 3, inViewport: 'outside-viewport' },
			{ tag: 'div', id: 'on', classes: [], rect: rect(0, 0, 100, 50), style: { ...visible, position: 'fixed' }, textLen: 3, inViewport: 'in-viewport' },
		],
	};
	const findings = ruleOutsideViewport(harvest);
	const keys = findings.map(f => f.key);
	assert.ok(keys.some(k => k.includes('#off')), 'fixed outside flagged');
	assert.ok(!keys.some(k => k.includes('#below-fold')), 'absolute below-fold on scrollable page is reachable — NOT flagged');
	assert.ok(keys.some(k => k.includes('#unreachable')), 'absolute beyond scrollable area flagged');
	assert.ok(!keys.some(k => k.includes('#on')));
});

test('rule: horizontal overflow detected with slack', () => {
	const findings = ruleHorizontalOverflow({ viewport: { width: 375 }, document: { scrollWidth: 800 } });
	assert.equal(findings.length, 1);
	assert.equal(findings[0].rule, 'horizontal-overflow');
	const slack = ruleHorizontalOverflow({ viewport: { width: 375 }, document: { scrollWidth: 380 } });
	assert.equal(slack.length, 0, '8px slack');
});

test('rule: covered interactive flagged; uncovered not', () => {
	const harvest = {
		viewport: { width: 1280, height: 800 },
		elements: [
			{ tag: 'button', id: 'cov', classes: [], rect: rect(10, 10, 100, 40), style: visible, textLen: 3, covered: true, inViewport: 'in-viewport' },
			{ tag: 'button', id: 'free', classes: [], rect: rect(10, 100, 100, 40), style: visible, textLen: 3, covered: false, inViewport: 'in-viewport' },
		],
	};
	const findings = ruleCoveredInteractive(harvest);
	assert.equal(findings.length, 1);
	assert.ok(findings[0].key.includes('#cov'));
});

test('rule: zero-size interactive flagged', () => {
	const harvest = {
		viewport: { width: 1280, height: 800 },
		elements: [
			{ tag: 'button', id: 'tiny', classes: [], rect: rect(10, 10, 0.5, 40), style: visible, textLen: 3, zeroSize: true, inViewport: 'in-viewport' },
		],
	};
	const findings = ruleZeroSizeInteractive(harvest);
	assert.equal(findings.length, 1);
});

test('rule: min-width exceeds viewport → broken-responsive', () => {
	const harvest = {
		viewport: { width: 375, height: 667 },
		elements: [
			{ tag: 'div', id: 'wide', classes: [], rect: rect(0, 0, 700, 50), style: { ...visible, 'min-width': '700px' }, textLen: 3, inViewport: 'in-viewport' },
			{ tag: 'div', id: 'fit', classes: [], rect: rect(0, 60, 350, 50), style: { ...visible, 'min-width': '300px' }, textLen: 3, inViewport: 'in-viewport' },
		],
	};
	const findings = ruleResponsiveBreakage(harvest, { name: 'mobile', width: 375, height: 667 });
	assert.equal(findings.length, 1);
	assert.equal(findings[0].severity, 'high');
	assert.equal(findings[0].viewport, 'mobile');
});

test('applyLayoutRules: runs all rules, never throws on malformed input', () => {
	const findings = applyLayoutRules({ elements: 'not-an-array' }, null);
	assert.deepEqual(findings, []);
	const ok = applyLayoutRules({ viewport: { width: 100 }, document: { scrollWidth: 400 }, elements: [] }, null);
	assert.equal(ok.length, 1, 'h-overflow still fires');
});

// --- visual ---

function solidPng(width, height, [r, g, b]) {
	const png = new PNG({ width, height });
	for (let i = 0; i < width * height; i++) {
		png.data[i * 4] = r; png.data[i * 4 + 1] = g; png.data[i * 4 + 2] = b; png.data[i * 4 + 3] = 255;
	}
	return PNG.sync.write(png);
}

test('visual: identical screenshots → 0 diff; changed → diff > 0 with ratio; size mismatch honest', () => {
	const a = solidPng(50, 50, [0, 0, 0]);
	const same = compareScreenshots(a, a);
	assert.equal(same.ok, true);
	assert.equal(same.diffPixels, 0);
	assert.equal(same.diffRatio, 0);

	const b = solidPng(50, 50, [255, 255, 255]);
	const changed = compareScreenshots(a, b);
	assert.equal(changed.ok, true);
	assert.equal(changed.diffPixels, 50 * 50);
	assert.ok(changed.diffRatio > 0.9);
	assert.ok(Buffer.isBuffer(changed.diffPng));

	const c = solidPng(60, 60, [0, 0, 0]);
	const mismatch = compareScreenshots(a, c);
	assert.equal(mismatch.ok, true);
	assert.equal(mismatch.sizeMismatch, true);
	assert.equal(mismatch.diffPixels, 0);
});

test('visual: evidence descriptor honest', () => {
	assert.equal(visualEvidence(null), null);
	const ev = visualEvidence(compareScreenshots(solidPng(10, 10, [0, 0, 0]), solidPng(10, 10, [255, 255, 255])));
	assert.equal(ev.kind, 'pixel-diff');
	assert.equal(ev.notable, true);
	assert.equal(visualEvidence(compareScreenshots(solidPng(10, 10, [0, 0, 0]), solidPng(10, 10, [0, 0, 0]))).notable, false);
});

// --- engine ---

test('engine: malformed page → honest failed, commit attempted', async () => {
	const commits = [];
	const report = await runLayoutAnalysis({
		session: { runId: 'r1', targetUrl: 'https://x.example' },
		runStore: { commit: async (s, type, payload) => { commits.push({ type, payload }); return s; } },
		page: {},
	});
	assert.equal(report.status, 'failed');
	assert.ok(report.error);
	assert.equal(commits.length, 1);
	assert.equal(commits[0].type, 'layout-analysis');
});

test('engine: abort signal → skipped before any work', async () => {
	const controller = new AbortController();
	controller.abort();
	const report = await runLayoutAnalysis({ session: { runId: 'r1' }, page: { evaluate: () => {} }, signal: controller.signal });
	assert.equal(report.status, 'skipped');
});

// --- bridge ---

test('bridge: disabled → null; flags literal true only', () => {
	assert.equal(attachLayoutMonitor({ enabled: false }), null);
	assert.equal(layoutEnabled({}, 'qa'), false);
	assert.equal(layoutEnabled({ QASE_QA_LAYOUT_ANALYSIS: 'true' }, 'qa'), true);
	assert.equal(layoutEnabled({ QASE_SQA_LAYOUT_ANALYSIS: 'true' }, 'sqa'), true);
	assert.equal(layoutEnabled({ QASE_FOUNDER_LAYOUT_ANALYSIS: 'true' }, 'founder'), true);
	assert.equal(layoutEnabled({ QASE_QA_LAYOUT_ANALYSIS: '1' }, 'qa'), false);
});

test('bridge: capture failure is guarded, never throws', async () => {
	const monitor = attachLayoutMonitor({ enabled: true, session: { runId: 'r1' }, runStore: { commit: async s => s } });
	const report = await monitor.captureLayout({ page: {} });
	assert.equal(report?.status, 'failed', 'honest failed report surfaced through the bridge, not swallowed');
	const stats = monitor.stats();
	assert.equal(stats.version, monitor.version);
	assert.equal(stats.cycles, 1);
	await monitor.dispose();
	assert.equal(monitor.stats().cycles, 0);
});

// --- #22116: complete finding records (spec §4: category, severity, priority, capturedAt) ---

test('records: every rule maps to a spec §3 defect category', () => {
	const SPEC_CATEGORIES = [
		'Element Overlap', 'Text Overflow', 'Content Clipping', 'Viewport Overflow', 'Container Overflow',
		'Incorrect Positioning', 'Incorrect Dimensions', 'Visibility Issue', 'Responsive Layout Issue',
		'Alignment Issue', 'Spacing Issue', 'CSS Inconsistency', 'Stacking Issue', 'Scroll Behavior Issue',
		// Phase 06 additions (spec §3 14-category taxonomy):
		'Sticky/Fixed Issue',
	];
	const mapped = Object.values(SPEC_CATEGORY_FOR_RULE);
	for (const category of mapped) {
		assert.ok(SPEC_CATEGORIES.includes(category), `unknown spec category "${category}"`);
	}
	// The 12 rules implemented at this point map to 10 distinct categories;
	// alignment/spacing/stacking-interactive land with #22117.
	assert.ok(new Set(mapped).size >= 10, 'expected the implemented rules to cover at least 10 distinct spec categories');
});

test('records: candidate carries priority, specCategory and capturedAt', () => {
	const candidate = candidateFactory({
		detector: 'layout:text-overflow-clipped',
		category: 'layout',
		severity: 'low',
		priority: 'low',
		specCategory: 'Text Overflow',
		capturedAt: '2026-11-30T20:00:00.000Z',
		title: 'Text is clipped',
		actual: 'clips',
	});
	assert.equal(candidate.priority, 'low');
	assert.equal(candidate.specCategory, 'Text Overflow');
	assert.equal(candidate.capturedAt, '2026-11-30T20:00:00.000Z');
	assert.ok(candidate.ts > 0);
});

// --- #22117: alignment / spacing / element-level overflow rules ---

test('rule: sibling misalignment flagged for a group of 3+ with one outlier', () => {
	const parent = { tag: 'div', id: 'form', classes: [] };
	const harvest = {
		viewport: { width: 1280, height: 800 },
		elements: [
			{ tag: 'input', id: 'a', classes: [], parentRef: parent, rect: rect(0, 100, 200, 30), style: { ...visible }, textLen: 0, inViewport: 'in-viewport' },
			{ tag: 'input', id: 'b', classes: [], parentRef: parent, rect: rect(0, 100, 200, 30), style: { ...visible }, textLen: 0, inViewport: 'in-viewport' },
			{ tag: 'input', id: 'off', classes: [], parentRef: parent, rect: rect(0, 115, 200, 30), style: { ...visible }, textLen: 0, inViewport: 'in-viewport' },
		],
	};
	const findings = ruleSiblingMisalignment(harvest);
	assert.equal(findings.length, 1, JSON.stringify(findings));
	assert.ok(findings[0].key.includes('#off'));
	assert.equal(findings[0].rule, 'sibling-misalignment');
	assert.equal(findings[0].class, 'Potential Layout Defect');
});

test('rule: misalignment tolerance respected — 2px variance NOT flagged', () => {
	const parent = { tag: 'div', id: 'form', classes: [] };
	const harvest = {
		viewport: { width: 1280, height: 800 },
		elements: [
			{ tag: 'input', id: 'a', classes: [], parentRef: parent, rect: rect(0, 100, 200, 30), style: { ...visible }, textLen: 0, inViewport: 'in-viewport' },
			{ tag: 'input', id: 'b', classes: [], parentRef: parent, rect: rect(0, 101, 200, 30), style: { ...visible }, textLen: 0, inViewport: 'in-viewport' },
			{ tag: 'input', id: 'c', classes: [], parentRef: parent, rect: rect(0, 102, 200, 30), style: { ...visible }, textLen: 0, inViewport: 'in-viewport' },
		],
	};
	assert.equal(ruleSiblingMisalignment(harvest).length, 0);
});

test('rule: zero vertical gap between stacked controls flagged', () => {
	const parent = { tag: 'div', id: 'stack', classes: [] };
	const harvest = {
		viewport: { width: 1280, height: 800 },
		elements: [
			{ tag: 'button', id: 's1', classes: [], parentRef: parent, rect: rect(0, 100, 200, 40), style: { ...visible }, textLen: 3, inViewport: 'in-viewport' },
			{ tag: 'button', id: 's2', classes: [], parentRef: parent, rect: rect(0, 140, 200, 40), style: { ...visible }, textLen: 3, inViewport: 'in-viewport' },
		],
	};
	const findings = ruleUnusualSpacing(harvest);
	assert.equal(findings.length, 1, JSON.stringify(findings));
	assert.equal(findings[0].class, 'Potential Layout Defect');
	assert.ok(findings[0].key.includes('s1') && findings[0].key.includes('s2'));
});

test('rule: tight-but-nonzero gap is informational only', () => {
	const parent = { tag: 'div', id: 'stack', classes: [] };
	const harvest = {
		viewport: { width: 1280, height: 800 },
		elements: [
			{ tag: 'button', id: 's1', classes: [], parentRef: parent, rect: rect(0, 100, 200, 40), style: { ...visible }, textLen: 3, inViewport: 'in-viewport' },
			{ tag: 'button', id: 's2', classes: [], parentRef: parent, rect: rect(0, 144, 200, 40), style: { ...visible }, textLen: 3, inViewport: 'in-viewport' },
		],
	};
	const findings = ruleUnusualSpacing(harvest);
	assert.equal(findings.length, 1);
	assert.equal(findings[0].class, 'Informational');
});

test('rule: element-level content overflow detected (scrollWidth > clientWidth)', () => {
	const harvest = {
		viewport: { width: 1280, height: 800 },
		elements: [
			{ tag: 'div', id: 'box', classes: [], rect: rect(0, 0, 200, 40), style: { ...visible, overflow: 'visible' }, textLen: 50, scrollWidth: 420, clientWidth: 200, clipped: false, inViewport: 'in-viewport' },
			{ tag: 'div', id: 'scroller', classes: ['scrollable'], rect: rect(0, 100, 200, 40), style: { ...visible }, textLen: 50, scrollWidth: 420, clientWidth: 200, clipped: false, inViewport: 'in-viewport' },
		],
	};
	const findings = ruleElementContentOverflow(harvest);
	assert.equal(findings.length, 1, JSON.stringify(findings));
	assert.ok(findings[0].key.includes('#box'));
	assert.equal(findings[0].rule, 'element-content-overflow');
});

test('records: new rules map to Alignment/Spacing/Container/Stacking spec categories', () => {
	assert.equal(SPEC_CATEGORY_FOR_RULE['sibling-misalignment'], 'Alignment Issue');
	assert.equal(SPEC_CATEGORY_FOR_RULE['unusual-spacing'], 'Spacing Issue');
	assert.equal(SPEC_CATEGORY_FOR_RULE['element-content-overflow'], 'Container Overflow');
	assert.equal(SPEC_CATEGORY_FOR_RULE['covered-interactive'], 'Stacking Issue');
});
