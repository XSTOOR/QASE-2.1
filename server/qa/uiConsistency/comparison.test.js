/**
 * UIC-03 (#24545) — style comparison engine unit tests.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	PROPERTY_GROUPS,
	PROPERTY_GROUP_IDS,
	COMPARED_PROPERTIES,
	compareProperty,
	compareComponentStyles,
	compareGroupOccurrences
} from './comparison.js';

/** Two identical button style blocks (page A / page B). */
function buttonStyle(styleOverrides = {}, page = 'https://site.test/a') {
	return {
		page,
		style: {
			'font-size': '14px', 'font-weight': '400', 'font-family': `"Segoe UI", sans-serif`,
			'line-height': '20px', 'text-align': 'center',
			color: 'rgb(255, 255, 255)', 'background-color': 'rgb(37, 99, 235)',
			'border-top-color': 'rgb(37, 99, 235)', 'border-bottom-color': 'rgb(37, 99, 235)',
			'border-left-color': 'rgb(37, 99, 235)', 'border-right-color': 'rgb(37, 99, 235)',
			width: '120px', height: '40px',
			'padding-top': '10px', 'padding-bottom': '10px', 'padding-left': '24px', 'padding-right': '24px',
			'border-top-width': '0px', 'border-bottom-width': '0px', 'border-left-width': '0px', 'border-right-width': '0px',
			'border-radius': '6px',
			position: 'relative', display: 'inline-block', 'box-sizing': 'border-box',
			'box-shadow': 'none', opacity: '1', cursor: 'pointer', transform: 'none',
			...styleOverrides
		}
	};
}

test('property groups A–E are defined and bounded (#24545)', () => {
	assert.deepEqual(PROPERTY_GROUP_IDS, ['A_typography', 'B_colors', 'C_dimensions', 'D_layout', 'E_visual_effects']);
	for (const [group, properties] of Object.entries(PROPERTY_GROUPS)) {
		assert.ok(properties.length >= 6, `${group} must have ≥6 properties, has ${properties.length}`);
	}
	// Typography includes the core font properties.
	for (const property of ['font-size', 'font-weight', 'font-family', 'line-height']) {
		assert.ok(PROPERTY_GROUPS.A_typography.includes(property));
	}
	// Colors include text + background.
	assert.ok(PROPERTY_GROUPS.B_colors.includes('color'));
	assert.ok(PROPERTY_GROUPS.B_colors.includes('background-color'));
	// Dimensions include box + radius.
	assert.ok(PROPERTY_GROUPS.C_dimensions.includes('width'));
	assert.ok(PROPERTY_GROUPS.C_dimensions.includes('border-radius'));
	// Layout includes position + display.
	assert.ok(PROPERTY_GROUPS.D_layout.includes('position'));
	assert.ok(PROPERTY_GROUPS.D_layout.includes('display'));
	// Visual effects include shadow + opacity + transform.
	assert.ok(PROPERTY_GROUPS.E_visual_effects.includes('box-shadow'));
	assert.ok(PROPERTY_GROUPS.E_visual_effects.includes('opacity'));
	assert.ok(PROPERTY_GROUPS.E_visual_effects.includes('transform'));
	assert.ok(COMPARED_PROPERTIES.length >= 30);
});

test('identical styles compare consistent (#24545)', () => {
	const result = compareComponentStyles(buttonStyle(), { ...buttonStyle(), page: 'https://site.test/b' });
	assert.equal(result.consistent, true);
	assert.equal(result.differences.length, 0);
	assert.equal(result.propertiesCompared, 29, '29 properties defined in the fixture block, all compared');
	assert.deepEqual(result.pages, { baseline: 'https://site.test/a', candidate: 'https://site.test/b' });
});

test('tolerance absorbs sub-pixel noise (2px dimension, 1px font) (#24545)', () => {
	const a = buttonStyle();
	const b = { ...buttonStyle(), page: 'https://site.test/b', style: {
		...a.style, height: '41px', width: '119px', 'font-size': '14.5px', 'padding-top': '9px'
	} };
	const result = compareComponentStyles(a, b);
	assert.equal(result.consistent, true, `noise-level differences must be absorbed: ${JSON.stringify(result.differences)}`);
});

test('real differences are reported with expected/actual and group (#24545)', () => {
	const a = buttonStyle();
	const b = { ...buttonStyle(), page: 'https://site.test/b', style: {
		...a.style, 'font-size': '18px', 'background-color': 'rgb(200, 30, 30)', 'border-radius': '20px', cursor: 'default'
	} };
	const result = compareComponentStyles(a, b);
	assert.equal(result.consistent, false);
	const properties = result.differences.map(diff => diff.property);
	assert.ok(properties.includes('font-size'), 'font-size diff must be reported');
	assert.ok(properties.includes('background-color'), 'color diff must be reported');
	assert.ok(properties.includes('border-radius'), 'radius diff must be reported');
	assert.ok(properties.includes('cursor'), 'cursor diff must be reported');
	for (const diff of result.differences) {
		assert.equal(diff.expected, a.style[diff.property]);
		assert.equal(diff.actual, b.style[diff.property]);
		assert.ok(diff.group.startsWith('A_') || diff.group.startsWith('B_') || diff.group.startsWith('C_') || diff.group.startsWith('D_') || diff.group.startsWith('E_'));
		assert.ok(['low', 'medium', 'high'].includes(diff.severityHint));
	}
	const fontSizeDiff = result.differences.find(diff => diff.property === 'font-size');
	assert.ok(fontSizeDiff.severityHint === 'high', '4px font-size delta with 1px tolerance → high');
});

