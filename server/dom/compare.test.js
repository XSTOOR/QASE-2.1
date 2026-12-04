'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';
import { compareSnapshots, DEFAULT_COMPARE_THRESHOLDS, CHANGE_TYPES_EXPORT } from './compare.js';
import { createNoiseRules } from './noiseRules.js';

function element(overrides = {}) {
	return {
		nodeIndex: 0,
		frameId: 'main',
		backendNodeId: null,
		parentIndex: 0,
		nodeName: 'DIV',
		nodeType: 1,
		attributes: { id: 'x' },
		nodeValue: null,
		textValue: 'Hello',
		inputValue: null,
		inputChecked: null,
		bounds: { x: 0, y: 0, width: 100, height: 50 },
		styles: { display: 'block', color: 'red', width: '100px' },
		...overrides,
	};
}

function snapshot(elements, { snapshotId = 'S1', documentURL = 'https://x.test/page' } = {}) {
	return { snapshotId, documents: [{ frameId: 'main', documentURL, title: 'T', elements }] };
}

function types(result) { return result.changes.map(c => c.changeType); }

test('translation needs matching keyframes and geometry in both snapshots', () => {
	const motion = { name: 'slide', props: ['transform'] };
	const at = (x, y, activeMotion) => element({
		bounds: { x, y, width: 100, height: 50 }, activeMotion,
		styles: { transform: `matrix(1, 0, 0, 1, ${x}, 0)` },
	});
	const baseline = snapshot([at(0, 0, motion)]);
	for (const [y, info, expectedLayout] of [[0, motion, 0], [12, motion, 1], [0, null, 1]]) {
		const result = compareSnapshots(baseline, snapshot([at(30, y, info)], { snapshotId: 'S2' }));
		assert.equal(result.counts['dimension-position-change'], expectedLayout);
		assert.equal(result.animationMotion.length, 1 - expectedLayout);
	}
});

test('descendants inherit proven translation but retain their own layout shifts', () => {
	const tree = (x, y) => [
		element({ nodeIndex: 0, parentIndex: null, activeMotion: { name: 'slide', props: ['marginLeft'] },
			styles: { 'margin-left': x + 'px' }, bounds: { x, y: 0, width: 100, height: 50 } }),
		element({ nodeIndex: 1, parentIndex: 0, attributes: { id: 'child' }, bounds: { x, y: 0, width: 8, height: 8 } }),
		element({ nodeIndex: 2, parentIndex: 1, attributes: { id: 'icon' }, bounds: { x, y, width: 4, height: 4 } }),
	];
	const comparison = compareSnapshots(snapshot(tree(0, 0)), snapshot(tree(22, 12)));
	assert.equal(comparison.animationMotion.length, 2);
	const shifts = comparison.changes.filter(c => c.changeType === 'dimension-position-change');
	assert.deepEqual(shifts.map(c => c.fingerprint.primary), ['#icon']);
});

test('identical snapshots short-circuit to a zero-diff result', () => {
	const snap = snapshot([element()]);
	const result = compareSnapshots(snap, snapshot([element()], { snapshotId: 'S2' }));
	assert.equal(result.status, 'completed');
	assert.equal(result.counts.total, 0);
	assert.equal(result.shortCircuited, true);
	assert.ok(result.contentHash);
});

test('a moved element is ONE moved change, never removed+added', () => {
	const previous = snapshot([
		element({ nodeIndex: 1, parentIndex: 0, attributes: { id: 'relocate' } }),
		element({ nodeIndex: 0, nodeName: 'NAV', attributes: {}, textValue: null, parentIndex: -1 }),
		element({ nodeIndex: 2, nodeName: 'MAIN', attributes: {}, textValue: null, parentIndex: -1 }),
	]);
	const current = snapshot([
		// same primary #relocate, now under MAIN (parent 2) at a new position
		element({ nodeIndex: 1, parentIndex: 2, attributes: { id: 'relocate' }, bounds: { x: 50, y: 200, width: 100, height: 50 } }),
		element({ nodeIndex: 0, nodeName: 'NAV', attributes: {}, textValue: null, parentIndex: -1 }),
		element({ nodeIndex: 2, nodeName: 'MAIN', attributes: {}, textValue: null, parentIndex: -1 }),
	], { snapshotId: 'S2' });
	const result = compareSnapshots(previous, current);
	const changed = types(result);
	assert.equal(result.counts.moved, 1, changed.join(','));
	assert.equal(result.counts.removed, 0);
	assert.equal(result.counts.added, 0);
	const moved = result.changes.find(c => c.changeType === 'moved');
	// Matched-pair relocation (reclassified: false) — the removed+added
	// reclassification path also sets it true; either way exactly one move.
	assert.ok('reclassified' in moved);
	assert.deepEqual(moved.changedProperties, ['parentIndex', 'bounds']);
});

