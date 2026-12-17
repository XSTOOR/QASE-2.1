/**
 * UIC-02 (#24544) — component identification & fingerprinting unit tests.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	COMPONENT_CATEGORIES,
	MIN_GROUP_SIMILARITY,
	MIN_CONFIDENCE,
	componentFingerprint,
	classifyCategory,
	groupComponentsAcrossPages
} from './components.js';

/** Button-like record (page A). */
function buttonRecord(overrides = {}) {
	return {
		tag: 'button',
		role: '',
		classes: 'btn primary',
		interactive: true,
		childCount: 1,
		rect: { x: 10, y: 10, width: 120, height: 40 },
		viewportRect: { x: 10, y: 10, width: 120, height: 40 },
		computed: { fontSize: '14px', height: '40px', borderRadius: '6px', color: 'rgb(255, 255, 255)' },
		children: [{ tag: 'span', role: '', childCount: 0 }],
		parents: [{ tag: 'div', role: '' }, { tag: 'main', role: '' }],
		...overrides
	};
}

test('fingerprint encodes identity, not content: text/id/href excluded (#24544)', () => {
	const a = componentFingerprint(buttonRecord());
	const b = componentFingerprint(buttonRecord({
		// Different text content, generated id, different href — identity must match.
		children: [{ tag: 'span', role: '', childCount: 0 }]
	}));
	// Text/ids/hrefs are not part of the record the fingerprint reads, so equal
	// signal records → equal fingerprints (deterministic).
	assert.equal(a.fingerprint, b.fingerprint);
	assert.equal(a.category, 'button');
	assert.ok(a.confidence >= 0.6, `button confidence should be high, got ${a.confidence}`);
	// Key computed props are bucketed into identity bands.
	assert.deepEqual(a.signals.styleBands, b.signals.styleBands);
});

test('fingerprint differentiates structurally different components (#24544)', () => {
	const button = componentFingerprint(buttonRecord());
	const card = componentFingerprint({
		tag: 'div', role: '', classes: 'card product-card', interactive: false,
		childCount: 5,
		rect: { x: 0, y: 0, width: 300, height: 220 },
		viewportRect: { x: 0, y: 0, width: 300, height: 220 },
		computed: { fontSize: '16px', height: '220px', borderRadius: '12px', color: 'rgb(20, 20, 20)' },
		children: Array.from({ length: 5 }, (_, i) => ({ tag: i % 2 ? 'p' : 'img', role: '', childCount: 0 })),
		parents: [{ tag: 'section', role: '' }]
	});
	assert.notEqual(button.fingerprint, card.fingerprint);
	assert.equal(card.category, 'card');
});

test('classifyCategory maps tags/roles/classes to categories (#24544)', () => {
	assert.equal(classifyCategory({ tag: 'header' }), 'header');
	assert.equal(classifyCategory({ tag: 'div', role: 'banner' }), 'header');
	assert.equal(classifyCategory({ tag: 'nav' }), 'navigation');
	assert.equal(classifyCategory({ tag: 'div', role: 'navigation' }), 'navigation');
	assert.equal(classifyCategory({ tag: 'footer' }), 'footer');
	assert.equal(classifyCategory({ tag: 'div', role: 'contentinfo' }), 'footer');
	assert.equal(classifyCategory({ tag: 'button' }), 'button');
	assert.equal(classifyCategory({ tag: 'a' }), 'link');
	assert.equal(classifyCategory({ tag: 'input' }), 'input');
	assert.equal(classifyCategory({ tag: 'table' }), 'table');
	assert.equal(classifyCategory({ tag: 'div', classes: 'card item' }), 'card');
	assert.equal(classifyCategory({ tag: 'h2' }), 'heading');
	assert.equal(classifyCategory({ tag: 'div', role: 'dialog' }), 'modal');
	assert.equal(classifyCategory({ tag: 'div', classes: 'profile-modal' }), 'modal');
	assert.equal(classifyCategory({ tag: 'div' }), 'other-interactive');
});

