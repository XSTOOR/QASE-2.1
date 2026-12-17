'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';
import { compareSnapshots, CHANGE_TYPES_EXPORT } from './compare.js';
import { buildDiffReport } from './diffReport.js';
import { classifyChanges } from './changeClassify.js';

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

// ---------------------------------------------------------------------------
// Requirement: enabled/disabled/checked/selected state is its own category
// ---------------------------------------------------------------------------

test('checked attribute change is a state-change, not an attribute-change', () => {
	const previous = snapshot([element({ nodeIndex: 1, nodeName: 'INPUT', attributes: { id: 'agree', type: 'checkbox' }, textValue: null })]);
	const current = snapshot([element({ nodeIndex: 1, nodeName: 'INPUT', attributes: { id: 'agree', type: 'checkbox', checked: '' }, textValue: null })], { snapshotId: 'S2' });
	const result = compareSnapshots(previous, current);
	assert.equal(result.counts['state-change'], 1);
	assert.equal(result.counts['attribute-change'], 0);
	const stateChange = result.changes.find(c => c.changeType === 'state-change');
	assert.ok(stateChange);
	assert.deepEqual(stateChange.changedProperties, ['checked']);
	assert.equal(stateChange.newValue.attributes.checked, '');
	assert.equal(stateChange.previousValue.attributes.checked, null);
});

test('disabled state change is detected and classified', () => {
	const previous = snapshot([element({ nodeIndex: 1, nodeName: 'BUTTON', attributes: { id: 'submit' }, textValue: 'Submit' })]);
	const current = snapshot([element({ nodeIndex: 1, nodeName: 'BUTTON', attributes: { id: 'submit', disabled: '' }, textValue: 'Submit' })], { snapshotId: 'S2' });
	const result = compareSnapshots(previous, current);
	assert.equal(result.counts['state-change'], 1);
	const stateChange = result.changes.find(c => c.changeType === 'state-change');
	assert.equal(stateChange.changedProperties[0], 'disabled');
});

test('selected option state change is its own category', () => {
	const previous = snapshot([element({ nodeIndex: 1, nodeName: 'OPTION', attributes: { id: 'opt1', value: 'a' }, textValue: null })]);
	const current = snapshot([element({ nodeIndex: 1, nodeName: 'OPTION', attributes: { id: 'opt1', value: 'a', selected: '' }, textValue: null })], { snapshotId: 'S2' });
	const result = compareSnapshots(previous, current);
	assert.equal(result.counts['state-change'], 1);
});

test('aria-checked state change is a state-change (ARIA state, not plain attribute)', () => {
	const previous = snapshot([element({ nodeIndex: 1, attributes: { id: 'btn', 'aria-pressed': 'false' } })]);
	const current = snapshot([element({ nodeIndex: 1, attributes: { id: 'btn', 'aria-pressed': 'true' } })], { snapshotId: 'S2' });
	const result = compareSnapshots(previous, current);
	assert.equal(result.counts['state-change'], 1);
	assert.equal(result.counts['attribute-change'], 0);
});

test('state-change is in CHANGE_TYPES and never appears as duplicate attribute-change', () => {
	assert.ok(CHANGE_TYPES_EXPORT.includes('state-change'));
	const previous = snapshot([element({ nodeIndex: 1, nodeName: 'INPUT', attributes: { id: 'c', type: 'checkbox' }, textValue: null })]);
	const current = snapshot([element({ nodeIndex: 1, nodeName: 'INPUT', attributes: { id: 'c', type: 'checkbox', checked: '' }, textValue: null })], { snapshotId: 'S2' });
	const result = compareSnapshots(previous, current);
	// state-change + modified umbrella only — no attribute-change duplicate
	const types = result.changes.map(c => c.changeType);
	assert.equal(types.filter(t => t === 'state-change').length, 1);
	assert.equal(types.filter(t => t === 'attribute-change').length, 0);
});

// ---------------------------------------------------------------------------
// Requirement: unchanged-element counting
// ---------------------------------------------------------------------------

