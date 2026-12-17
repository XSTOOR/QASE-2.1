/**
 * Phase 07 · ticket #23883 tests — WCAG 2.2 color contrast engine.
 * HONESTY: pure-math fixtures with WCAG-published pairs; labeled fakes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	relativeLuminance,
	contrastRatio,
	isLargeText,
	analyzeContrast,
	resolveEffectiveBackground,
	CONTRAST_THRESHOLDS
} from './a11yContrast.js';

// ---------- WCAG reference math ----------

test('S1: black on white = 21:1 (WCAG reference pair)', () => {
	const ratio = contrastRatio('#000000', '#ffffff');
	assert.ok(Math.abs(ratio - 21) < 0.01, `expected ~21, got ${ratio}`);
});

test('S1: #767676 on white = 4.54:1 (AA normal-text boundary)', () => {
	const ratio = contrastRatio('#767676', '#ffffff');
	assert.ok(Math.abs(ratio - 4.54) < 0.01, `expected ~4.54, got ${ratio}`);
});

test('S1: #999999 on white = 2.85:1 (fails normal, fails nothing at large 3:1 by 0.15)', () => {
	const ratio = contrastRatio('#999999', '#ffffff');
	assert.ok(Math.abs(ratio - 2.85) < 0.02, `expected ~2.85, got ${ratio}`);
	assert.ok(ratio < CONTRAST_THRESHOLDS.normalText);
});

test('S1: parseColor handles rgb/rgba/hex/hex3 forms or is honest null', () => {
	assert.ok(relativeLuminance('rgb(0,0,0)') === 0);
	assert.equal(contrastRatio('rgb(255,255,255)', 'rgb(0,0,0)'), 21);
	assert.equal(contrastRatio('#fff', '#000'), 21);
	assert.equal(contrastRatio('nonsense', '#000'), null);
	assert.equal(contrastRatio('', '#000'), null);
});

// ---------- large text determination ----------

test('S1: large text = ≥24px regular or ≥18.66px bold', () => {
	assert.equal(isLargeText({ computed: { fontSize: '24px', fontWeight: '400' } }), true);
	assert.equal(isLargeText({ computed: { fontSize: '24px', fontWeight: 'bold' } }), true);
	assert.equal(isLargeText({ computed: { fontSize: '18.67px', fontWeight: '700' } }), true);
	assert.equal(isLargeText({ computed: { fontSize: '18.67px', fontWeight: '400' } }), false);
	assert.equal(isLargeText({ computed: { fontSize: '16px', fontWeight: 'bold' } }), false);
});

// ---------- record-level analysis ----------

function rec(id, overrides = {}) {
	return {
		elementId: id,
		parentElementId: null,
		childElementIds: [],
		tagName: 'p',
		text: 'Sample text',
		directText: 'Sample text',
		attributes: {},
		visibilityState: 'visible',
		state: {},
		computed: { display: 'block', visibility: 'visible', color: '#000000', backgroundColor: '#ffffff', fontSize: '16px', fontWeight: '400' },
		interactionState: { visible: true, hidden: false, disabled: false },
		...overrides,
		accessibleNameParts: {}
	};
}

function analyze(records, recordsByIdOverrides = {}) {
	const byId = new Map(records.map(r => [r.elementId, r]));
	for (const [k, v] of Object.entries(recordsByIdOverrides)) byId.set(k, v);
	const mapped = { domRecords: records, pageUrl: 'p' };
	return analyzeContrast(mapped, { pageUrl: 'p' });
}

test('S1: verdicts at both thresholds, large-text flag changes verdict (#23883)', () => {
	// #999 on white = 2.85:1 → fails normal (4.5), fails large (3.0)
	const normalSmall = analyze([rec('a', { computed: { color: '#999999', backgroundColor: '#ffffff', fontSize: '16px', fontWeight: '400' } })]);
	assert.equal(normalSmall.summary.fail, 1);
	// same pair at 24px regular → large threshold 3:1 — 2.85 still fails
	const normalLarge = analyze([rec('a', { computed: { color: '#999999', backgroundColor: '#ffffff', fontSize: '24px', fontWeight: '400' } })]);
	assert.equal(normalLarge.summary.fail, 1);
	// #767676 on white = 4.54 → passes normal AA
	const pass = analyze([rec('a', { computed: { color: '#767676', backgroundColor: '#ffffff', fontSize: '16px', fontWeight: '400' } })]);
	assert.equal(pass.summary.fail, 0);
	assert.equal(pass.summary.pass, 1);
	// 3:1 large text passes with a pair like #999A9C on white (~2.99? no) — use a known pass:
	// contrastRatio('#a9a9a9','#ffffff') ≈ 2.3 fails; use bold 18.67px with #767676 (4.54 passes large too)
	const largeBold = analyze([rec('a', { computed: { color: '#767676', backgroundColor: '#ffffff', fontSize: '18.67px', fontWeight: '700' } })]);
	assert.equal(largeBold.summary.fail, 0);
	// a pair that passes large but fails normal: ~3.5:1 → #949494 on white ≈ 3.54
	const onlyLarge = analyze([rec('a', { computed: { color: '#949494', backgroundColor: '#ffffff', fontSize: '24px', fontWeight: '400' } })]);
	assert.equal(onlyLarge.summary.fail, 0, '3.54:1 passes the 3:1 large-text threshold');
	const onlyNormal = analyze([rec('a', { computed: { color: '#949494', backgroundColor: '#ffffff', fontSize: '16px', fontWeight: '400' } })]);
	assert.equal(onlyNormal.summary.fail, 1, 'same 3.54:1 fails the 4.5:1 normal threshold');
});

// ---------- S2: transparent resolution + uncertainty ----------

test('S2: transparent background resolves to opaque ancestor (#23883)', () => {
	const parent = rec('parent', { computed: { color: '#000', backgroundColor: '#ffffff', fontSize: '16px' } });
	const child = rec('child', {
		parentElementId: 'parent',
		computed: { color: '#000000', backgroundColor: 'transparent', fontSize: '16px' }
	});
	const result = analyze([parent, child]);
	const childFinding = result.findings.find(f => f.elementMapping?.element?.elementId === 'child');
	assert.equal(childFinding, undefined, 'child text passes via ancestor background (no finding)');
	assert.equal(result.summary.fail, 0);
});

test('S2: gradient background → Needs-Manual-Review, never a guessed ratio (#23883)', () => {
	const record = rec('grad', {
		computed: { color: '#000000', backgroundColor: 'transparent', backgroundImage: 'linear-gradient(to right, #fff, #ccc)', fontSize: '16px' }
	});
	const result = analyze([record]);
	const finding = result.findings.find(f => f.rule === 'contrast.background_uncertain');
	assert.ok(finding, 'uncertainty finding present');
	assert.equal(finding.classification, 'inconclusive');
	assert.equal(finding.data.status, 'Needs-Manual-Review');
	assert.equal(finding.data.ratio, undefined, 'no fabricated ratio');
	assert.ok(finding.data.unresolvedReason.includes('gradient'));
});

test('S2: semi-transparent rgba background → manual review (#23883)', () => {
	const record = rec('rgba', {
		computed: { color: '#000000', backgroundColor: 'rgba(255,255,255,0.5)', fontSize: '16px' }
	});
	const result = analyze([record]);
	assert.ok(result.findings.some(f => f.rule === 'contrast.background_uncertain'), 'semi-transparent → manual review');
	assert.equal(result.summary.manualReview, 1);
});

test('S2: unparseable foreground is an issue, not a fabricated verdict', () => {
	const record = rec('bad', { computed: { color: 'currentColor', backgroundColor: '#fff', fontSize: '16px' } });
	const result = analyze([record]);
	assert.equal(result.summary.fail, 0);
	assert.equal(result.status, 'partially-completed');
	assert.ok(result.issues.length >= 1);
});

// ---------- S3: advisory handling ----------

test('S3: placeholder text is advisory, not failure (#23883)', () => {
	const record = rec('ph', {
		tagName: 'input',
		text: '',
		directText: '',
		computed: { color: '#000000', backgroundColor: '#ffffff', fontSize: '16px' }
	});
	const result = analyze([record]);
	const finding = result.findings.find(f => f.rule === 'contrast.placeholder_unmeasured');
	assert.ok(finding, 'placeholder advisory present');
	assert.equal(finding.classification, 'informational');
	assert.equal(result.summary.fail, 0, 'placeholder never counted as failure');
});

test('S3: disabled control text is advisory (#23883)', () => {
	const record = rec('dis', {
		tagName: 'button',
		interactionState: { visible: true, hidden: false, disabled: true },
		computed: { color: '#aaaaaa', backgroundColor: '#ffffff', fontSize: '16px' }
	});
	const result = analyze([record]);
	const finding = result.findings.find(f => f.rule === 'contrast.disabled_text_advisory');
	assert.ok(finding, 'disabled advisory present');
	assert.equal(finding.classification, 'best_practice');
	assert.equal(result.summary.fail, 0);
});

// ---------- findings carry WCAG mapping + measured values ----------

test('findings carry fg/bg values, ratio, thresholds, WCAG mapping (#23883)', () => {
	const record = rec('f1', { computed: { color: '#999999', backgroundColor: '#ffffff', fontSize: '16px' } });
	const result = analyze([record]);
	const finding = result.findings.find(f => f.rule === 'contrast.text_insufficient');
	assert.ok(finding);
	assert.equal(finding.wcag.includes('1.4.3'), true);
	assert.equal(finding.data.threshold, 4.5);
	assert.ok(Math.abs(finding.data.ratio - 2.85) < 0.02);
	assert.equal(finding.data.foreground, '#999999');
	assert.equal(finding.data.background, '#ffffff');
});

// ---------- background-image solid-color fallback honesty ----------

test('resolveEffectiveBackground walks at most the recorded chain (#23883)', () => {
	const records = [
		rec('root', { computed: { color: '#000', backgroundColor: '#ffffff', fontSize: '16px' } }),
		rec('mid', { elementId: 'mid', parentElementId: 'root', computed: { color: '#000', backgroundColor: 'transparent', fontSize: '16px' } }),
		rec('leaf', { elementId: 'leaf', parentElementId: 'mid', computed: { color: '#000000', backgroundColor: 'transparent', fontSize: '16px' } })
	];
	const byId = new Map(records.map(r => [r.elementId, r]));
	const result = resolveEffectiveBackground(records[2], byId);
	assert.equal(result.background, '#ffffff');
	assert.equal(result.resolvedFrom, 'root');
});
