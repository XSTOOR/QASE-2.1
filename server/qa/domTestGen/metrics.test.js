import test from 'node:test';
import assert from 'node:assert/strict';

/**
 * Phase 11 Edge (#24934) · server-side generation metrics aggregation.
 *
 * HONESTY CONTRACTS under test:
 *   - nothing recorded → null (no zero-filled dashboard);
 *   - generation counts never mix with execution outcomes (the module never
 *     reads run/pass data — asserted structurally);
 *   - local mode (no aiRepo) still aggregates from job views + saved cases;
 *   - saved-only case (job history evicted) reports null for
 *     gen.totalCases rather than inventing a number.
 */

import { aggregateEdgeGenerationMetrics, EDGE_TESTGEN_METRICS_VERSION } from './metrics.js';
import { readFileSync } from 'node:fs';

test('version stamp', () => {
	assert.equal(EDGE_TESTGEN_METRICS_VERSION, '1.0.0');
});

test('nothing recorded → null (honest absence, no zero rows)', async () => {
	const model = await aggregateEdgeGenerationMetrics({ runId: 'run-none' });
	assert.equal(model, null);
});

test('job views alone (local mode) produce the dashboard model', async () => {
	const view = {
		state: 'completed',
		coverage: { totals: { elements: 30, interactive: 12, covered: 5, uncovered: 7 } },
		cases: [
			{ category: 'form-validation', priority: 'high', reviewStatus: 'approved' },
			{ category: 'form-validation', priority: 'medium', reviewStatus: 'pending_review' },
			{ category: 'edge-compat', priority: 'low', reviewStatus: 'pending_review' },
		],
		duplicates: [{ kind: 'Exact Duplicate' }],
	};
	const model = await aggregateEdgeGenerationMetrics({ runId: 'run-1', jobViews: [view] });
	assert.ok(model);
	assert.equal(model.source, 'job-views');
	assert.equal(model.version, EDGE_TESTGEN_METRICS_VERSION);
	assert.equal(model.metrics['gen.totalCases'], 3);
	assert.equal(model.metrics['dom.interactiveElements'], 12);
	assert.equal(model.metrics['dup.exact'], 1);
	assert.equal(model.latestState, 'completed');
});

test('saved cases only (job views evicted) → honest nulls, saved count real', async () => {
	const testCases = {
		list: async (filter) => (filter?.sourceRunId === 'run-2' ? [
			{ caseNumber: 'TC-1', category: 'form-validation', tags: ['auto', 'dom', 'edge'], domTarget: { browserScope: 'edge' } },
			{ caseNumber: 'TC-2', category: 'navigation', tags: ['auto', 'dom', 'edge'], domTarget: { browserScope: 'edge' } },
		] : null),
	};
	const model = await aggregateEdgeGenerationMetrics({ runId: 'run-2', testCases });
	assert.ok(model);
	assert.equal(model.source, 'test_cases');
	assert.equal(model.saved, 2);
	// NOT derivable from saved cases → null, never invented.
	assert.equal(model.metrics['gen.totalCases'], null);
	assert.equal(model.metrics.byCategory['form-validation'], 1);
});

test('non-Edge saved cases are excluded (no Safari/Chrome bleed)', async () => {
	const testCases = {
		list: async () => [
			{ caseNumber: 'TC-1', category: 'functional', tags: ['auto', 'dom', 'run-x'], domTarget: { browserScope: 'webkit' } },
		],
	};
	const model = await aggregateEdgeGenerationMetrics({ runId: 'run-3', testCases });
	assert.equal(model, null, 'a Safari-scoped saved case alone is not Edge generation activity');
});

test('aiRepo jobs feed the pseudo-views when no live views exist', async () => {
	const aiRepo = {
		listGenerationJobsForRun: async (runId) => (runId === 'run-4' ? [
			{ id: 'job-1', status: 'completed', path: 'llm', createdAt: '2026-12-16T00:00:00Z' },
			{ id: 'job-2', status: 'failed', path: 'fallback', createdAt: '2026-12-16T01:00:00Z' },
		] : []),
	};
	const model = await aggregateEdgeGenerationMetrics({ runId: 'run-4', aiRepo });
	assert.ok(model);
	assert.ok(model.source.includes('ai_test_generation_jobs'));
	assert.equal(model.jobRows.length, 2);
	assert.equal(model.jobRows[0].status, 'completed');
	assert.equal(model.jobRows[1].status, 'failed');
});

test('aiRepo failure degrades honestly to the other sources (no throw)', async () => {
	const aiRepo = {
		listGenerationJobsForRun: async () => { throw new Error('db down'); },
	};
	const view = { state: 'completed', coverage: null, cases: [{ category: 'functional', reviewStatus: 'pending_review' }], duplicates: [] };
	const model = await aggregateEdgeGenerationMetrics({ runId: 'run-5', aiRepo, jobViews: [view] });
	assert.ok(model);
	assert.equal(model.source, 'job-views');
});

test('structural: the module never reads execution/pass results', () => {
	const source = readFileSync(new URL('./metrics.js', import.meta.url), 'utf8');
	for (const banned of ['passRate', 'pass_rate', 'executed', 'executionStatus', 'failCount', 'finding']) {
		assert.ok(!source.includes(banned), `metrics.js must not reference "${banned}" (generation ≠ execution)`);
	}
});
