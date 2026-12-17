/**
 * UIC-01 (#24543) — Cross-Page UI Consistency scope resolution tests.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	UI_CONSISTENCY_SCOPE_VALUE,
	UI_CONSISTENCY_SUBCATEGORIES,
	UI_CONSISTENCY_SUBCATEGORY_IDS,
	normalizeUiConsistencySelection,
	resolveUiConsistencyScope
} from './uiConsistencyScope.js';

test('scope constants match the shared browser-safe definitions (#24543)', () => {
	assert.equal(UI_CONSISTENCY_SCOPE_VALUE, 'cross-page-consistency');
	assert.equal(UI_CONSISTENCY_SUBCATEGORIES.length, 20);
	assert.equal(UI_CONSISTENCY_SUBCATEGORY_IDS.length, 20);
	// Every id unique, every entry shaped for the catalog.
	const ids = new Set(UI_CONSISTENCY_SUBCATEGORY_IDS);
	assert.equal(ids.size, 20, 'subcategory ids must be unique');
	for (const sub of UI_CONSISTENCY_SUBCATEGORIES) {
		assert.equal(typeof sub.id, 'string');
		assert.equal(typeof sub.label, 'string');
		assert.equal(typeof sub.monitored, 'string');
	}
});

test('normalizeUiConsistencySelection drops unknown ids, collapses duplicates, full scan → undefined (#24543)', () => {
	assert.equal(normalizeUiConsistencySelection(undefined), undefined);
	assert.equal(normalizeUiConsistencySelection(null), undefined);
	assert.equal(normalizeUiConsistencySelection('garbage'), undefined);
	assert.equal(normalizeUiConsistencySelection([]), undefined);
	assert.deepEqual(
		normalizeUiConsistencySelection(['typography-consistency', 'bogus', 'typography-consistency', 'design-tokens']),
		['typography-consistency', 'design-tokens']
	);
	// All 20 selected = full scan = undefined (field omitted).
	assert.equal(normalizeUiConsistencySelection([...UI_CONSISTENCY_SUBCATEGORY_IDS]), undefined);
});

test('resolveUiConsistencyScope verdicts: full-scan / selected / none (#24543)', () => {
	const full = resolveUiConsistencyScope(undefined);
	assert.equal(full.mode, 'full-scan');
	assert.equal(full.subcategoryIds.length, 20);
	assert.ok(full.notes.length >= 1);

	const selected = resolveUiConsistencyScope(['typography-consistency', 'bogus', 'design-tokens']);
	assert.equal(selected.mode, 'selected');
	assert.deepEqual(selected.subcategoryIds, ['typography-consistency', 'design-tokens']);
	assert.equal(selected.subcategories.length, 2);

	const empty = resolveUiConsistencyScope([]);
	assert.equal(empty.mode, 'none');
	assert.deepEqual(empty.subcategoryIds, []);

	const allUnknown = resolveUiConsistencyScope(['nope', 'also-nope']);
	assert.equal(allUnknown.mode, 'none');

	// All 20 → selected but flagged as full-scan-equivalent.
	const allTwenty = resolveUiConsistencyScope([...UI_CONSISTENCY_SUBCATEGORY_IDS]);
	assert.equal(allTwenty.mode, 'selected');
	assert.equal(allTwenty.subcategoryIds.length, 20);
	assert.match(allTwenty.notes.join(' '), /equivalent to a full scan/);
});