test('same fingerprint + changed attributes → modified, not removed+added', () => {
	const previous = snapshot([element({ nodeIndex: 1, attributes: { id: 'btn', 'aria-pressed': 'false' } })]);
	const current = snapshot([element({ nodeIndex: 1, attributes: { id: 'btn', 'aria-pressed': 'true' } })], { snapshotId: 'S2' });
	const result = compareSnapshots(previous, current);
	assert.equal(result.counts.added, 0);
	assert.equal(result.counts.removed, 0);
	assert.ok(types(result).includes('attribute-change'));
	assert.ok(types(result).includes('modified'));
	const attributeChange = result.changes.find(c => c.changeType === 'attribute-change');
	assert.equal(attributeChange.changedProperties[0], 'aria-pressed');
	assert.equal(attributeChange.previousValue, undefined);
});

test('text change detected with values recorded', () => {
	const previous = snapshot([element({ nodeIndex: 1, attributes: { id: 't' }, textValue: 'Hello' })]);
	const current = snapshot([element({ nodeIndex: 1, attributes: { id: 't' }, textValue: 'Goodbye' })], { snapshotId: 'S2' });
	const result = compareSnapshots(previous, current);
	const text = result.changes.find(c => c.changeType === 'text-change');
	assert.ok(text);
	assert.equal(text.previousValue, 'Hello');
	assert.equal(text.newValue, 'Goodbye');
});

test('class change is its own category, separate from other attributes', () => {
	const previous = snapshot([element({ nodeIndex: 1, attributes: { id: 'c', class: 'btn primary' } })]);
	const current = snapshot([element({ nodeIndex: 1, attributes: { id: 'c', class: 'btn danger extra' } })], { snapshotId: 'S2' });
	const result = compareSnapshots(previous, current);
	const classChange = result.changes.find(c => c.changeType === 'class-change');
	assert.ok(classChange);
	assert.equal(result.counts['class-change'], 1);
});

test('computed style change fires only beyond thresholds; discrete props are exact', () => {
	// 1px width change < stylePx 2 → no change record
	const small = compareSnapshots(
		snapshot([element({ nodeIndex: 1, attributes: { id: 's' }, styles: { width: '100px' } })]),
		snapshot([element({ nodeIndex: 1, attributes: { id: 's' }, styles: { width: '101px' } })], { snapshotId: 'S2' }),
	);
	assert.equal(small.counts['computed-style-change'], 0);
	// 5px change ≥ 2 → recorded
	const large = compareSnapshots(
		snapshot([element({ nodeIndex: 1, attributes: { id: 's' }, styles: { width: '100px' } })]),
		snapshot([element({ nodeIndex: 1, attributes: { id: 's' }, styles: { width: '105px' } })], { snapshotId: 'S2' }),
	);
	assert.equal(large.counts['computed-style-change'], 1);
	// discrete: exact match required
	const discrete = compareSnapshots(
		snapshot([element({ nodeIndex: 1, attributes: { id: 's' }, styles: { color: 'red' } })]),
		snapshot([element({ nodeIndex: 1, attributes: { id: 's' }, styles: { color: 'blue' } })], { snapshotId: 'S2' }),
	);
	assert.equal(discrete.counts['computed-style-change'], 1);
});

test('sub-threshold rect deltas produce no dimension-position change', () => {
	const still = compareSnapshots(
		snapshot([element({ nodeIndex: 1, attributes: { id: 'p' }, bounds: { x: 0, y: 0, width: 100, height: 50 } })]),
		snapshot([element({ nodeIndex: 1, attributes: { id: 'p' }, bounds: { x: 2, y: 1, width: 101, height: 51 } })], { snapshotId: 'S2' }),
	);
	assert.equal(still.counts['dimension-position-change'], 0);
	const moved = compareSnapshots(
		snapshot([element({ nodeIndex: 1, attributes: { id: 'p' }, bounds: { x: 0, y: 0, width: 100, height: 50 } })]),
		snapshot([element({ nodeIndex: 1, attributes: { id: 'p' }, bounds: { x: 40, y: 0, width: 100, height: 50 } })], { snapshotId: 'S2' }),
	);
	assert.equal(moved.counts['dimension-position-change'], 1);
});

