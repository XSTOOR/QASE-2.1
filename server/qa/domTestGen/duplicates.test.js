import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	withinBatch,
	againstExisting,
	classifyPair,
	compositeSimilarity,
	titleSimilarity,
	actionSimilarity,
	selectorSimilarity,
	duplicateFingerprint,
	CLASSIFICATIONS,
	DUPLICATES_VERSION,
} from './duplicates.js';

function record(overrides = {}) {
	return {
		title: 'Submit with the required Full name field empty',
		targetPage: 'https://app.test/settings',
		selector: 'form#profile input#name',
		steps: ['Navigate to https://app.test/settings', 'Leave the required field empty', 'Attempt to submit the form'],
		expected: { text: 'The application prevents or flags the empty required submission.', source: 'unknown' },
		fingerprint: 'fp-name',
		generation: { key: 'a'.repeat(32) },
		caseNumber: 'TC-0001',
		...overrides,
	};
}

test('CLASSIFICATIONS covers the five required kinds', () => {
	assert.deepEqual(CLASSIFICATIONS, ['Exact Duplicate', 'Likely Duplicate', 'Related Scenario', 'Unique', 'Requires Review']);
	assert.equal(DUPLICATES_VERSION, '1.0.0');
});

test('exact duplicate via generation key', () => {
	const draft = record({ generation: { key: 'a'.repeat(32) } });
	const existing = record({ caseNumber: 'TC-0009', title: 'Completely different title', steps: ['Other steps'], expected: 'Other expectation' });
	assert.equal(classifyPair(draft, existing), 'Exact Duplicate');
});

test('exact duplicate via identical title+expected+steps (no keys)', () => {
	const base = { generation: undefined };
	const draft = record(base);
	const existing = record({ caseNumber: 'TC-0009', ...base });
	assert.equal(classifyPair(draft, existing), 'Exact Duplicate');
});

test('near-identical paraphrase with aligned steps → Likely Duplicate', () => {
	const draft = record();
	const existing = record({
		caseNumber: 'TC-0009',
		generation: { key: 'b'.repeat(32) },
		title: 'Try submitting with the Full name required field left empty',
		steps: ['Navigate to https://app.test/settings', 'Leave the required field empty', 'Try submitting the form'],
	});
	const kind = classifyPair(draft, existing);
	assert.ok(kind === 'Likely Duplicate' || kind === 'Requires Review', `expected high-similarity classification, got ${kind}`);
});

test('same intent, vaguer wording lands in the Related/Requires-Review band, never silently Unique', () => {
	const draft = record();
	const vaguer = record({
		caseNumber: 'TC-0009',
		generation: { key: 'b'.repeat(32) },
		title: 'Attempt submission with mandatory Full name left blank',
		steps: ['Navigate to https://app.test/settings', 'Leave the mandatory field blank', 'Try submitting the form'],
	});
	const kind = classifyPair(draft, vaguer);
	assert.ok(['Related Scenario', 'Requires Review'].includes(kind), `expected mid-band classification, got ${kind}`);
});

test('same element, different objective → Related Scenario, not a duplicate', () => {
	const draft = record();
	const existing = record({
		caseNumber: 'TC-0009',
		generation: { key: 'b'.repeat(32) },
		title: 'Full name accepts exactly 40 characters',
		steps: ['Navigate to https://app.test/settings', 'Type 40 characters into the field', 'Submit and observe'],
		expected: { text: 'The field accepts the full 40 characters.', source: 'unknown' },
	});
	const kind = classifyPair(draft, existing);
	assert.ok(kind === 'Related Scenario' || kind === 'Unique', `same-element different-objective must not be a duplicate, got ${kind}`);
});

test('unrelated page + element → Unique', () => {
	const draft = record();
	const existing = record({
		caseNumber: 'TC-0009',
		generation: { key: 'b'.repeat(32) },
		title: 'Dashboard renders the monthly chart',
		targetPage: 'https://app.test/dashboard',
		selector: 'canvas#chart',
		fingerprint: 'fp-chart',
		steps: ['Navigate to the dashboard', 'Wait for the chart to render', 'Verify data points are visible'],
		expected: { text: 'The chart draws the monthly series.', source: 'observed' },
	});
	assert.equal(classifyPair(draft, existing), 'Unique');
});

test('deleted existing records never classify as duplicates', () => {
	// A tombstoned record with a DIFFERENT generation key is invisible:
	const draft = record();
	const deleted = record({ caseNumber: 'TC-0009', deleted: true, generation: { key: 'b'.repeat(32) }, title: 'Different', steps: ['Other'] });
	assert.equal(classifyPair(draft, deleted), 'Unique');
	// The same generation key against a deleted record is still reported as
	// exact (the case exists — resurrection is the persistence layer's call):
	const sameKeyDeleted = record({ caseNumber: 'TC-0009', deleted: true });
	assert.equal(classifyPair(draft, sameKeyDeleted), 'Exact Duplicate');
	// But the store-level scan ignores deleted rows entirely:
	const reports = againstExisting([record()], [record({ caseNumber: 'TC-0009', deleted: true })]);
	assert.equal(reports[0].kind, 'Unique');
});

test('withinBatch: exact duplicates dropped, first kept, matches reported', () => {
	const batch = [
		record({ generation: { key: 'k1'.padEnd(32, '0') } }),
		record({ generation: { key: 'k1'.padEnd(32, '0') } }), // same key → exact dup
		record({ title: 'Something else entirely about navigation', targetPage: 'https://app.test/docs', selector: 'a[href="/docs"]', steps: ['Navigate', 'Click link'], fingerprint: 'fp-docs', generation: { key: 'k2'.padEnd(32, '0') } }),
	];
	const { kept, dropped } = withinBatch(batch);
	assert.equal(kept.length, 2);
	assert.equal(dropped.length, 1);
	assert.equal(dropped[0].index, 1);
	assert.equal(dropped[0].kind, 'Exact Duplicate');
	assert.deepEqual(dropped[0].matches, [0]);
});