test('color comparison is format-insensitive (hex vs rgb, near-equal passes) (#24545)', () => {
	const diff = compareProperty('background-color', '#2563eb', 'rgb(37, 99, 235)');
	assert.equal(diff, null, 'same color in different formats is consistent');
	const near = compareProperty('background-color', '#2563eb', 'rgb(38, 100, 236)');
	assert.equal(near, null, '±1 channel distance is noise, not a difference');
	const real = compareProperty('background-color', '#2563eb', 'rgb(230, 57, 70)');
	assert.ok(real, 'large color distance is a difference');
	assert.ok(real.delta >= 100);
});

test('hsl colors parse and compare (#24545)', () => {
	const diff = compareProperty('color', 'hsl(0, 100%, 50%)', 'rgb(255, 0, 0)');
	assert.equal(diff, null, 'hsl red === rgb red');
	const real = compareProperty('color', 'hsl(120, 100%, 50%)', 'rgb(255, 0, 0)');
	assert.ok(real, 'green vs red is a difference');
});

test('font-family order-insensitive, shadow layer order-insensitive (#24545)', () => {
	assert.equal(compareProperty('font-family', `"Segoe UI", sans-serif`, `sans-serif, "Segoe UI"`), null);
	assert.equal(compareProperty('box-shadow', '0 1px 2px rgba(0,0,0,.1), 0 4px 8px rgba(0,0,0,.2)', '0 4px 8px rgba(0,0,0,.2), 0 1px 2px rgba(0,0,0,.1)'), null);
	assert.ok(compareProperty('font-family', `"Segoe UI", sans-serif`, `Arial, sans-serif`), 'different family sets differ');
});

test('variant-suppressed properties are skipped, not reported (#24545)', () => {
	const a = buttonStyle();
	const b = { ...buttonStyle(), page: 'https://site.test/b', style: { ...a.style, 'border-radius': '20px' } };
	const plain = compareComponentStyles(a, b);
	assert.equal(plain.consistent, false, 'radius diff reported without variant');
	const variant = compareComponentStyles(a, b, { variantProperties: ['border-radius'] });
	assert.equal(variant.consistent, true, 'approved variant suppresses the radius diff');
	assert.ok(!variant.differences.some(diff => diff.property === 'border-radius'));
});

test('none/initial normalization: absent === none (#24545)', () => {
	assert.equal(compareProperty('box-shadow', 'none', 'initial'), null);
	assert.equal(compareProperty('transform', 'none', 'none'), null);
	assert.ok(compareProperty('box-shadow', 'none', '0 1px 2px rgba(0,0,0,.5)'), 'none vs real shadow is a difference');
});

test('compareGroupOccurrences: 3 pages, one divergent (#24545)', () => {
	const group = {
		groupId: 'uic-abc123', category: 'button',
		occurrences: [
			{ page: 'https://site.test/home' },
			{ page: 'https://site.test/about' },
			{ page: 'https://site.test/pricing', }
		]
	};
	const styles = [
		buttonStyle({}, 'https://site.test/home'),
		buttonStyle({}, 'https://site.test/about'),
		buttonStyle({ 'font-size': '16px' }, 'https://site.test/pricing')
	];
	const result = compareGroupOccurrences(group, styles);
	assert.equal(result.occurrenceCount, 3);
	assert.equal(result.comparisons.length, 2, 'baseline vs 2 other pages');
	assert.equal(result.consistent, false, 'pricing diverges');
	const divergent = result.comparisons.find(comparison => !comparison.consistent);
	assert.equal(divergent.pages.candidate, 'https://site.test/pricing');
	assert.ok(divergent.differences.some(diff => diff.property === 'font-size'));
});

test('compareGroupOccurrences: missing style block is an honest gap, NEVER consistent (#24545)', () => {
	const group = {
		groupId: 'uic-x', category: 'footer',
		occurrences: [{ page: 'https://a.test' }, { page: 'https://b.test' }]
	};
	const result = compareGroupOccurrences(group, [buttonStyle({}, 'https://a.test')]);
	assert.equal(result.comparisons.length, 0);
	assert.ok(result.notes.some(note => /missing for page/.test(note)), 'honest gap note for the uninspected page');
	// Coverage-aware verdict: an uninspected page can NEVER be consistent.
	assert.equal(result.consistent, false, 'candidate page never inspected → not consistent (never Passed)');
	assert.ok(result.notes.some(note => /coverage 0\/1/.test(note)), 'coverage note states what was actually compared');
	// Fewer than 2 occurrences → nothing to compare, honest note (nothing claimed).
	const single = compareGroupOccurrences({ groupId: 'uic-y', occurrences: [{ page: 'a' }] }, []);
	assert.ok(single.notes.some(note => /fewer than 2 occurrences/.test(note)));
	// Partial coverage (2 of 3 pages inspected): still not consistent.
	const threePages = {
		groupId: 'uic-z', category: 'button',
		occurrences: [{ page: 'p1' }, { page: 'p2' }, { page: 'p3' }]
	};
	const partial = compareGroupOccurrences(threePages, [
		buttonStyle({}, 'p1'), buttonStyle({}, 'p2')
	]);
	assert.equal(partial.comparisons.length, 1);
	assert.equal(partial.consistent, false, 'p3 uninspected → not consistent despite p2 matching');
});