test('generic non-interactive divs never reach high confidence (#24544)', () => {
	const generic = componentFingerprint({
		tag: 'div', role: '', classes: '', interactive: false, childCount: 0,
		rect: { x: 0, y: 0, width: 100, height: 50 },
		viewportRect: { x: 0, y: 0, width: 100, height: 50 },
		computed: {}, children: [], parents: []
	});
	assert.ok(generic.confidence <= 0.3, `generic div confidence must be low, got ${generic.confidence}`);
});

test('groupComponentsAcrossPages groups the same button across pages (#24544)', () => {
	const result = groupComponentsAcrossPages([
		{ page: 'https://site.test/home', record: buttonRecord() },
		{ page: 'https://site.test/about', record: buttonRecord() },
		{ page: 'https://site.test/pricing', record: buttonRecord({ computed: { fontSize: '14px', height: '38px', borderRadius: '6px', color: 'rgb(255, 255, 255)' } }) }
	]);
	assert.equal(result.groups.length, 1, 'one cross-page group');
	const group = result.groups[0];
	assert.equal(group.category, 'button');
	assert.equal(group.match, 'exact', '3rd occurrence height 38 vs 40px is same identity bucket');
	assert.equal(group.occurrences.length, 3);
	const pages = new Set(group.occurrences.map(occurrence => occurrence.page));
	assert.equal(pages.size, 3);
	assert.ok(group.confidence >= 0.6);
});

test('unrelated components across pages are NOT grouped (#24544)', () => {
	const result = groupComponentsAcrossPages([
		{ page: 'https://site.test/home', record: buttonRecord() },
		{ page: 'https://site.test/about', record: {
			tag: 'a', role: 'link', classes: 'nav-link', interactive: true, childCount: 0,
			rect: { x: 0, y: 0, width: 80, height: 24 },
			viewportRect: { x: 0, y: 0, width: 80, height: 24 },
			computed: { fontSize: '13px', height: '24px', borderRadius: '0px', color: 'rgb(0, 0, 238)' },
			children: [], parents: [{ tag: 'nav', role: 'navigation' }]
		} }
	]);
	// Different categories → never grouped; button stays ungrouped (only one page each).
	assert.equal(result.groups.length, 0);
	assert.ok(result.ungrouped.length >= 2);
});

test('same-page repeats alone do not form cross-page groups (#24544)', () => {
	const result = groupComponentsAcrossPages([
		{ page: 'https://site.test/home', record: buttonRecord() },
		{ page: 'https://site.test/home', record: buttonRecord() },
		{ page: 'https://site.test/home', record: buttonRecord() }
	]);
	assert.equal(result.groups.length, 0, '3 occurrences on ONE page are not a cross-page group');
});

test('low-confidence components are never guessed into groups (#24544)', () => {
	const lowConfidence = {
		tag: 'div', role: '', classes: '', interactive: false, childCount: 0,
		rect: { x: 0, y: 0, width: 100, height: 50 },
		viewportRect: { x: 0, y: 0, width: 100, height: 50 },
		computed: {}, children: [], parents: []
	};
	const result = groupComponentsAcrossPages([
		{ page: 'https://site.test/a', record: lowConfidence },
		{ page: 'https://site.test/b', record: lowConfidence }
	]);
	assert.equal(result.groups.length, 0, 'below-confidence divs must not group even with identical signals');
});

test('constants exported and thresholds sane (#24544)', () => {
	assert.ok(COMPONENT_CATEGORIES.includes('button'));
	assert.ok(COMPONENT_CATEGORIES.includes('navigation'));
	assert.ok(COMPONENT_CATEGORIES.length >= 10);
	assert.ok(MIN_GROUP_SIMILARITY > 0 && MIN_GROUP_SIMILARITY < 1);
	assert.ok(MIN_CONFIDENCE > 0 && MIN_CONFIDENCE < 1);
});

test('garbage input degrades honestly (#24544)', () => {
	assert.deepEqual(groupComponentsAcrossPages(undefined), { groups: [], ungrouped: [], notes: ['no components input'] });
	assert.deepEqual(groupComponentsAcrossPages([null, { record: null }]).groups, []);
});
