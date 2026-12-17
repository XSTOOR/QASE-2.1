/**
 * Phase 11 (#22677): presentation logic for AI-generated DOM test cases.
 * Pure-function tests over the persisted generation shapes (fallback path,
 * LLM path, demoted expectations, High/Destructive risk, duplicates).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	CATEGORY_LABELS, ALL_CATEGORIES,
	reviewStatusChip, confidenceLine, caseWarnings,
	approveAction, reviewPayload, generationRequest, generationSummary,
	stagedReviewChip, stagedBatchSummary, stagedReviewPayload, saveBatchAction,
	filterStagedItems,
} from './domGenView.js';

const baseGen = (overrides = {}) => ({
	reviewStatus: 'Pending Review',
	expectationSource: 'observed',
	version: 1,
	confidence: { class: 'Medium', score: 0.71, rationale: ['Expectation source "observed" (weight 0.80 of 0.30).'] },
	risk: { level: 'Low', requiresApproval: false },
	...overrides,
});
const baseCase = (genOverrides = {}) => ({
	caseNumber: 'TC-0100',
	title: 'Full name field accepts exactly 40 characters',
	expected: 'The input accepts 40 characters.',
	generation: baseGen(genOverrides),
});

test('CATEGORY_LABELS covers exactly the 11 approved categories', () => {
	assert.equal(ALL_CATEGORIES.length, 11);
	assert.deepEqual(ALL_CATEGORIES, ['functional','positive','negative','boundary','form-validation','navigation','accessibility','responsive','dynamic-dom','regression','safari-compat']);
	assert.equal(CATEGORY_LABELS['form-validation'], 'Form validation');
	assert.equal(CATEGORY_LABELS['safari-compat'], 'Safari compat');
});

test('reviewStatusChip: states and honest tones', () => {
	assert.deepEqual(reviewStatusChip({}), { label: 'Manual', tone: 'neutral' });
	assert.deepEqual(reviewStatusChip(baseCase({ reviewStatus: 'Ready for Execution' })), { label: 'Ready for execution', tone: 'ready' });
	assert.equal(reviewStatusChip(baseCase({ reviewStatus: 'Rejected' })).label, 'Rejected');
	assert.equal(reviewStatusChip(baseCase({ reviewStatus: 'Modified' })).label, 'Modified — needs re-review');
	assert.deepEqual(reviewStatusChip(baseCase()), { label: 'Pending review', tone: 'neutral' });
	assert.equal(reviewStatusChip(baseCase({ reviewForced: true })).tone, 'warning');
	assert.equal(reviewStatusChip(baseCase({ expectationDemoted: true })).label, 'Needs review — evidence unresolved');
});

test('confidenceLine renders class + score from the pipeline fields, empty when absent', () => {
	assert.equal(confidenceLine(baseCase()), 'Medium confidence (0.71)');
	assert.equal(confidenceLine(baseCase({ confidence: { class: 'High', score: 0.9234 } })), 'High confidence (0.92)');
	assert.equal(confidenceLine({}), '');
	assert.equal(confidenceLine({ generation: {} }), '');
});

test('caseWarnings: demoted expectations, duplicates, confidence, risk, reviewForced', () => {
	assert.deepEqual(caseWarnings({}), []);
	assert.deepEqual(caseWarnings(baseCase()), []);
	// Demoted expectation.
	assert.ok(caseWarnings(baseCase({ expectationDemoted: true }))[0].includes('demoted to unknown'));
	// Likely duplicate.
	const likely = caseWarnings(baseCase({ duplicate: { kind: 'Likely Duplicate', matches: ['TC-0042'] } }));
	assert.equal(likely.length, 1);
	assert.ok(likely[0].includes('Likely duplicate of TC-0042'));
	// Requires Review duplicate band.
	assert.ok(caseWarnings(baseCase({ duplicate: { kind: 'Requires Review', matches: ['TC-0007'] } }))[0].includes('Possible duplicate'));
	// Low confidence.
	assert.ok(caseWarnings(baseCase({ confidence: { class: 'Low', score: 0.42 } }))[0].includes('Low/insufficient evidence confidence'));
	// Destructive risk.
	const destructive = caseWarnings(baseCase({ risk: { level: 'Destructive', requiresApproval: true } }));
	assert.ok(destructive[0].includes('Destructive risk'));
	// reviewForced alone.
	assert.ok(caseWarnings(baseCase({ reviewForced: true, confidence: { class: 'Medium', score: 0.6 } }))[0].includes('Review is mandatory'));
});

test('approveAction mirrors the server contract', () => {
	// plain case: enabled, no ack needed, empty payload
	assert.deepEqual(approveAction(baseCase()), { enabled: true, needsRiskAck: false, payload: {}, reason: '' });
	// manual (no generation): enabled
	assert.equal(approveAction({}).enabled, true);
	// demoted expectation: disabled with reason
	const demoted = approveAction(baseCase({ expectationDemoted: true }));
	assert.equal(demoted.enabled, false);
	assert.equal(demoted.needsRiskAck, false);
	assert.ok(demoted.reason.includes('demoted'));
	// High risk: needs ack
	const high = approveAction(baseCase({ risk: { level: 'High', requiresApproval: true } }));
	assert.equal(high.enabled, true);
	assert.equal(high.needsRiskAck, true);
	// requiresApproval without level
	assert.equal(approveAction(baseCase({ risk: { level: 'Medium', requiresApproval: true } })).needsRiskAck, true);
	// Low risk: no ack
	assert.equal(approveAction(baseCase({ risk: { level: 'Low', requiresApproval: false } })).needsRiskAck, false);
});

test('reviewPayload: riskApproval only for acknowledged High/Destructive approvals', () => {
	const plain = baseCase();
	assert.deepEqual(reviewPayload(plain, 'approve', false), { decision: 'approve', version: 1 });
	assert.deepEqual(reviewPayload(plain, 'reject', true), { decision: 'reject', version: 1 });
	const risky = baseCase({ risk: { level: 'Destructive', requiresApproval: true } });
	assert.deepEqual(reviewPayload(risky, 'approve', false), { decision: 'approve', version: 1 });
	assert.deepEqual(reviewPayload(risky, 'approve', true), { decision: 'approve', version: 1, riskApproval: true });
});

test('generationRequest: categories whitelist, empty selection → null', () => {
	assert.deepEqual(generationRequest('run-9', ['functional', 'boundary']), { mode: 'dom', runId: 'run-9', categories: ['functional', 'boundary'] });
	assert.equal(generationRequest('run-9', []), null);
	assert.equal(generationRequest('run-9', null), null);
	// unknown categories are dropped, never silently passed through
	assert.deepEqual(generationRequest('run-9', ['functional', 'cosmic']), { mode: 'dom', runId: 'run-9', categories: ['functional'] });
	// all-dropped selection is null too
	assert.equal(generationRequest('run-9', ['cosmic']), null);
});

test('generationSummary: honest result line', () => {
	assert.equal(generationSummary(null), '');
	assert.equal(generationSummary({ status: 'completed', count: 3, path: 'llm', duplicates: [] }), '3 cases created · via model');
	assert.equal(generationSummary({ status: 'failed', count: 0, path: 'fallback' }), 'Generation failed · via evidence fallback');
	assert.equal(generationSummary({ status: 'skipped', created: [] }), 'Nothing generated');
	assert.equal(generationSummary({ status: 'partially completed', count: 2, duplicates: [{}, {}] }), '2 cases created · 2 duplicate findings');
	assert.equal(generationSummary({ status: 'completed', count: 1, path: 'llm' }), '1 case created · via model');
});

// ---------------------------------------------------------------------------
// Phase 11 Safari (#23426): staged preview surface
// ---------------------------------------------------------------------------
test('stagedReviewChip: unified review ladder labels and tones', () => {
	assert.equal(stagedReviewChip({ reviewStatus: 'pending_review' }).label, 'Pending review');
	assert.equal(stagedReviewChip({ reviewStatus: 'approved' }).tone, 'ready');
	assert.equal(stagedReviewChip({ reviewStatus: 'duplicate_detected' }).label, 'Duplicate detected');
	assert.equal(stagedReviewChip({ reviewStatus: 'saved_to_qase' }).tone, 'ready');
	// unknown statuses pass through, never fabricated
	assert.deepEqual(stagedReviewChip({ reviewStatus: 'weird' }), { label: 'weird', tone: 'neutral' });
	assert.deepEqual(stagedReviewChip({}), { label: 'Pending review', tone: 'neutral' });
});

test('stagedBatchSummary: counts, dupes, saved, awaiting-review', () => {
	assert.equal(stagedBatchSummary(null), '');
	assert.equal(stagedBatchSummary({ counts: { total: 5, pending: 5 } }), '5 staged cases · awaiting review');
	assert.equal(stagedBatchSummary({ counts: { total: 4, approved: 2, rejected: 1, duplicates: 1 } }), '4 staged cases · 2 approved · 1 rejected · 1 duplicate');
	assert.equal(stagedBatchSummary({ counts: { total: 2, approved: 2 }, saved: true }), '2 staged cases · 2 approved · saved');
	assert.equal(stagedBatchSummary({ counts: { total: 1, pending: 1, approved: 0 } }), '1 staged case · awaiting review');
});

test('stagedReviewPayload: batchId + index + decision + bounded edits', () => {
	assert.deepEqual(stagedReviewPayload('batch-1', 3, 'approved'), { batchId: 'batch-1', index: 3, body: { decision: 'approved' } });
	const withEdits = stagedReviewPayload('batch-1', 3, 'needs_modification', { title: 'Fixed title' });
	assert.deepEqual(withEdits.body.edits, { title: 'Fixed title' });
});

test('saveBatchAction: needs at least one approved item, saved state closes it', () => {
	assert.deepEqual(saveBatchAction(null), { enabled: false, label: 'Saved', note: '' });
	assert.equal(saveBatchAction({ counts: { approved: 0, total: 3 } }).enabled, false);
	assert.ok(saveBatchAction({ counts: { approved: 0, total: 3 } }).note.includes('Approve at least one'));
	assert.equal(saveBatchAction({ counts: { approved: 2 } }).enabled, true);
	assert.equal(saveBatchAction({ counts: { approved: 2 } }).label, 'Save 2 approved cases');
	assert.equal(saveBatchAction({ counts: { approved: 1 } }).label, 'Save 1 approved case');
	assert.equal(saveBatchAction({ saved: true, counts: { approved: 3 } }).enabled, false);
});

test('filterStagedItems: category and status filters', () => {
	const items = [
		{ record: { category: 'functional' }, reviewStatus: 'pending_review' },
		{ record: { category: 'safari-compat' }, reviewStatus: 'approved' },
		{ record: { category: 'functional' }, reviewStatus: 'approved' },
	];
	assert.equal(filterStagedItems(items, {}).length, 3);
	assert.equal(filterStagedItems(items, { category: 'functional' }).length, 2);
	assert.equal(filterStagedItems(items, { category: 'safari-compat' }).length, 1);
	assert.equal(filterStagedItems(items, { status: 'approved' }).length, 2);
	assert.equal(filterStagedItems(items, { category: 'functional', status: 'approved' }).length, 1);
	assert.equal(filterStagedItems(items).length, 3);
	assert.equal(filterStagedItems(null, {}).length, 0);
});
