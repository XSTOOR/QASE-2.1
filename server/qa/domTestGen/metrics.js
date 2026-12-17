/**
 * Phase 11 Edge (#24934) · Server-side generation metrics aggregation.
 *
 * Aggregates over the ai_* entities (migration 061) + the in-memory job
 * views + the saved test_cases generation metadata — the SERVER mirror of
 * public/edgeTestGenDashboard.js's compute model, used by the dashboard
 * REST surface so metrics survive a page reload (job views are in-memory;
 * the DB rows are the durable record).
 *
 * HONESTY CONTRACTS:
 *   - Generation counts NEVER mix with execution pass/fail: this module
 *     never reads run results, run issues, or pass rates. A saved
 *     case's execution history is a different surface entirely.
 *   - Absence is explicit: metrics read null, never zero-filled.
 *   - Local mode (no aiRepo / QASE_RUN_STORE=local): metrics aggregate from
 *     the in-memory job views + the test_cases store only, and say so.
 */

import { computeEdgeTestGenDashboard } from '../../../public/edgeTestGenDashboard.js';

export const EDGE_TESTGEN_METRICS_VERSION = '1.0.0';

/**
 * Aggregate generation metrics for a run (all Edge-track generation jobs).
 *
 * @param {object} input
 *   runId — the run whose generations are measured
 *   aiRepo — the migration-061 repository (may be null in local mode)
 *   testCases — the existing test-case service (saved-case provenance)
 *   jobViews — in-memory job views (live progress + fine states)
 * @returns { metrics, jobs, latestState, source } — null when NOTHING was
 *   recorded for the run (honest absence, no zero rows).
 */
export async function aggregateEdgeGenerationMetrics({ runId, aiRepo = null, testCases = null, jobViews = [] } = {}) {
	if (!runId) return null;
	const sources = [];

	// 1. Durable rows (aiRepo, postgres mode): the run's generation jobs.
	let dbJobs = [];
	if (aiRepo && typeof aiRepo.listGenerationJobsForRun === 'function') {
		try {
			dbJobs = (await aiRepo.listGenerationJobsForRun(runId)) ?? [];
		} catch { /* honest absence below */ }
	}
	if (dbJobs.length) sources.push('ai_test_generation_jobs');

	// 2. In-memory job views (fine-grained states the DB doesn't carry).
	const views = (jobViews ?? []).filter(Boolean);
	if (views.length) sources.push('job-views');

	// 3. Saved cases with Edge provenance (the approved → persisted tail).
	let savedCases = [];
	if (testCases && typeof testCases.list === 'function') {
		try {
			const mine = await testCases.list({ source: 'auto', sourceRunId: runId });
			savedCases = (mine ?? []).filter(record =>
				record.domTarget?.browserScope === 'edge' || (record.tags ?? []).includes('edge'));
		} catch { /* honest absence below */ }
	}
	if (savedCases.length) sources.push('test_cases');

	if (!sources.length) return null; // nothing recorded → no dashboard row

	// Model = the SAME compute used by the client dashboard (single source
	// of truth for the shape; the server adds the saved-case tail).
	const model = computeEdgeTestGenDashboard(views.length ? views : dbJobPseudoViews(dbJobs));
	if (!model) {
		// No views and no pseudo-views: only saved cases exist — build the
		// minimal honest model from them.
		return {
			metrics: savedOnlyMetrics(savedCases),
			jobRows: dbJobs.map(job => ({ id: job.id, status: job.status, createdAt: job.createdAt })),
			latestState: null,
			source: sources.join('+'),
			version: EDGE_TESTGEN_METRICS_VERSION,
			saved: savedCases.length,
		};
	}
	return {
		...model,
		jobRows: dbJobs.map(job => ({ id: job.id, status: job.status, createdAt: job.createdAt })),
		source: sources.join('+'),
		version: EDGE_TESTGEN_METRICS_VERSION,
		saved: savedCases.length,
	};
}

/** DB job rows → the minimal job-view shape computeEdgeTestGenDashboard reads. */
function dbJobPseudoViews(dbJobs) {
	return dbJobs.map(job => ({
		state: job.status ?? null,
		coverage: null,
		cases: [],
		duplicates: [],
		result: { path: job.path ?? null, edge: null },
	}));
}

/** Metrics from saved Edge cases only (job history evicted). */
function savedOnlyMetrics(savedCases) {
	const byCategory = {};
	for (const record of savedCases) byCategory[record.category ?? 'unknown'] = (byCategory[record.category ?? 'unknown'] ?? 0) + 1;
	return {
		'persist.saved': savedCases.length,
		'gen.totalCases': null, // not derivable from saved cases — honest null
		'jobs.count': null,
		byCategory,
	};
}
