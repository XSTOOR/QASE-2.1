/**
 * Phase 11 Edge (#24933) · edgeTestGenView tests (pure logic, node:test).
 *
 * Covers: preview-card field completeness (title, browser, URL, category,
 * priority, preconditions, steps, test data, expected, DOM element,
 * selector, evidence, confidence + explanation, duplicate, review status);
 * action gating (no auto-approve of low confidence/duplicates; regenerate
 * only for rejected/stale/invalid; compare only with matches); bulk action
 * gating; job-state taxonomy chips; Edge category labels (3 new on top of
 * the shared 11); generation-request validation; execution NEVER mixed with
 * generation.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
	EDGE_CATEGORY_LABELS, EDGE_ALL_CATEGORIES, browserLabel, previewCard,
	caseActions, bulkActions, jobStateChip, edgeGenerationRequest, executionSummary,
} from './edgeTestGenView.js';

function stagedItem(overrides = {}) {
	return {
		index: 0,
		record: {
			title: 'Email field accepts input',
			targetPage: 'https://app.example.test/login',
			category: 'form-validation',
			priority: 'medium',
			preconditions: ['The login page is loaded.'],
			steps: ['Navigate to https://app.example.test/login', 'Enter a value into #email', 'Submit the form'],
			testData: 'user@example.test',
			expected: { text: 'The field accepts the input.', source: 'observed', evidenceRefs: ['0.edge-run.1'] },
			browserScope: 'edge',
		},
		meta: {
			elementId: 'e1', selector: '#email', fingerprint: 'fp-1',
			evidenceRefs: ['0.edge-run.1'], sourcePhase: 'edge-dom-03',
			confidence: { level: 'high', explanation: 'Element resolved with observed evidence.' },
			validation: { status: 'validated', issues: [] },
			duplicate: null,
		},
		reviewStatus: 'pending_review',
		...overrides,
	};
}

test('EDGE_CATEGORY_LABELS: 11 shared + 3 Edge additions', () => {
	assert.equal(Object.keys(EDGE_CATEGORY_LABELS).length, 14);
	assert.equal(EDGE_CATEGORY_LABELS['network-runtime'], 'Network / runtime');
	assert.equal(EDGE_CATEGORY_LABELS['edge-compat'], 'Edge compatibility');
	assert.equal(EDGE_CATEGORY_LABELS['high-risk-workflow'], 'High-risk workflow');
	// Shared labels unchanged (Chrome/Safari regression).
	assert.equal(EDGE_CATEGORY_LABELS['form-validation'], 'Form validation');
	assert.equal(EDGE_CATEGORY_LABELS['safari-compat'], 'Safari compat');
	assert.equal(EDGE_ALL_CATEGORIES.length, 14);
});

test('browserLabel: Edge track cases show Microsoft Edge; others unchanged', () => {
	assert.equal(browserLabel({ browserScope: 'edge' }), 'Microsoft Edge');
	assert.equal(browserLabel({ record: { browserScope: 'webkit' } }), 'Safari');
	assert.equal(browserLabel({ record: { browserScope: 'chromium' } }), 'Chrome/Chromium');
	assert.equal(browserLabel({ browserScope: null }), 'Browser-agnostic');
});

test('previewCard: all §9 fields derived, nothing invented', () => {
	const card = previewCard(stagedItem());
	assert.equal(card.title, 'Email field accepts input');
	assert.equal(card.browser, 'Microsoft Edge');
	assert.equal(card.url, 'https://app.example.test/login');
	assert.equal(card.category, 'form-validation');
	assert.equal(card.priority, 'medium');
	assert.equal(card.preconditions.length, 1);
	assert.equal(card.steps.length, 3);
	assert.equal(card.testData, 'user@example.test');
	assert.equal(card.expected.source, 'observed');
	assert.equal(card.domElement.elementId, 'e1');
	assert.equal(card.domElement.selector, '#email');
	assert.equal(card.evidence.evidenceRefs.length, 1);
	assert.equal(card.confidence.level, 'high');
	assert.equal(card.reviewStatus, 'pending_review');
	// Missing meta fields surface as explicit nulls.
	const bare = previewCard({ index: 1, record: { title: 'Bare' }, meta: {} });
	assert.equal(bare.domElement.elementId, null);
	assert.equal(bare.confidence.level, null);
	assert.equal(bare.evidence.evidenceRefs.length, 0);
});

test('caseActions: normal validated case → approve enabled', () => {
	const actions = caseActions(stagedItem());
	const approve = actions.find(a => a.decision === 'approved');
	assert.equal(approve.enabled, true);
	assert.equal(approve.reason, '');
	assert.ok(actions.find(a => a.action === 'viewElement').enabled);
	assert.equal(actions.find(a => a.action === 'regenerate').enabled, false);
	assert.equal(actions.find(a => a.action === 'compare').enabled, false);
});

test('caseActions: low confidence is NEVER auto-approvable', () => {
	const actions = caseActions(stagedItem({ meta: { confidence: { level: 'low' } } }));
	const approve = actions.find(a => a.decision === 'approved');
	assert.equal(approve.enabled, false);
	assert.match(approve.reason, /Low confidence/);
});

test('caseActions: invalid validation is never approvable', () => {
	const actions = caseActions(stagedItem({ meta: { validation: { status: 'invalid' } } }));
	assert.equal(actions.find(a => a.decision === 'approved').enabled, false);
	assert.ok(actions.find(a => a.action === 'regenerate').enabled);
});

test('caseActions: duplicate_detected cannot be approved or edited', () => {
	const actions = caseActions(stagedItem({ reviewStatus: 'duplicate_detected' }));
	const approve = actions.find(a => a.decision === 'approved');
	assert.equal(approve.enabled, false);
	assert.match(approve.reason, /existing case stands/);
	assert.equal(actions.find(a => a.action === 'edit').enabled, false);
});

test('caseActions: regenerate enabled for rejected and stale cases only', () => {
	assert.ok(caseActions(stagedItem({ reviewStatus: 'rejected' })).find(a => a.action === 'regenerate').enabled);
	assert.ok(caseActions(stagedItem({ meta: { validation: { status: 'dom_reference_changed' } } })).find(a => a.action === 'regenerate').enabled);
	assert.equal(caseActions(stagedItem({ reviewStatus: 'approved' })).find(a => a.action === 'regenerate').enabled, false);
});

test('caseActions: compare enabled only with duplicate matches', () => {
	const withMatch = caseActions(stagedItem({ meta: { duplicate: { kind: 'Likely Duplicate', matches: ['TC-0042'] } } }));
	assert.equal(withMatch.find(a => a.action === 'compare').enabled, true);
	assert.equal(withMatch.find(a => a.action === 'compare').reason, '');
	assert.equal(caseActions(stagedItem()).find(a => a.action === 'compare').enabled, false);
});

test('bulkActions: approve excluded for duplicates/low confidence; save gated on approved', () => {
	const batch = {
		saved: false,
		items: [
			stagedItem({ index: 0 }),
			stagedItem({ index: 1, reviewStatus: 'duplicate_detected' }),
			stagedItem({ index: 2, meta: { confidence: { level: 'low' } } }),
			stagedItem({ index: 3, reviewStatus: 'approved' }),
		],
	};
	const actions = bulkActions(batch);
	assert.equal(actions.bulkApprove.enabled, true); // index 0 approvable
	assert.equal(actions.bulkReject.enabled, true);
	assert.equal(actions.save.enabled, true);
	const empty = bulkActions({ saved: false, items: [stagedItem({ index: 0, reviewStatus: 'duplicate_detected' })] });
	assert.equal(empty.bulkApprove.enabled, false);
	assert.equal(empty.save.enabled, false);
	const saved = bulkActions({ saved: true, items: [] });
	assert.equal(saved.bulkApprove.enabled, false);
	assert.equal(saved.save.enabled, false);
});

test('jobStateChip: full §14 taxonomy, distinct from execution', () => {
	assert.equal(jobStateChip('awaiting-qa-review').label, 'Awaiting QA review');
	assert.equal(jobStateChip('partially-completed').label, 'Partially completed');
	assert.equal(jobStateChip('checking-duplicates').label, 'Checking duplicates');
	assert.equal(jobStateChip('generating-tests').tone, 'progress');
	assert.deepEqual(jobStateChip('bogus'), { label: 'bogus', tone: 'neutral' });
});

test('edgeGenerationRequest: valid categories + track edge + preview', () => {
	const request = edgeGenerationRequest('run-1', ['form-validation', 'edge-compat', 'nonsense']);
	assert.deepEqual(request, { mode: 'dom', track: 'edge', runId: 'run-1', categories: ['form-validation', 'edge-compat'], preview: true });
	assert.equal(edgeGenerationRequest('run-1', ['nonsense']), null);
	assert.equal(edgeGenerationRequest('run-1', []), null);
	const noPreview = edgeGenerationRequest('run-1', ['functional'], { preview: false });
	assert.equal(noPreview.preview, false);
});

test('executionSummary: generation and execution NEVER merged', () => {
	const summary = executionSummary({ generationStatus: 'generated', status: 'passed' });
	assert.equal(summary.generationStatus, 'generated');
	assert.equal(summary.executionStatus, 'passed');
	assert.equal(summary.passed, true);
	assert.match(summary.summary, /generated · executed: passed/);
	// Not executed yet → honest null, never a fake "passed".
	const pending = executionSummary({ generationStatus: 'generated' });
	assert.equal(pending.executionStatus, 'not executed');
	assert.equal(pending.passed, false);
	assert.equal(executionSummary(null), null);
});