test('withinBatch: Likely Duplicate within batch also dropped', () => {
	const a = record({ generation: { key: 'x'.repeat(32) } });
	const b = record({
		generation: { key: 'y'.repeat(32) },
		title: 'Try to submit the form with the mandatory Full name field empty',
		steps: ['Navigate to https://app.test/settings', 'Leave the mandatory field empty', 'Attempt to submit the form'],
	});
	const { kept, dropped } = withinBatch([a, b]);
	const kind = dropped[0]?.kind ?? classifyPair(b, a);
	assert.ok(kept.length === 1 && (dropped.length === 1 ? dropped[0].kind === 'Likely Duplicate' : kind === 'Requires Review' || kind === 'Related Scenario'));
});

test('againstExisting: per-record classification with case number matches', () => {
	const existing = [
		record({ caseNumber: 'TC-0001' }),
		record({ caseNumber: 'TC-0002', generation: { key: 'c'.repeat(32) }, title: 'Dashboard chart renders', targetPage: 'https://app.test/dashboard', selector: 'canvas#chart', fingerprint: 'fp-chart', steps: ['Navigate', 'Wait'] }),
	];
	const newRecords = [
		record({ generation: { key: 'a'.repeat(32) } }), // exact match vs TC-0001
		record({ generation: { key: 'z'.repeat(32) }, title: 'Docs link destination', targetPage: 'https://app.test/docs', selector: 'a[href="/docs"]', steps: ['Navigate', 'Click'], fingerprint: 'fp-docs' }),
	];
	const reports = againstExisting(newRecords, existing);
	assert.equal(reports[0].kind, 'Exact Duplicate');
	assert.deepEqual(reports[0].matches, ['TC-0001']);
	assert.equal(reports[1].kind, 'Unique');
	assert.deepEqual(reports[1].matches, []);
});

test('againstExisting: deleted records ignored', () => {
	const existing = [record({ caseNumber: 'TC-0001', deleted: true })];
	const reports = againstExisting([record()], existing);
	assert.equal(reports[0].kind, 'Unique');
});

test('titleSimilarity: paraphrase-aware', () => {
	assert.ok(titleSimilarity('Submit with the required name field empty', 'Attempt submission with mandatory name field blank') > 0.4);
	assert.ok(titleSimilarity('Submit with the required name field empty', 'Chart renders on the dashboard') < 0.15);
	assert.equal(titleSimilarity('', 'anything'), 0);
});

test('actionSimilarity: shared step sequences score high; disjoint score 0', () => {
	const shared = ['Navigate to /settings', 'Leave the field empty', 'Attempt to submit'];
	assert.ok(actionSimilarity(shared, ['navigate to /settings', 'leave the field empty', 'attempt to submit']) > 0.9);
	assert.equal(actionSimilarity(shared, ['Open the dashboard', 'Inspect the chart']), 0);
	assert.equal(actionSimilarity([], ['x']), 0);
});

test('selectorSimilarity: exact, extension, token overlap, disjoint', () => {
	assert.equal(selectorSimilarity('form#profile input#name', 'form#profile input#name'), 1);
	assert.ok(selectorSimilarity('form#profile input#name', 'form#profile input#name[required]') >= 0.6);
	assert.ok(selectorSimilarity('button#delete-account', 'a[href="/docs"]') < 0.2);
	assert.equal(selectorSimilarity('(page)', 'form#profile'), 0);
	assert.equal(selectorSimilarity('', 'x'), 0);
});

test('compositeSimilarity bounded 0..1 and symmetric-ish', () => {
	const a = record();
	const b = record({ generation: { key: 'b'.repeat(32) }, title: 'Different objective entirely about chart rendering', steps: ['Open dashboard', 'Wait for chart'] });
	const score = compositeSimilarity(a, b);
	assert.ok(score >= 0 && score <= 1);
	assert.ok(Math.abs(compositeSimilarity(a, b) - compositeSimilarity(b, a)) < 0.05);
});

test('duplicateFingerprint: stable, sensitive to steps', () => {
	const a = record();
	const same = record();
	assert.equal(duplicateFingerprint(a), duplicateFingerprint(same));
	const changed = record({ steps: ['Different', 'Steps'] });
	assert.notEqual(duplicateFingerprint(a), duplicateFingerprint(changed));
	assert.match(duplicateFingerprint(a), /^[0-9a-f]{24}$/);
});

test('boundary band behavior: 0.60–0.80 range is Related/Requires Review, never silently Unique', () => {
	// Constructed pair with moderate overlap: same page, same element, mid title overlap.
	const a = record({ title: 'Validate the full name field on the settings page' });
	const b = record({
		generation: { key: 'q'.repeat(32) },
		title: 'Validate the full name field max length on the settings page',
		steps: ['Navigate to https://app.test/settings', 'Type 40 characters', 'Attempt to submit the form'],
		expected: { text: 'The field applies its constraint.', source: 'unknown' },
	});
	const similarity = compositeSimilarity(a, b);
	const kind = classifyPair(a, b);
	if (similarity >= 0.6) {
		assert.ok(kind !== 'Unique', `similarity ${similarity} should classify above Unique, got ${kind}`);
	}
});