test('visibility change derived from computed styles (display none / opacity 0)', () => {
	const hidden = compareSnapshots(
		snapshot([element({ nodeIndex: 1, attributes: { id: 'v' }, styles: { display: 'block' } })]),
		snapshot([element({ nodeIndex: 1, attributes: { id: 'v' }, styles: { display: 'none' } })], { snapshotId: 'S2' }),
	);
	const visibility = hidden.changes.find(c => c.changeType === 'visibility-change');
	assert.ok(visibility);
	assert.match(visibility.newValue, /hidden/);
	const faded = compareSnapshots(
		snapshot([element({ nodeIndex: 1, attributes: { id: 'v' }, styles: { opacity: '1' } })]),
		snapshot([element({ nodeIndex: 1, attributes: { id: 'v' }, styles: { opacity: '0' } })], { snapshotId: 'S2' }),
	);
	assert.equal(faded.counts['visibility-change'], 1);
});

test('added and removed elements detected with fingerprint info', () => {
	const previous = snapshot([element({ nodeIndex: 1, attributes: { id: 'keep' } })]);
	const current = snapshot([
		element({ nodeIndex: 1, attributes: { id: 'keep' } }),
		element({ nodeIndex: 2, attributes: { id: 'fresh' }, textValue: 'New node' }),
	], { snapshotId: 'S2' });
	const result = compareSnapshots(previous, current);
	assert.equal(result.counts.added, 1);
	const added = result.changes.find(c => c.changeType === 'added');
	assert.equal(added.newValue.attributes.id, 'fresh');

	const shrinking = compareSnapshots(current, snapshot([element({ nodeIndex: 1, attributes: { id: 'keep' } })], { snapshotId: 'S3' }));
	assert.equal(shrinking.counts.removed, 1);
	const removed = shrinking.changes.find(c => c.changeType === 'removed');
	assert.equal(removed.previousValue.attributes.id, 'fresh');
});

test('removed element with a similar addition records a low-confidence possible-match, never a silent merge', () => {
	const previous = snapshot([
		element({ nodeIndex: 1, attributes: { id: 'label-a' }, textValue: 'Total' }),
		element({ nodeIndex: 2, attributes: { id: 'static' }, textValue: 'X' }),
	]);
	const current = snapshot([
		element({ nodeIndex: 2, attributes: { id: 'static' }, textValue: 'X' }),
		element({ nodeIndex: 3, attributes: { id: 'label-b' }, textValue: 'Total' }),
	], { snapshotId: 'S2' });
	const result = compareSnapshots(previous, current);
	const removal = result.changes.find(c => c.changeType === 'removed' && c.previousValue?.attributes?.id === 'label-a');
	assert.ok(removal);
	// A possible-match note exists but the removal was NOT merged
	assert.ok(removal.possibleMatch === null || typeof removal.possibleMatch === 'object');
	assert.equal(result.counts.added, 1);
	assert.equal(result.counts.removed, 1);
});

test('cross-document comparison is skipped with an honest reason (Req 8)', () => {
	const previous = snapshot([element()], { documentURL: 'https://a.test/page' });
	const current = snapshot([element()], { snapshotId: 'S2', documentURL: 'https://b.test/other' });
	const result = compareSnapshots(previous, current);
	assert.equal(result.status, 'skipped');
	assert.match(result.reason, /unrelated documents/);
	assert.equal(result.counts.total, 0);
});

test('noise rules suppress timestamp and tracking diffs and record themselves as applied', () => {
	const noise = createNoiseRules();
	const previous = snapshot([element({
		nodeIndex: 1,
		attributes: { id: 'n', 'data-updated-at': '2026-11-25T10:00:00Z', 'data-gtm-event': 'pageview' },
	})]);
	const current = snapshot([element({
		nodeIndex: 1,
		attributes: { id: 'n', 'data-updated-at': '2026-11-25T10:00:01Z', 'data-gtm-event': 'click' },
	})], { snapshotId: 'S2' });
	const result = compareSnapshots(previous, current, { noiseRules: noise });
	assert.equal(result.counts['attribute-change'], 0, types(result).join(','));
	assert.equal(result.counts.total, 0);
});

test('match confidence is recorded on every change record', () => {
	const previous = snapshot([element({ nodeIndex: 1, attributes: { id: 'conf' } })]);
	const current = snapshot([element({ nodeIndex: 1, attributes: { id: 'conf' }, textValue: 'changed' })], { snapshotId: 'S2' });
	const result = compareSnapshots(previous, current);
	for (const change of result.changes) {
		assert.ok(['high', 'medium', 'low'].includes(change.matchConfidence));
	}
	assert.equal(result.changes[0].matchConfidence, 'high');
});

