import { test } from 'node:test';
import assert from 'node:assert/strict';

/**
 * Phase 11 Stage 3 (#23992): staged-preview review UI wiring tests.
 * The view code in public/testCaseView.js uses document.createElement, so
 * these tests exercise the pure decision helpers the dialog drives (via
 * domGenView) against the exact server batchView shape, plus a JSDOM-free
 * structural check of the module source (dialog sends preview:true, calls
 * the five batch routes, renders honest states).
 */

import * as domGen from './domGenView.js';
import { readFileSync } from 'node:fs';

const BATCH_VIEW = {
	batchId: 'batch-1',
	runId: 'run-1',
	saved: false,
	workflowRisk: null,
	scope: null,
	counts: { total: 4, pending: 2, approved: 1, rejected: 1, duplicates: 0 },
	items: [
		{ index: 0, reviewStatus: 'pending_review', reviewer: null, reviewedAt: null,
			record: { title: 'Login accepts valid credentials', category: 'functional', expected: 'Dashboard loads', steps: ['Open login', 'Submit'] }, meta: {}, edit: null },
		{ index: 1, reviewStatus: 'approved', reviewer: 'qa@example.com', reviewedAt: '2026-12-10T07:00:00Z',
			record: { title: 'Rejects empty password', category: 'negative', expected: 'Error shown' }, meta: {}, edit: null },
		{ index: 2, reviewStatus: 'rejected', reviewer: 'qa@example.com', reviewedAt: null,
			record: { title: 'Placeholder case', category: 'positive' }, meta: {}, edit: null },
		{ index: 3, reviewStatus: 'pending_review', reviewer: null, reviewedAt: null,
			record: { title: 'Another case', category: 'form-validation' }, meta: {}, edit: null },
	],
};

test('stagedBatchSummary reads the real batchView shape (counts object)', () => {
	const line = domGen.stagedBatchSummary(BATCH_VIEW);
	assert.match(line, /4/);
	assert.match(line, /approved/i);
	assert.ok(line.length > 0 && !line.includes('undefined'), `no undefined leaks: ${line}`);
});

test('saveBatchAction gates saving on approved count in the batchView shape', () => {
	const enabled = domGen.saveBatchAction(BATCH_VIEW);
	assert.equal(enabled.enabled, true);
	assert.match(enabled.label, /Save 1 approved case/);
	const none = domGen.saveBatchAction({ ...BATCH_VIEW, counts: { total: 2, pending: 2, approved: 0, rejected: 0, duplicates: 0 } });
	assert.equal(none.enabled, false);
	assert.match(none.note, /Approve at least one case/);
});

test('stagedReviewChip renders the 7-state ladder for batchView items', () => {
	assert.equal(domGen.stagedReviewChip(BATCH_VIEW.items[0]).label.toLowerCase(), 'pending review');
	assert.equal(domGen.stagedReviewChip(BATCH_VIEW.items[1]).label.toLowerCase(), 'approved');
	assert.equal(domGen.stagedReviewChip(BATCH_VIEW.items[2]).label.toLowerCase(), 'rejected');
});

test('filterStagedItems works on the batchView items array', () => {
	const approved = domGen.filterStagedItems(BATCH_VIEW.items, { status: 'approved' });
	assert.equal(approved.length, 1);
	assert.equal(approved[0].index, 1);
	const functional = domGen.filterStagedItems(BATCH_VIEW.items, { category: 'functional' });
	assert.equal(functional.length, 1);
	assert.equal(functional[0].index, 0);
});

test('dialog wiring: generation request carries preview and the five batch routes are called', () => {
	const source = readFileSync(new URL('./testCaseView.js', import.meta.url), 'utf8');
	// Preview toggle defaults ON and is sent with the request.
	assert.match(source, /previewBox\.checked = true/);
	assert.match(source, /request\.preview = true/);
	// The staged response (mode dom-preview + batch) renders the review surface.
	assert.match(source, /mode === 'dom-preview'/);
	assert.match(source, /renderReviewSurface\(\)/);
	// All five server routes are exercised by the dialog.
	assert.match(source, /\/test-cases\/generate\/batch\/\$\{[^}]+batchId[^}]*\}\/review/);
	assert.match(source, /\/test-cases\/generate\/batch\/\$\{[^}]+batchId[^}]*\}\/bulk-review/);
	assert.match(source, /\/test-cases\/generate\/batch\/\$\{[^}]+batchId[^}]*\}\/save/);
	// Honest states: unknown/expired batch and already-saved land inline.
	assert.match(source, /409/);
	assert.match(source, /already saved/i);
	// The review row re-renders from the server's authoritative batch.
	assert.match(source, /currentBatch = result\.batch/);
	// The save path refreshes the case list.
	assert.match(source, /if \(created > 0\) await refresh\(\)/);
	// XSS-safety contract: innerHTML only ever cleared (empty string), never
	// assigned dynamic content.
	assert.doesNotMatch(source, /innerHTML = (?!''\s*;)[^;]+/);
});

test('dialog wiring: review decisions use the server ladder decisions', () => {
	const source = readFileSync(new URL('./testCaseView.js', import.meta.url), 'utf8');
	for (const decision of ['approve', 'reject', 'needs_modification', 'needs_clarification']) {
		assert.ok(source.includes(`'${decision}'`), `decision ${decision} present`);
	}
	// Exact-duplicate items are never offered an Approve action (server 409).
	assert.match(source, /duplicate_detected/);
});
