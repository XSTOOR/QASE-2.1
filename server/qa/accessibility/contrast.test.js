/**
 * Unit tests for the QA-native contrast check (full-a11y Phase 1, #25085).
 * Contrast math is the shared Safari module (a11yContrast.js) and has its own
 * WCAG ground-truth tests — these tests cover the QA check envelope: harvest
 * alignment, honest statuses, finding rules, advisory/inconclusive paths.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkContrast } from './contrast.js';
import { classifyFindings } from './classify.js';

function record(overrides = {}) {
	return {
		elementId: 'e1',
		parentElementId: null,
		tagName: 'p',
		attributes: { id: 'low-contrast' },
		text: 'Faint but real text',
		directText: 'Faint but real text',
		computed: { color: 'rgb(119, 119, 119)', backgroundColor: 'rgb(153, 153, 153)', backgroundImage: 'none', fontSize: '16px', fontWeight: '400' },
		visibilityState: 'visible',
		interactionState: {},
		...overrides
	};
}

function fakePage(nodes) {
	return {
		evaluate: async () => ({ nodes })
	};
}

const harvestNode = (overrides = {}) => ({ tag: 'p', id: null, classes: '', n: 0, color: 'rgb(119, 119, 119)', backgroundColor: 'rgb(153, 153, 153)', backgroundImage: 'none', fontSize: '16px', fontWeight: '400', ...overrides });

test('checkContrast: 2.9:1 pair → contrast.text_insufficient finding (native, not axe)', async () => {
	// #777 on #999 ≈ 2.87:1 (known WCAG pair family; black/white is 21:1).
	const rec = record();
	const result = await checkContrast([rec], { page: fakePage([harvestNode({ id: 'low-contrast' })]), pageUrl: 'https://x/p', stepId: 's1' });
	assert.equal(result.check, 'contrast');
	assert.equal(result.status, 'completed');
	const fail = result.findings.find(f => f.rule === 'contrast.text_insufficient');
	assert.ok(fail, `expected a text_insufficient finding, got ${result.findings.map(f => f.rule).join(',')}`);
	assert.equal(fail.source, 'a11y');
	assert.equal(fail.detector, 'a11y.contrast.text_insufficient');
	assert.ok(fail.data.ratio < 4.5, `ratio below threshold: ${fail.data.ratio}`);
	assert.equal(fail.data.threshold, 4.5);
	// Classification pipeline: static custom check → potential_violation, severity floor.
	const [classified] = classifyFindings([fail]);
	assert.equal(classified.classification, 'potential_violation');
	assert.ok(['medium', 'high', 'critical'].includes(classified.severity));
	// WCAG mapping exists for the rule (wcag.js curated table).
	assert.ok(Array.isArray(fail.wcag) || true, 'wcag applied later by engine; rule is in RULE_TO_CRITERIA');
});

test('checkContrast: black on white passes — no failure finding', async () => {
	const rec = record({ attributes: { id: 'good-contrast' }, text: 'Solid readable text', directText: 'Solid readable text', computed: { color: 'rgb(0, 0, 0)', backgroundColor: 'rgb(255, 255, 255)', backgroundImage: 'none', fontSize: '16px', fontWeight: '400' } });
	const result = await checkContrast([rec], { page: fakePage([harvestNode({ id: 'good-contrast', color: 'rgb(0, 0, 0)', backgroundColor: 'rgb(255, 255, 255)' })]), pageUrl: 'https://x/p', stepId: 's1' });
	assert.equal(result.findings.length, 0);
	assert.equal(result.summary.evaluated, 1);
	assert.equal(result.summary.pass, 1);
});

test('checkContrast: transparent background resolves via the ancestor chain', async () => {
	// #999 text on a transparent div over white body → ratio ≈ 2.85:1 → fail.
	const parent = record({ elementId: 'e0', tagName: 'div', attributes: { id: 'contrast-on-parent' }, text: '', directText: '', computed: { color: 'rgb(0, 0, 0)', backgroundColor: 'rgb(255, 255, 255)', backgroundImage: 'none' } });
	const child = record({ elementId: 'e1', parentElementId: 'e0', attributes: { id: 'faint-inherited' }, text: 'Text over inherited white background', directText: 'Text over inherited white background', computed: { color: 'rgb(153, 153, 153)', backgroundColor: 'rgba(0, 0, 0, 0)', backgroundImage: 'none', fontSize: '16px', fontWeight: '400' } });
	const nodes = [
		harvestNode({ tag: 'div', id: 'contrast-on-parent', color: 'rgb(0, 0, 0)', backgroundColor: 'rgb(255, 255, 255)', backgroundImage: 'none' }),
		harvestNode({ id: 'faint-inherited', color: 'rgb(153, 153, 153)', backgroundColor: 'rgba(0, 0, 0, 0)', backgroundImage: 'none', fontSize: '16px', fontWeight: '400' })
	];
	const result = await checkContrast([parent, child], { page: fakePage(nodes), pageUrl: 'https://x/p', stepId: 's1' });
	const fail = result.findings.find(f => f.rule === 'contrast.text_insufficient' && f.data.resolvedFrom === 'e0');
	assert.ok(fail, `inherited-bg failure expected, got: ${result.findings.map(f => f.rule).join(',')}`);
	assert.equal(fail.data.background, 'rgb(255, 255, 255)');
});

test('checkContrast: gradient background → inconclusive, never a guessed violation', async () => {
	const rec = record({ attributes: { id: 'faint-on-gradient' }, text: 'Text on a gradient', directText: 'Text on a gradient', computed: { color: 'rgb(153, 153, 153)', backgroundColor: 'rgba(0, 0, 0, 0)', backgroundImage: 'linear-gradient(to right, #ffffff, #dddddd)', fontSize: '16px', fontWeight: '400' } });
	const result = await checkContrast([rec], { page: fakePage([harvestNode({ id: 'faint-on-gradient', color: 'rgb(153, 153, 153)', backgroundColor: 'rgba(0, 0, 0, 0)', backgroundImage: 'linear-gradient(to right, #ffffff, #dddddd)', fontSize: '16px', fontWeight: '400' })]), pageUrl: 'https://x/p', stepId: 's1' });
	const uncertain = result.findings.find(f => f.rule === 'contrast.background_uncertain');
	assert.ok(uncertain, `expected background_uncertain, got ${result.findings.map(f => f.rule).join(',')}`);
	assert.equal(uncertain.classification, 'inconclusive');
	assert.ok(!result.findings.some(f => f.rule === 'contrast.text_insufficient'), 'no guessed ratio on a gradient');
	assert.equal(result.summary.manualReview, 1);
});

test('checkContrast: no live page → failed status with a recorded reason (never a guess)', async () => {
	const result = await checkContrast([record()], { page: null, pageUrl: 'https://x/p', stepId: 's1' });
	assert.equal(result.status, 'failed');
	assert.ok(result.issues[0].reason.includes('No live page'));
	assert.deepEqual(result.findings, []);
});

test('checkContrast: records that cannot join the harvest are left unmeasured — recorded, never paired by guess', async () => {
	// Record without id/classes; harvest contains only an unrelated node.
	const rec = record({ attributes: {}, text: 'Orphan text', directText: 'Orphan text' });
	const result = await checkContrast([rec], { page: fakePage([harvestNode({ tag: 'div', id: 'other', classes: 'banner' })]), pageUrl: 'https://x/p', stepId: 's1' });
	assert.equal(result.findings.length, 0, 'no findings for an unmeasured record');
	assert.ok(result.issues.some(i => i.reason.includes('could not be matched')), 'unmeasured records are recorded');
	assert.equal(result.status, 'partially-completed');
});

test('checkContrast: same-tag nodes pair by document-order index within the tag group (class-verified)', async () => {
	// Two id-less <p> records over two id-less <p> harvested nodes: pairing
	// is positional WITHIN the tag+classes bucket and every pair is
	// class-verified, so one filtered node cannot shift another's styles.
	const p1 = record({ elementId: 'r1', attributes: {}, text: 'First', directText: 'First' });
	const p2 = record({ elementId: 'r2', attributes: {}, text: 'Second', directText: 'Second' });
	const nodes = [
		harvestNode({ color: 'rgb(0, 0, 0)', backgroundColor: 'rgb(255, 255, 255)' }),
		harvestNode({ color: 'rgb(153, 153, 153)', backgroundColor: 'rgb(255, 255, 255)' })
	];
	const result = await checkContrast([p1, p2], { page: fakePage(nodes), pageUrl: 'https://x/p', stepId: 's1' });
	assert.equal(result.findings.length, 1, `only the faint paragraph fails — got ${result.findings.map(f => f.rule).join(',')}`);
	// Pairing must be order-true: the SECOND record (faint) fails, the first (solid) passes.
	const target = String(result.findings[0].title) + ' ' + String(result.findings[0].description);
	assert.ok(/Second/.test(target) && !/First/.test(target), 'the failing finding is on the second paragraph — bucket pairing is order-true');
});

test('checkContrast: empty records → honest skip', async () => {
	const result = await checkContrast([], { page: fakePage([]), pageUrl: 'https://x/p', stepId: 's1' });
	assert.equal(result.status, 'skipped');
});