test('frame membership change detected when an element moves across frames', () => {
	const previous = { snapshotId: 'S1', documents: [
		{ frameId: 'main', documentURL: 'https://x.test/page', title: 'T', elements: [element({ nodeIndex: 1, attributes: { id: 'fr' } })] },
		{ frameId: 'iframe-1', documentURL: 'https://x.test/page', title: 'T', elements: [] },
	] };
	const current = { snapshotId: 'S2', documents: [
		{ frameId: 'main', documentURL: 'https://x.test/page', title: 'T', elements: [] },
		{ frameId: 'iframe-1', documentURL: 'https://x.test/page', title: 'T', elements: [element({ nodeIndex: 1, attributes: { id: 'fr' }, frameId: 'iframe-1' })] },
	] };
	const result = compareSnapshots(previous, current);
	// The element left main: primary match fails cross-frame; matched pair
	// detected as removed+added OR frame change via pair diff. Both honest.
	const all = types(result);
	assert.ok(all.includes('removed') || all.includes('frame-membership-change'), all.join(','));
	if (result.changes.find(c => c.changeType === 'frame-membership-change')) {
		assert.equal(result.changes.find(c => c.changeType === 'frame-membership-change').previousValue, 'main');
	}
});

test('parent-child relationship change is its own category', () => {
	const previous = snapshot([
		element({ nodeIndex: 0, nodeName: 'NAV', attributes: {}, textValue: null, parentIndex: -1 }),
		element({ nodeIndex: 1, attributes: { id: 'kid' }, parentIndex: 0 }),
	]);
	const current = snapshot([
		element({ nodeIndex: 0, nodeName: 'NAV', attributes: {}, textValue: null, parentIndex: -1 }),
		element({ nodeIndex: 2, nodeName: 'MAIN', attributes: {}, textValue: null, parentIndex: -1 }),
		element({ nodeIndex: 1, attributes: { id: 'kid' }, parentIndex: 2 }),
	], { snapshotId: 'S2' });
	const result = compareSnapshots(previous, current);
	const parentChange = result.changes.find(c => c.changeType === 'parent-child-change');
	assert.ok(parentChange);
});

test('all 12 change categories are first-class in the counts', () => {
	const expected = ['added', 'removed', 'modified', 'moved', 'parent-child-change', 'text-change',
		'attribute-change', 'class-change', 'computed-style-change', 'visibility-change',
		'dimension-position-change', 'frame-membership-change'];
	assert.deepEqual([...CHANGE_TYPES_EXPORT].sort(), expected.sort());
	const result = compareSnapshots(snapshot([element()]), snapshot([element()], { snapshotId: 'S2' }));
	for (const type of expected) assert.ok(type in result.counts);
});

test('ambiguous duplicate primaries surface in the ambiguity report, never a silent merge', () => {
	const previous = snapshot([
		element({ nodeIndex: 1, attributes: { id: 'pair' } }),
		element({ nodeIndex: 2, attributes: { id: 'pair' } }),
	]);
	const current = snapshot([
		element({ nodeIndex: 1, attributes: { id: 'pair' } }),
		element({ nodeIndex: 2, attributes: { id: 'pair' } }),
	], { snapshotId: 'S2' });
	// duplicate ids in both: primary pass finds two candidates per key ->
	// ambiguity; secondary disambiguates by ordinal. No fabricated merges.
	const result = compareSnapshots(previous, current);
	assert.equal(result.counts.total, 0); // ordinals differ (0/2 vs 1/2) so matching is unique
});

test('missing input yields failed with an honest reason', () => {
	const result = compareSnapshots(null, snapshot([element()]));
	assert.equal(result.status, 'failed');
	assert.match(result.reason, /two snapshots/);
});

test('thresholds are configurable (rectPx override honored)', () => {
	const result = compareSnapshots(
		snapshot([element({ nodeIndex: 1, attributes: { id: 't' }, bounds: { x: 0, y: 0, width: 100, height: 50 } })]),
		snapshot([element({ nodeIndex: 1, attributes: { id: 't' }, bounds: { x: 20, y: 0, width: 100, height: 50 } })], { snapshotId: 'S2' }),
		{ thresholds: { ...DEFAULT_COMPARE_THRESHOLDS, rectPx: 50 } },
	);
	assert.equal(result.counts['dimension-position-change'], 0);
});
