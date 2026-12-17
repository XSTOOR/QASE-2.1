/**
 * PHASE 09 #24366 — Edge Dynamic DOM scope resolution unit tests.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	EDGE_DYN_SCOPE_VALUE,
	EDGE_DYN_SUBCATEGORIES,
	EDGE_DYN_SUBCATEGORY_IDS,
	EDGE_DYN_CATEGORY,
	normalizeEdgeDynSelection,
	isEdgeEnvironment,
	resolveEdgeDynScope,
	validateEdgeDynEnvironment
} from './scope.js';
import { EDGE_DYN_SCOPE_VALUE as REEXPORTED_VALUE } from '../../public/edgeDynScope.js';

test('exactly 20 subcategories with unique ids and labels', () => {
	assert.equal(EDGE_DYN_SUBCATEGORIES.length, 20);
	assert.equal(new Set(EDGE_DYN_SUBCATEGORY_IDS).size, 20);
	assert.equal(new Set(EDGE_DYN_SUBCATEGORIES.map(s => s.label)).size, 20);
	// All subcategories carry an honest monitored flag from the known vocabulary.
	for (const sub of EDGE_DYN_SUBCATEGORIES) {
		assert.ok(['live', 'partial'].includes(sub.monitored), `${sub.id} monitored=${sub.monitored}`);
	}
});

test('parent scope value single definition (server re-export matches public module)', () => {
	assert.equal(EDGE_DYN_SCOPE_VALUE, 'edge-dynamic');
	assert.equal(EDGE_DYN_SCOPE_VALUE, REEXPORTED_VALUE);
	assert.equal(EDGE_DYN_CATEGORY.value, EDGE_DYN_SCOPE_VALUE);
	assert.equal(EDGE_DYN_CATEGORY.group, 'uiux');
	assert.equal(EDGE_DYN_CATEGORY.subcategories, EDGE_DYN_SUBCATEGORIES);
});

test('normalize: unknown ids dropped, duplicates collapse, order preserved', () => {
	const out = normalizeEdgeDynSelection(['lazy-loading', 'bogus', 'lazy-loading', 'modal-popups']);
	assert.deepEqual(out, ['lazy-loading', 'modal-popups']);
});

test('normalize: all 20 → undefined (full scan); non-array → undefined', () => {
	assert.equal(normalizeEdgeDynSelection(EDGE_DYN_SUBCATEGORY_IDS), undefined);
	assert.equal(normalizeEdgeDynSelection([...EDGE_DYN_SUBCATEGORY_IDS].reverse()), undefined);
	assert.equal(normalizeEdgeDynSelection([]), undefined);
	assert.equal(normalizeEdgeDynSelection(null), undefined);
	assert.equal(normalizeEdgeDynSelection('not-json'), undefined);
});

test('normalize: JSON string tolerated like networkRuntime', () => {
	assert.deepEqual(normalizeEdgeDynSelection('["css-transitions"]'), ['css-transitions']);
});

test('resolve: undefined → full scan of all 20', () => {
	const out = resolveEdgeDynScope(undefined);
	assert.equal(out.mode, 'full-scan');
	assert.deepEqual(out.subcategoryIds, EDGE_DYN_SUBCATEGORY_IDS);
	assert.equal(out.subcategories.length, 20);
});

test('resolve: subset → selected with notes', () => {
	const out = resolveEdgeDynScope(['skeleton-screens', 'lazy-loading']);
	assert.equal(out.mode, 'selected');
	assert.deepEqual(out.subcategoryIds, ['skeleton-screens', 'lazy-loading']);
	assert.match(out.notes[0], /Selected 2 of 20/);
	assert.equal(out.subcategories[0].label, 'Skeleton Screen Testing');
});

test('resolve: empty / no-known-ids → none (never invented); null → full scan (networkRuntime contract)', () => {
	assert.equal(resolveEdgeDynScope([]).mode, 'none');
	assert.equal(resolveEdgeDynScope(['bogus']).mode, 'none');
	assert.equal(resolveEdgeDynScope(null).mode, 'full-scan');
	assert.deepEqual(resolveEdgeDynScope(['bogus']).subcategoryIds, []);
});

test('isEdgeEnvironment: browserCode case-insensitive, honest on absence', () => {
	assert.equal(isEdgeEnvironment({ browserCode: 'edge' }), true);
	assert.equal(isEdgeEnvironment({ browserCode: 'Edge' }), true);
	assert.equal(isEdgeEnvironment({ browserCode: 'EDGE' }), true);
	assert.equal(isEdgeEnvironment({ browserCode: 'chrome' }), false);
	assert.equal(isEdgeEnvironment({}), false);
	assert.equal(isEdgeEnvironment(null), false);
});

test('validate: Edge environment passes', () => {
	const out = validateEdgeDynEnvironment({ environmentSnapshot: { browserCode: 'edge', browser: 'Microsoft Edge' } });
	assert.equal(out.ok, true);
});

test('validate: non-Edge environment is refused honestly (fail-fast)', () => {
	const out = validateEdgeDynEnvironment({ environmentSnapshot: { browserCode: 'chromium', browser: 'Chromium' } });
	assert.equal(out.ok, false);
	assert.match(out.error, /requires a Microsoft Edge environment/);
	assert.match(out.error, /Chromium/);
});

test('validate: absent environment refused with no invented browser', () => {
	const out = validateEdgeDynEnvironment({});
	assert.equal(out.ok, false);
	assert.doesNotMatch(out.error, /selected:/);
});

test('responsive-layout is honestly marked partial (no dedicated viewport-resize monitor in the dynamic engine yet)', () => {
	const sub = EDGE_DYN_SUBCATEGORIES.find(s => s.id === 'responsive-layout');
	assert.equal(sub.monitored, 'partial');
});