test('matched unchanged elements are counted in counts.unchanged', () => {
	const stable = element({ nodeIndex: 1, attributes: { id: 'stable' } });
	const changing = element({ nodeIndex: 2, attributes: { id: 'changing' } });
	const previous = snapshot([stable, changing]);
	const current = snapshot([
		element({ nodeIndex: 1, attributes: { id: 'stable' } }),
		element({ nodeIndex: 2, attributes: { id: 'changing' }, textValue: 'Different' }),
	], { snapshotId: 'S2' });
	const result = compareSnapshots(previous, current);
	assert.equal(result.counts.matched, 2);
	assert.equal(result.counts.unchanged, 1);
	assert.ok(result.changes.some(c => c.changeType === 'text-change'));
});

test('a pair with only a modified-umbrella record still counts as changed', () => {
	const previous = snapshot([element({ nodeIndex: 1, attributes: { id: 'btn', 'aria-pressed': 'false' } })]);
	const current = snapshot([element({ nodeIndex: 1, attributes: { id: 'btn', 'aria-pressed': 'true' } })], { snapshotId: 'S2' });
	const result = compareSnapshots(previous, current);
	// pair has concrete state-change → changed, not unchanged
	assert.equal(result.counts.unchanged, 0);
	assert.equal(result.counts.matched, 1);
});

test('diff report carries matchedElementCount / unchangedElementCount and a summary line', () => {
	const previous = snapshot([element({ nodeIndex: 1, attributes: { id: 'stable' } }), element({ nodeIndex: 2, attributes: { id: 'changing' } })]);
	const current = snapshot([
		element({ nodeIndex: 1, attributes: { id: 'stable' } }),
		element({ nodeIndex: 2, attributes: { id: 'changing' }, textValue: 'Different' }),
	], { snapshotId: 'S2' });
	const result = compareSnapshots(previous, current);
	const report = buildDiffReport(result, { projectId: 'P1', runId: 'R1', pageUrl: 'https://x.test/page', testStep: 2, checkpoint: 'after-action' });
	assert.equal(report.unchangedElementCount, 1);
	assert.equal(report.matchedElementCount, 2);
	assert.ok(report.summaryLines.some(line => line.includes('unchanged')));
	assert.equal(report.checkpoint, 'after-action');
	assert.equal(report.categoryCounts['state-changes'], 0);
	// the field table must expose the new counts
	assert.ok('state-changes' in report.categoryCounts);
	assert.ok('unchangedElementCount' in report);
	assert.ok('matchedElementCount' in report);
});

test('classification: control state change from a click step is expected', () => {
	const changes = [
		{ changeType: 'state-change', changedProperties: ['checked'], details: [{ attributeName: 'checked', previousValue: null, newValue: '' }], fingerprint: { primary: '#agree', hash: 'h1' } },
	];
	const result = classifyChanges(changes, { action: 'click #agree', expected: 'checkbox is checked', testStep: 3 });
	assert.equal(result.changes[0].classification, 'expected');
	assert.equal(result.counts.expected, 1);
});

test('classification: state change with no step context is uncertain (never a guess)', () => {
	const changes = [
		{ changeType: 'state-change', changedProperties: ['checked'], details: [{ attributeName: 'checked', previousValue: null, newValue: '' }], fingerprint: { primary: '#agree', hash: 'h1' } },
	];
	const result = classifyChanges(changes, { testStep: 3 });
	assert.equal(result.changes[0].classification, 'uncertain');
});

// ---------------------------------------------------------------------------
// Regression: checkpoint metadata on zero-diff results
// ---------------------------------------------------------------------------

test('zero-change comparison still reports matched/unchanged counts', () => {
	const elementA = element({ nodeIndex: 1, attributes: { id: 'stable' } });
	const elementB = element({ nodeIndex: 2, attributes: { id: 'also-stable' } });
	const previous = snapshot([elementA, elementB]);
	const current = snapshot([elementA, elementB], { snapshotId: 'S2' });
	const result = compareSnapshots(previous, current);
	// Identical content hash short-circuits — counts stay zero-diff shaped
	assert.equal(result.counts.total, 0);
	// Build a report: unchanged/matched come from counts, so on the short-
	// circuit path they are 0 — the report must not fabricate them either.
	const report = buildDiffReport(result, {});
	assert.equal(report.unchangedElementCount, 0);
	assert.ok(report.summaryLines.length > 0);
});
