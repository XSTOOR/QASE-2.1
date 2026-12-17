/**
 * Phase 11 Edge (#24934) · edgeTestGenDashboard tests (pure logic).
 *
 * Covers: metric computation from real job views (elements analyzed,
 * interactive elements, per-category generated counts, duplicates,
 * review states, coverage gaps, job states incl. partial/failed/cancelled);
 * honest absence (null model when no jobs); the filter matrix (all ten
 * filters); generation NEVER mixed with execution outcomes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
	EDGE_TESTGEN_METRICS, EDGE_TESTGEN_CATEGORIES, EDGE_TESTGEN_FILTERS,
	computeEdgeTestGenDashboard, filterEdgeCases,
} from './edgeTestGenDashboard.js';

function jobView(overrides = {}) {
	return {
		state: 'completed',
		coverage: {
			totals: { elements: 24, interactive: 9, covered: 3, uncovered: 6 },
			categoryGaps: [{ category: 'network-runtime' }, { category: 'edge-compat' }],
		},
		cases: [
			{ title: 'Email field', category: 'form-validation', priority: 'medium', reviewStatus: 'approved' },
			{ title: 'Edge controls', category: 'edge-compat', priority: 'high', reviewStatus: 'pending_review' },
			{ title: 'Login flow', category: 'high-risk-workflow', priority: 'critical', reviewStatus: 'rejected' },
			{ title: 'Help link', category: 'navigation', priority: 'low', reviewStatus: 'pending_review' },
		],
		duplicates: [
			{ kind: 'Exact Duplicate' },
			{ kind: 'Likely Duplicate' },
			{ kind: 'Requires Review' },
		],
		result: { savedCount: 1 },
		...overrides,
	};
}

test('compute: null when no Edge generation ran (honest absence)', () => {
	assert.equal(computeEdgeTestGenDashboard([]), null);
	assert.equal(computeEdgeTestGenDashboard(null), null);
});

test('compute: full metric set from one completed job', () => {
	const model = computeEdgeTestGenDashboard([jobView()]);
	assert.equal(model.metrics['dom.elementsAnalyzed'], 24);
	assert.equal(model.metrics['dom.interactiveElements'], 9);
	assert.equal(model.metrics['gen.totalCases'], 4);
	assert.equal(model.metrics['gen.highPriority'], 2);
	assert.equal(model.metrics['dup.exact'], 1);
	assert.equal(model.metrics['dup.potential'], 2);
	assert.equal(model.metrics['review.approved'], 1);
	assert.equal(model.metrics['review.rejected'], 1);
	assert.equal(model.metrics['review.pending'], 2);
	assert.equal(model.metrics['persist.saved'], 1);
	assert.equal(model.metrics['coverage.elementGaps'], 6);
	assert.equal(model.metrics['coverage.categoryGaps'], 2);
	assert.equal(model.metrics['jobs.count'], 1);
	assert.equal(model.latestState, 'completed');
	// Per-category: form-validation 1, edge-compat 1, high-risk-workflow 1, navigation 1; others honest 0.
	assert.equal(model.byCategory['form-validation'], 1);
	assert.equal(model.byCategory['edge-compat'], 1);
	assert.equal(model.byCategory['functional'], 0);
	assert.equal(EDGE_TESTGEN_CATEGORIES.length, 14);
	assert.ok(EDGE_TESTGEN_CATEGORIES.includes('safari-compat'));
});

test('compute: aggregates across jobs; partial/failed/cancelled counted', () => {
	const model = computeEdgeTestGenDashboard([
		jobView(),
		jobView({ state: 'partially-completed', coverage: null, cases: [{ title: 'x', category: 'functional', reviewStatus: 'pending_review' }], duplicates: [] }),
		jobView({ state: 'failed', coverage: null, cases: [], duplicates: [] }),
		jobView({ state: 'cancelled', coverage: null, cases: [], duplicates: [] }),
	]);
	assert.equal(model.jobs, 4);
	assert.equal(model.metrics['jobs.partial'], 1);
	assert.equal(model.metrics['jobs.failed'], 1);
	assert.equal(model.metrics['jobs.cancelled'], 1);
	assert.equal(model.metrics['gen.totalCases'], 5);
	assert.equal(model.metrics['dom.elementsAnalyzed'], 24);
	assert.equal(model.byCategory['functional'], 1);
	assert.equal(model.latestState, 'cancelled');
});

test('compute: empty coverage/cases render as zeros, never fabricated', () => {
	const model = computeEdgeTestGenDashboard([{ state: 'completed' }]);
	assert.equal(model.metrics['dom.elementsAnalyzed'], 0);
	assert.equal(model.metrics['gen.totalCases'], 0);
	assert.equal(model.metrics['review.pending'], 0);
});

test('metrics list covers the spec set; no execution metric present', () => {
	const ids = EDGE_TESTGEN_METRICS.map(m => m.id);
	assert.ok(ids.includes('dom.elementsAnalyzed'));
	assert.ok(ids.includes('dom.interactiveElements'));
	assert.ok(ids.includes('gen.totalCases'));
	assert.ok(ids.includes('dup.exact'));
	assert.ok(ids.includes('dup.potential'));
	assert.ok(ids.includes('review.approved'));
	assert.ok(ids.includes('review.rejected'));
	assert.ok(ids.includes('review.pending'));
	assert.ok(ids.includes('persist.saved'));
	assert.ok(ids.includes('coverage.elementGaps'));
	// The generation dashboard NEVER exposes executed pass/fail: no
	// execution-status metric of any kind (job failure ≠ test-case failure).
	assert.ok(!ids.some(id => id.includes('executed') || id.includes('execution')));
	assert.ok(!ids.some(id => id.includes('cases.passed') || id.includes('cases.failed')));
});

function candidateFixture(overrides = {}) {
	return {
		title: 'Email field', projectId: 'p1', module: null,
		targetPage: 'https://app.test/login', browserScope: 'edge',
		category: 'form-validation', priority: 'medium', sourcePhase: null,
		reviewStatus: 'pending_review', duplicate: { kind: 'unique' },
		generatedAt: '2026-06-19T10:30:00Z',
		...overrides,
	};
}

test('filterEdgeCases: all ten spec filters narrow correctly', () => {
	const cases = [
		candidateFixture(),
		candidateFixture({ category: 'edge-compat', browserScope: 'chromium', priority: 'high' }),
		candidateFixture({ reviewStatus: 'approved', duplicate: { kind: 'Exact Duplicate' } }),
	];
	assert.equal(filterEdgeCases(cases, { project: 'p1' }).length, 3);
	assert.equal(filterEdgeCases(cases, { project: 'p2' }).length, 0);
	assert.equal(filterEdgeCases(cases, { category: 'edge-compat' }).length, 1);
	assert.equal(filterEdgeCases(cases, { browser: 'edge' }).length, 2);
	assert.equal(filterEdgeCases(cases, { priority: 'high' }).length, 1);
	assert.equal(filterEdgeCases(cases, { pageUrl: 'https://app.test/login' }).length, 3);
	assert.equal(filterEdgeCases(cases, { pageUrl: 'https://other.test' }).length, 0);
	assert.equal(filterEdgeCases(cases, { reviewStatus: 'approved' }).length, 1);
	assert.equal(filterEdgeCases(cases, { duplicateStatus: 'Exact Duplicate' }).length, 1);
	assert.equal(filterEdgeCases(cases, { module: 'auth' }).length, 0);
	assert.equal(filterEdgeCases(cases, { sourcePhase: 'edge-dom-03' }).length, 0);
	// Date filter: same day passes, other day drops.
	assert.equal(filterEdgeCases(cases, { date: '2026-06-19' }).length, 3);
	assert.equal(filterEdgeCases(cases, { date: '2026-06-20' }).length, 0);
	// Empty filters pass everything.
	assert.equal(filterEdgeCases(cases, {}).length, 3);
	assert.equal(EDGE_TESTGEN_FILTERS.length, 10);
});
