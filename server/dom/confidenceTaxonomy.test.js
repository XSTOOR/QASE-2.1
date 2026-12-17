'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';
import { compareSnapshots } from './compare.js';
import { buildDiffReport } from './diffReport.js';
import { classifyChanges } from './changeClassify.js';
import { MATCH_CONFIDENCE, CONFIDENCE_CRITERIA } from './compare.js';

// Phase 05.2 — the five-tier matching confidence taxonomy
// (high/medium/low/no-match/ambiguous), documented criteria, and ambiguity
// carried through to the diff report.

function snapshot(documents, snapshotId) {
	return { snapshotId, documents: documents.map(withElements => ({ frameId: 'main', documentURL: 'https://x.test/page', ...withElements })) };
}

function element(overrides = {}) {
	return { nodeIndex: 0, parentIndex: -1, nodeName: 'BUTTON', nodeType: 1, attributes: { id: 'btn' }, textValue: 'Submit', bounds: { x: 0, y: 0, width: 10, height: 10 }, styles: { display: 'block' }, ...overrides };
}

test('MATCH_CONFIDENCE exports the five tiers including ambiguous and no-match', () => {
	assert.deepEqual([...MATCH_CONFIDENCE], ['high', 'medium', 'low', 'no-match', 'ambiguous']);
});

test('CONFIDENCE_CRITERIA documents every tier with a non-empty criterion', () => {
	for (const tier of MATCH_CONFIDENCE) {
		assert.ok(String(CONFIDENCE_CRITERIA[tier] ?? '').length > 20, `tier ${tier} needs documented criteria`);
	}
});

test('added and removed changes carry matchConfidence no-match', () => {
	const previous = snapshot([{ elements: [element({ nodeIndex: 0, attributes: { id: 'gone' }, textValue: 'Gone' })] }], 'prev.1');
	const current = snapshot([{ elements: [element({ nodeIndex: 0, attributes: { id: 'new' }, textValue: 'New' })] }], 'cur.2');
	const result = compareSnapshots(previous, current);
	assert.equal(result.status, 'completed');
	const added = result.changes.find(c => c.changeType === 'added');
	const removed = result.changes.find(c => c.changeType === 'removed');
	assert.equal(added.matchConfidence, 'no-match');
	assert.equal(removed.matchConfidence, 'no-match');
});

test('duplicate ids produce ambiguous entries with per-entry confidence and reasons', () => {
	// Duplicate id on the CURRENT side: the matcher sees two candidates with
	// the same secondary identity and refuses to pick — honest ambiguity.
	const previous = snapshot([{
		elements: [
			element({ nodeIndex: 0, parentIndex: -1, attributes: { 'data-testid': 'dup-key' }, textValue: 'A', nodeType: 1 }),
		],
	}], 'prev.1');
	const current = snapshot([{
		elements: [
			element({ nodeIndex: 0, parentIndex: -1, attributes: { 'data-testid': 'dup-key' }, textValue: 'A' }),
			element({ nodeIndex: 1, parentIndex: -1, attributes: { 'data-testid': 'dup-key' }, textValue: 'A' }),
		],
	}], 'cur.2');
	const result = compareSnapshots(previous, current);
	assert.equal(result.status, 'completed');
	assert.ok(result.ambiguous.length >= 1, 'expected at least one ambiguous entry');
	const entry = result.ambiguous[0];
	assert.equal(entry.confidence, 'ambiguous');
	assert.ok(String(entry.reason ?? '').length > 0, 'ambiguous entries carry a reason');
	assert.ok(entry.candidateCount >= 1);
});

test('ambiguous entries never appear as confirmed changes in the diff report', () => {
	const previous = snapshot([{
		elements: [
			element({ nodeIndex: 0, parentIndex: -1, attributes: { id: 'dup' }, textValue: 'A' }),
			element({ nodeIndex: 1, parentIndex: -1, attributes: { id: 'dup' }, textValue: 'B' }),
		],
	}], 'prev.1');
	const current = snapshot([{
		elements: [
			element({ nodeIndex: 0, parentIndex: -1, attributes: { id: 'dup' }, textValue: 'A' }),
		],
	}], 'cur.2');
	const comparison = compareSnapshots(previous, current);
	const classification = classifyChanges(comparison.changes, {});
	const report = buildDiffReport({ ...comparison, classification }, { projectId: 'P1', runId: 'R1', pageUrl: 'https://x.test/page' });
	// The report carries the ambiguous section, clearly separated.
	assert.equal(report.ambiguousMatchCount, comparison.ambiguous.length);
	assert.ok(Array.isArray(report.ambiguousMatches));
	assert.equal(report.ambiguousMatches.length, comparison.ambiguous.length);
	// Confirmed changes never include an ambiguous matchConfidence.
	for (const change of report.changes) {
		assert.notEqual(change.matchConfidence, 'ambiguous', 'ambiguous matches must never be confirmed changes');
	}
});

test('diff report carries ambiguousMatchCount and skippedContextCount fields', () => {
	const comparison = compareSnapshots(snapshot([{ elements: [element()] }], 'p.1'), snapshot([{ elements: [element()] }], 'c.1'));
	const report = buildDiffReport(comparison, { projectId: 'P1', runId: 'R1', pageUrl: 'u' });
	assert.equal(report.ambiguousMatchCount, 0);
	assert.equal(report.skippedContextCount, 0);
	assert.ok(Array.isArray(report.ambiguousMatches));
});

test('diff report surfaces skipped context count from snapshot metadata', () => {
	const comparison = compareSnapshots(snapshot([{ elements: [element()] }], 'p.1'), snapshot([{ elements: [element()] }], 'c.1'));
	const report = buildDiffReport({ ...comparison, skippedContextCount: 2 }, { projectId: 'P1', runId: 'R1', pageUrl: 'u' });
	assert.equal(report.skippedContextCount, 2);
});

test('ambiguous-classified changes are never promoted to confirmed', () => {
	const change = { changeType: 'text-change', matchConfidence: 'ambiguous', changedProperties: ['text'], previousValue: 'a', newValue: 'b' };
	const classification = classifyChanges([change], { action: null, expected: null });
	assert.equal(classification.changes[0].classification, 'uncertain');
	assert.notEqual(classification.changes[0].classification, 'expected');
	assert.notEqual(classification.changes[0].classification, 'unexpected');
});

test('low-confidence matches classify as uncertain when no rule fires (no silent promotion)', () => {
	const change = { changeType: 'text-change', matchConfidence: 'low', changedProperties: ['text'], previousValue: 'a', newValue: 'b' };
	const classification = classifyChanges([change], {});
	assert.equal(classification.changes[0].classification, 'uncertain');
});

test('matched pair changes carry their fingerprint confidence (high/medium/low)', () => {
	const previous = snapshot([{ elements: [element({ nodeIndex: 0, attributes: { id: 'btn' }, textValue: 'Go' })] }], 'p.1');
	const current = snapshot([{ elements: [element({ nodeIndex: 0, attributes: { id: 'btn' }, textValue: 'Go now' })] }], 'c.1');
	const result = compareSnapshots(previous, current);
	const textChange = result.changes.find(c => c.changeType === 'text-change');
	assert.equal(textChange.matchConfidence, 'high'); // unique id → high
});
