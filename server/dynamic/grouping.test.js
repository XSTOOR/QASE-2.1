/**
 * Unit tests for Phase 8.2 grouping.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { groupMutations, DEFAULT_GROUPING_OPTIONS } from './grouping.js';

function rec(ts, type, fingerprint, parentFingerprint = 'div|#main', extra = {}) {
	return {
		timestamp: ts, mutationType: type,
		target: { fingerprint: parentFingerprint, tag: 'div', id: 'main', parent: { fingerprint: 'section|#app' }, attributes: [] },
		changed: fingerprint ? { fingerprint, tag: 'li', attributes: [] } : null,
		...extra,
	};
}

test('a re-render burst in one window becomes ONE grouped event, records preserved', () => {
	const records = [
		rec(1000, 'removed', 'li|||a', 'div|#main'),
		rec(1002, 'added', 'li|||b', 'div|#main'),
		rec(1005, 'added', 'li|||c', 'div|#main'),
		rec(1008, 'attribute', null, 'div|#main', { attributeName: 'class', oldValue: 'stale' }),
	];
	const groups = groupMutations(records, { windowMs: 150 });
	assert.equal(groups.length, 1, 'one UI update event');
	assert.equal(groups[0].memberCount, 4, 'records preserved inside the group');
	assert.equal(groups[0].records.length, 4);
	assert.equal(groups[0].kind, 'component-render');
	assert.ok(groups[0].groupId);
});

test('records far apart in time form separate groups', () => {
	const records = [
		rec(1000, 'added', 'li|||a', 'div|#main'),
		rec(5000, 'added', 'li|||b', 'div|#main'),
	];
	const groups = groupMutations(records, { windowMs: 150 });
	assert.equal(groups.length, 2);
});

test('different containers split groups even in the same window', () => {
	const records = [
		rec(1000, 'added', 'li|||a', 'div|#a'),
		rec(1010, 'added', 'li|||b', 'div|#b'),
	];
	const groups = groupMutations(records, { windowMs: 150 });
	assert.equal(groups.length, 2, 'distinct containers → distinct groups');
});

test('same element churning within elementWindowMs merges (attribute storm on one node)', () => {
	const records = [];
	for (let i = 0; i < 6; i++) {
		records.push({
			timestamp: 1000 + i * 50,
			mutationType: 'attribute',
			attributeName: 'class',
			oldValue: `state-${i}`,
			target: { fingerprint: 'span#live', tag: 'span', id: 'live', attributes: [], parent: { fingerprint: 'div|#main' } },
		});
	}
	const groups = groupMutations(records, { windowMs: 10, elementWindowMs: 300 });
	assert.equal(groups.length, 1, 'one element churning merges into one event');
	assert.equal(groups[0].kind, 'attribute-toggle');
});

test('attribute-only groups kind as attribute-toggle/attribute-update', () => {
	const records = [
		{ timestamp: 1000, mutationType: 'attribute', attributeName: 'class', oldValue: 'a', target: { fingerprint: 'b#1', attributes: [], parent: { fingerprint: 'p' } } },
		{ timestamp: 1010, mutationType: 'attribute', attributeName: 'class', oldValue: 'b', target: { fingerprint: 'b#1', attributes: [], parent: { fingerprint: 'p' } } },
	];
	const groups = groupMutations(records, { windowMs: 150 });
	assert.equal(groups.length, 1);
	assert.equal(groups[0].kind, 'attribute-toggle');
});

test('added-only burst is content-update; removed-only is content-removal', () => {
	const added = groupMutations([rec(1000, 'added', 'a', 'd#1'), rec(1010, 'added', 'b', 'd#1')], { windowMs: 150 });
	assert.equal(added[0].kind, 'content-update');
	const removed = groupMutations([rec(1000, 'removed', 'a', 'd#1'), rec(1010, 'removed', 'b', 'd#1')], { windowMs: 150 });
	assert.equal(removed[0].kind, 'content-removal');
});

test('storm threshold labels oversized groups honestly', () => {
	const records = [];
	for (let i = 0; i < 250; i++) records.push(rec(1000 + (i % 10), 'added', `n${i}`, 'div|#main'));
	const groups = groupMutations(records, { windowMs: 150, stormThreshold: 200 });
	assert.equal(groups.length, 1);
	assert.equal(groups[0].isStorm, true);
	assert.equal(groups[0].memberCount, 250);
});

test('empty input → empty groups; defaults frozen', () => {
	assert.deepEqual(groupMutations([]), []);
	assert.equal(Object.isFrozen(DEFAULT_GROUPING_OPTIONS), true);
});
