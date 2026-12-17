/**
 * #24592 — Phase 4 · Cross-browser visual comparison: unit tests for the
 * pure comparison logic (thresholds, tolerance, status vocabulary, guards).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PNG } from 'pngjs';

import {
	COMPARISON_VIEWPORTS, COMPARISON_VIEWPORT_LIST, COMPARISON_STATUS,
	DIFF_THRESHOLDS, GEOMETRY_RULES,
	classifyDiff, isGeometryDefect, comparePair, compareGeometry
} from './visualComparisonEngine.js';

test('COMPARISON_VIEWPORTS carries 4 profiles including laptop 1366×768', () => {
	assert.deepEqual(Object.keys(COMPARISON_VIEWPORTS).sort(), ['desktop', 'laptop', 'mobile', 'tablet']);
	assert.deepEqual(COMPARISON_VIEWPORTS.laptop.viewport, { width: 1366, height: 768 });
	assert.equal(COMPARISON_VIEWPORTS.laptop.deviceScaleFactor, 1);
	assert.equal(COMPARISON_VIEWPORT_LIST.length, 4);
});

test('classifyDiff matches the spec thresholds exactly', () => {
	assert.equal(classifyDiff(0).band, 'informational');
	assert.equal(classifyDiff(0.004).band, 'informational');
	assert.equal(classifyDiff(0.004).severity, null);
	assert.equal(classifyDiff(0.005).band, 'low');
	assert.equal(classifyDiff(0.005).severity, 'low');
	assert.equal(classifyDiff(0.02).band, 'low');
	assert.equal(classifyDiff(0.0201).band, 'high');
	assert.equal(classifyDiff(0.9).severity, 'high');
	assert.equal(classifyDiff(-1).band, 'invalid');
	assert.equal(classifyDiff('junk').band, 'invalid');
	assert.equal(DIFF_THRESHOLDS.informational, 0.005);
	assert.equal(DIFF_THRESHOLDS.low, 0.02);
});

test('isGeometryDefect: 8px defect threshold with ±15px tolerance band', () => {
	assert.equal(isGeometryDefect(0), false);
	assert.equal(isGeometryDefect(5), false, '5px: below defect threshold');
	assert.equal(isGeometryDefect(8), false, 'exactly 8px: not > threshold');
	assert.equal(isGeometryDefect(9), false, '9px: inside the ±15px tolerance — harmless variance');
	assert.equal(isGeometryDefect(15), false, '15px: at tolerance edge — harmless variance');
	assert.equal(isGeometryDefect(16), true, '16px: beyond tolerance AND beyond 8px — defect');
	assert.equal(isGeometryDefect(20), true, '20px: defect');
	assert.equal(isGeometryDefect(-20), true, 'negative sign preserved as magnitude');
	assert.equal(isGeometryDefect(20, { tolerance: 25 }), false, 'custom tolerance respected');
	assert.equal(GEOMETRY_RULES.defectDelta, 8);
	assert.equal(GEOMETRY_RULES.tolerance, 15);
});

test('comparePair: identical images pass; DPR mismatch BLOCKS', () => {
	const png = PNG.sync.write(new PNG({ width: 40, height: 30 }));
	const identical = comparePair({ a: { bytes: png, dpr: 1 }, b: { bytes: PNG.sync.write(new PNG({ width: 40, height: 30 })), dpr: 1 } });
	assert.equal(identical.status, COMPARISON_STATUS.PASSED);
	assert.equal(identical.diffRatio, 0);

	const dpr = comparePair({ a: { bytes: png, dpr: 1 }, b: { bytes: png, dpr: 2 } });
	assert.equal(dpr.status, COMPARISON_STATUS.BLOCKED);
	assert.match(dpr.reason, /deviceScaleFactor mismatch/);
});

test('comparePair: size mismatch BLOCKS with an honest reason, no false diff', () => {
	const a = PNG.sync.write(new PNG({ width: 40, height: 30 }));
	const b = PNG.sync.write(new PNG({ width: 41, height: 30 }));
	const record = comparePair({ a: { bytes: a, dpr: 1 }, b: { bytes: b, dpr: 1 } });
	assert.equal(record.status, COMPARISON_STATUS.BLOCKED);
	assert.match(record.reason, /size mismatch/);
	assert.equal(record.diffRatio, undefined, 'no false diff computed');
});

test('comparePair: real pixel difference produces a quantified FAILED record', () => {
	const a = new PNG({ width: 40, height: 30 });
	const b = new PNG({ width: 40, height: 30 });
	// Paint a solid block on B only — a large real difference.
	for (let y = 0; y < 30; y++) for (let x = 0; x < 20; x++) {
		const i = (y * 40 + x) << 2;
		b.data[i] = 255; b.data[i + 1] = 0; b.data[i + 2] = 0; b.data[i + 3] = 255;
	}
	const record = comparePair({ a: { bytes: PNG.sync.write(a), dpr: 1 }, b: { bytes: PNG.sync.write(b), dpr: 1 } });
	assert.equal(record.status, COMPARISON_STATUS.FAILED);
	assert.ok(record.diffRatio > 0.4, `half the pixels differ: got ${record.diffRatio}`);
	assert.equal(record.band, 'high');
	assert.ok(record.diffPixels > 0);
});

test('comparePair: missing bytes BLOCK; status vocabulary is closed', () => {
	const missing = comparePair({ a: { bytes: Buffer.alloc(0), dpr: 1 }, b: { bytes: Buffer.from('x'), dpr: 1 } });
	assert.equal(missing.status, COMPARISON_STATUS.BLOCKED);
	const allowed = Object.values(COMPARISON_STATUS);
	assert.deepEqual(allowed, ['PASSED', 'FAILED', 'BLOCKED', 'NOT EXECUTED', 'PARTIAL'], 'closed vocabulary, no other status exists');
});

test('compareGeometry: deltas computed per side; defect classification applied', () => {
	const a = { '.hero': { x: 0, y: 0, width: 900, height: 160 }, '.card': { x: 16, y: 200, width: 280, height: 120 } };
	const b = { '.hero': { x: 0, y: 0, width: 900, height: 200 }, '.card': { x: 16, y: 230, width: 280, height: 120 } };
	const result = compareGeometry({ a, b });
	assert.equal(result.matched, 2);
	// hero height +40 (defect), card y +30 (defect).
	assert.equal(result.defectDeltas.length, 2);
	assert.ok(result.defectDeltas.every(delta => delta.defect === true));
	const deltaSides = result.defectDeltas.map(delta => `${delta.selector}:${delta.side}`).sort();
	assert.deepEqual(deltaSides, ['.card:y', '.hero:height']);
});

test('compareGeometry: small deltas are recorded but not defects', () => {
	const a = { '.hero': { x: 0, y: 0, width: 900, height: 160 } };
	const b = { '.hero': { x: 0, y: 0, width: 905, height: 160 } };
	const result = compareGeometry({ a, b });
	assert.equal(result.deltas.length, 1);
	assert.equal(result.defectDeltas.length, 0, '5px delta: harmless');
});

test('compareGeometry: element present in one engine only is structural, not geometric', () => {
	const a = { '.hero': { x: 0, y: 0, width: 900, height: 160 } };
	const b = { '.hero': { x: 0, y: 0, width: 900, height: 160 }, '.extra': { x: 0, y: 200, width: 100, height: 50 } };
	const result = compareGeometry({ a, b });
	assert.equal(result.matched, 1);
	assert.equal(result.deltas.length, 0, 'unmatched element skipped, no fabricated delta');
});
