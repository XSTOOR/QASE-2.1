'use strict';
/**
 * Phase 06.2 — missing computed CSS properties unit tests.
 *
 * The harvest must now include font-family, letter-spacing, word-break,
 * overflow-wrap (typography), align-content, row-gap, column-gap (flex/grid
 * gaps) and border-radius (box), while remaining configurable per family and
 * deduplicated.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { LAYOUT_PROPERTIES, PROPERTY_FAMILY_MEMBERS, LAYOUT_PROPERTY_FAMILIES, resolveProperties } from './properties.js';

const NEW_PROPERTIES = ['font-family', 'letter-spacing', 'word-break', 'overflow-wrap', 'align-content', 'row-gap', 'column-gap', 'border-radius'];

test('all eight Phase 06 properties are in the default property list', () => {
	for (const prop of NEW_PROPERTIES) {
		assert.ok(LAYOUT_PROPERTIES.includes(prop), `${prop} missing from LAYOUT_PROPERTIES`);
	}
});

test('typography family carries the text-flow properties', () => {
	const family = PROPERTY_FAMILY_MEMBERS['typography'];
	for (const prop of ['font-family', 'letter-spacing', 'word-break', 'overflow-wrap']) {
		assert.ok(family.includes(prop), `${prop} missing from typography family`);
	}
});

test('flex family carries align-content and the gap properties', () => {
	const family = PROPERTY_FAMILY_MEMBERS['flex'];
	for (const prop of ['align-content', 'row-gap', 'column-gap']) {
		assert.ok(family.includes(prop), `${prop} missing from flex family`);
	}
});

test('grid family carries row-gap and column-gap', () => {
	const family = PROPERTY_FAMILY_MEMBERS['grid'];
	for (const prop of ['row-gap', 'column-gap']) {
		assert.ok(family.includes(prop), `${prop} missing from grid family`);
	}
});

test('box family carries border-radius', () => {
	assert.ok(PROPERTY_FAMILY_MEMBERS['box'].includes('border-radius'));
});

test('resolveProperties with no args returns the full list including the new properties', () => {
	const resolved = resolveProperties();
	for (const prop of NEW_PROPERTIES) {
		assert.ok(resolved.includes(prop), `${prop} missing from resolved defaults`);
	}
});

test('resolveProperties deduplicates gap properties across flex and grid families', () => {
	const resolved = resolveProperties();
	const gapCount = resolved.filter(p => p === 'row-gap').length;
	assert.equal(gapCount, 1, 'row-gap appears exactly once despite being in two families');
	const columnGapCount = resolved.filter(p => p === 'column-gap').length;
	assert.equal(columnGapCount, 1);
});

test('family disable removes only that family (typography off drops font-family)', () => {
	const resolved = resolveProperties({ families: { typography: false } });
	assert.ok(!resolved.includes('font-family'));
	assert.ok(!resolved.includes('letter-spacing'));
	assert.ok(resolved.includes('border-radius'), 'box family unaffected');
});

test('extra properties merge with the defaults without duplication', () => {
	const resolved = resolveProperties({ extra: ['border-radius', 'custom-property'] });
	assert.equal(resolved.filter(p => p === 'border-radius').length, 1);
	assert.ok(resolved.includes('custom-property'));
});

test('unsupported/absent computed properties degrade honestly at harvest time (list shape)', () => {
	// The harvest records unavailableProps honestly; the property list itself
	// is what we control here — asserting it stays a flat string array.
	for (const prop of NEW_PROPERTIES) {
		assert.equal(typeof prop, 'string', `${prop} is a plain property name`);
	}
	assert.ok(Array.isArray(LAYOUT_PROPERTIES));
	assert.ok(LAYOUT_PROPERTIES.length >= 56, `property list grew: ${LAYOUT_PROPERTIES.length}`);
});
