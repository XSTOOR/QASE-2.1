import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

/**
 * Phase 11 Edge (#24933): the EDGE review surface wiring tests.
 *
 * The dialog code uses document.createElement, so these tests exercise the
 * pure decision helpers (edgeTestGenView.js) against the exact server
 * batchView shape with scope.track 'edge', plus structural checks that the
 * Edge renderer branches on the batch scope, routes every decision through
 * the SHARED review routes, and renders the §9 fields from previewCard.
 */

import * as edgeGen from './edgeTestGenView.js';

const EDGE_BATCH_VIEW = {
	batchId: 'batch-edge-1',
	runId: 'run-edge',
	saved: false,
	workflowRisk: null,
	scope: { track: 'edge', jobId: 'job-1' },
	counts: { total: 3, pending: 2, approved: 1, rejected: 0, duplicates: 0 },
	items: [
		{ index: 0, reviewStatus: 'pending_review', reviewer: null, reviewedAt: null,
			record: { title: 'Email field rejects malformed input', category: 'form-validation', browserScope: 'edge', priority: 'medium',
				targetPage: 'https://app.example.test/login', steps: ['Open login', 'Enter malformed email'], expected: { text: 'Error shown', source: 'ai_inferred' } },
			meta: { elementId: 'e1', selector: 'input[type="email"]', generation: { promptVersion: '1.0.0', path: 'fallback' } }, edit: null },
		{ index: 1, reviewStatus: 'pending_review', reviewer: null, reviewedAt: null,
			record: { title: 'Low confidence case', category: 'edge-compat', browserScope: 'edge', priority: 'low', steps: ['Step'], expected: { text: 'x', source: 'ai_inferred' } },
			meta: { confidence: { level: 'low', explanation: 'no Edge execution evidence' }, elementId: 'e2', selector: 'button' }, edit: null },
		{ index: 2, reviewStatus: 'duplicate_detected', reviewer: null, reviewedAt: null,
			record: { title: 'Existing case copy', category: 'functional', steps: ['Step'], expected: { text: 'y', source: 'observed' } },
			meta: { duplicate: { kind: 'Exact Duplicate', matches: ['TC-9001'], similarity: 1 } }, edit: null },
	],
};

test('previewCard derives the full §9 field set for an Edge item — nothing invented', () => {
	const card = edgeGen.previewCard(EDGE_BATCH_VIEW.items[0]);
	assert.equal(card.title, 'Email field rejects malformed input');
	assert.equal(card.browser, 'Microsoft Edge');
	assert.equal(card.category, 'form-validation');
	assert.equal(card.url, 'https://app.example.test/login');
	assert.deepEqual(card.steps, ['Open login', 'Enter malformed email']);
	assert.deepEqual(card.domElement, { elementId: 'e1', selector: 'input[type="email"]', fingerprint: null });
	assert.equal(card.reviewStatus, 'pending_review');
});

test('caseActions: low confidence and exact duplicates are never approvable', () => {
	const low = edgeGen.caseActions(EDGE_BATCH_VIEW.items[1]).find(a => a.action === 'review' && a.decision === 'approved');
	assert.equal(low.enabled, false);
	assert.match(low.reason, /low confidence/i);
	const dup = edgeGen.caseActions(EDGE_BATCH_VIEW.items[2]).find(a => a.action === 'review' && a.decision === 'approved');
	assert.equal(dup.enabled, false);
	// Duplicates are read-only: no edit either.
	const dupEdit = edgeGen.caseActions(EDGE_BATCH_VIEW.items[2]).find(a => a.action === 'edit');
	assert.equal(dupEdit.enabled, false);
	// Compare IS offered for the duplicate (matches exist).
	const dupCompare = edgeGen.caseActions(EDGE_BATCH_VIEW.items[2]).find(a => a.action === 'compare');
	assert.equal(dupCompare.enabled, true);
});

test('bulkActions: bulk approve excludes low-confidence/duplicate items; save needs approved', () => {
	// Item 0 approvable (pending, no blockers) → bulkApprove enabled.
	const bulk = edgeGen.bulkActions(EDGE_BATCH_VIEW);
	assert.equal(bulk.bulkApprove.enabled, true);
	// Save needs an item with reviewStatus 'approved' (none in the fixture —
	// counts say 1 but no ITEM is approved; the gate reads items, honestly).
	assert.equal(bulk.save.enabled, false);
	assert.match(bulk.save.reason, /Approve at least one/i);
	const withApproved = edgeGen.bulkActions({ ...EDGE_BATCH_VIEW,
		items: [{ ...EDGE_BATCH_VIEW.items[0], reviewStatus: 'approved' }, ...EDGE_BATCH_VIEW.items.slice(1)] });
	assert.equal(withApproved.save.enabled, true);
	const allBad = edgeGen.bulkActions({ ...EDGE_BATCH_VIEW, items: EDGE_BATCH_VIEW.items.slice(1, 3), counts: { total: 2, pending: 2, approved: 0, rejected: 0, duplicates: 1 } });
	assert.equal(allBad.bulkApprove.enabled, false);
	assert.equal(allBad.save.enabled, false);
});

test('dialog wiring: the Edge renderer branches on scope.track === "edge"', () => {
	const source = readFileSync(new URL('./testCaseView.js', import.meta.url), 'utf8');
	assert.match(source, /scope\?\.track === 'edge'/);
	assert.match(source, /renderEdgeReviewSurface/);
	assert.match(source, /buildEdgeReviewRow/);
	// The Edge rows render from previewCard + caseActions + bulkActions.
	assert.match(source, /edgeGen\.previewCard\(item\)/);
	assert.match(source, /edgeGen\.caseActions\(item\)/);
	assert.match(source, /edgeGen\.bulkActions\(currentBatch\)/);
});

test('dialog wiring: Edge decisions go through the SHARED review routes (no second API)', () => {
	const source = readFileSync(new URL('./testCaseView.js', import.meta.url), 'utf8');
	// The Edge row handlers call the same postReview/postBulkReview functions.
	assert.match(source, /postReview\(item\.index, action\.decision === 'approved' \? 'approve' : 'reject'\)/);
	assert.match(source, /postReview\(item\.index, 'needs_modification'\)/);
	// Regenerate uses the standard generate endpoint scoped to one category.
	assert.match(source, /regenerateEdgeCase/);
	assert.match(source, /edgeGenerationRequest\(runId2, \[category\]/);
});

test('dialog wiring: dashboard card + report download are wired after Edge generation', () => {
	const source = readFileSync(new URL('./testCaseView.js', import.meta.url), 'utf8');
	assert.match(source, /appendEdgeGenerationMeta/);
	assert.match(source, /computeEdgeTestGenDashboard/);
	assert.match(source, /appendEdgeTestGenDashboardCard/);
	assert.match(source, /\/test-cases\/generate\/edge\/report/);
});

test('dialog wiring: the shared/Safari renderer is untouched (used for every non-edge scope)', () => {
	const source = readFileSync(new URL('./testCaseView.js', import.meta.url), 'utf8');
	// The Edge branch is additive: the shared path renders when not edge.
	assert.match(source, /if \(isEdgeBatch\(\)\) \{ renderEdgeReviewSurface\(\); return; \}/);
	assert.match(source, /function buildReviewRow\(item\)/);
});
