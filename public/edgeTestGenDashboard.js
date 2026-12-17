'use strict';
/**
 * PHASE 11 Edge (#24934) — Edge AI Test Generation Dashboard.
 *
 * Pure computation + render pair following the edgeDynamicDashboard.js
 * contract: compute from the run's REAL Edge generation data (job views /
 * staged batches / persisted generation records), render honest "not
 * collected" states, and NEVER mix generation counts with executed-test
 * pass/fail — execution results are a separate surface by design.
 *
 * NO new transport: the model rides the existing session GET (the evidence
 * workspace already renders from session state) plus the in-memory job
 * views the API exposes.
 */

/** Spec metrics for the dashboard, canonical order. */
export const EDGE_TESTGEN_METRICS = Object.freeze([
	{ id: 'dom.elementsAnalyzed',      label: 'Elements analyzed' },
	{ id: 'dom.interactiveElements',   label: 'Interactive elements identified' },
	{ id: 'gen.totalCases',            label: 'Generated test cases' },
	{ id: 'gen.highPriority',          label: 'High-priority cases' },
	{ id: 'dup.exact',                 label: 'Exact duplicates' },
	{ id: 'dup.potential',             label: 'Potential duplicates' },
	{ id: 'review.approved',           label: 'Approved by QA' },
	{ id: 'review.rejected',           label: 'Rejected by QA' },
	{ id: 'review.pending',            label: 'Pending review' },
	{ id: 'persist.saved',             label: 'Saved to QASE' },
	{ id: 'coverage.elementGaps',      label: 'Coverage gaps (elements)' },
	{ id: 'coverage.categoryGaps',     label: 'Coverage gaps (categories)' },
	{ id: 'jobs.count',                label: 'Generation jobs' },
	{ id: 'jobs.partial',              label: 'Partially completed jobs' },
	{ id: 'jobs.failed',               label: 'Failed jobs' },
	{ id: 'jobs.cancelled',            label: 'Cancelled jobs' },
]);
for (const metric of EDGE_TESTGEN_METRICS) Object.freeze(metric);

/** Per-category generated-case counts, canonical order (14 categories). */
export const EDGE_TESTGEN_CATEGORIES = Object.freeze([
	'functional', 'positive', 'negative', 'boundary', 'form-validation',
	'navigation', 'accessibility', 'responsive', 'dynamic-dom', 'regression',
	'network-runtime', 'edge-compat', 'high-risk-workflow', 'safari-compat',
]);

/**
 * Compute the dashboard model from Edge generation job views.
 * @param {Array} jobViews — one entry per generation job view (the shape
 *   edgeJobs.getJobView returns: {state, progress, result, coverage, cases,
 *   duplicates}). Returns null when no Edge generation ever ran (honest
 *   absence — the dashboard does not render at all).
 */
export function computeEdgeTestGenDashboard(jobViews) {
	const views = (jobViews ?? []).filter(Boolean);
	if (!views.length) return null;

	const metrics = {
		'dom.elementsAnalyzed': 0,
		'dom.interactiveElements': 0,
		'gen.totalCases': 0,
		'gen.highPriority': 0,
		'dup.exact': 0,
		'dup.potential': 0,
		'review.approved': 0,
		'review.rejected': 0,
		'review.pending': 0,
		'persist.saved': 0,
		'coverage.elementGaps': 0,
		'coverage.categoryGaps': 0,
		'jobs.count': views.length,
		'jobs.partial': 0,
		'jobs.failed': 0,
		'jobs.cancelled': 0,
	};
	const byCategory = {};
	for (const category of EDGE_TESTGEN_CATEGORIES) byCategory[category] = 0;

	for (const view of views) {
		if (view.state === 'partially-completed') metrics['jobs.partial']++;
		if (view.state === 'failed') metrics['jobs.failed']++;
		if (view.state === 'cancelled') metrics['jobs.cancelled']++;

		if (view.coverage) {
			metrics['dom.elementsAnalyzed'] += Number(view.coverage.totals?.elements ?? 0);
			metrics['dom.interactiveElements'] += Number(view.coverage.totals?.interactive ?? 0);
			metrics['coverage.elementGaps'] += Number(view.coverage.totals?.uncovered ?? 0);
			metrics['coverage.categoryGaps'] += (view.coverage.categoryGaps ?? []).length;
		}
		const cases = view.cases ?? [];
		metrics['gen.totalCases'] += cases.length;
		for (const candidate of cases) {
			if (candidate?.category && byCategory[candidate.category] !== undefined) byCategory[candidate.category]++;
			if (String(candidate?.priority ?? '') === 'high' || String(candidate?.priority ?? '') === 'critical') metrics['gen.highPriority']++;
			const review = candidate?.reviewStatus ?? 'pending_review';
			if (review === 'approved') metrics['review.approved']++;
			else if (review === 'rejected') metrics['review.rejected']++;
			else metrics['review.pending']++;
			if (review === 'saved_to_qase') metrics['persist.saved']++;
		}
		for (const dup of view.duplicates ?? []) {
			const kind = String(dup?.kind ?? '');
			if (kind === 'Exact Duplicate' || kind === 'exact') metrics['dup.exact']++;
			else if (kind === 'Likely Duplicate' || kind === 'likely' || kind === 'Requires Review' || kind === 'requires-review') metrics['dup.potential']++;
		}
		// Saved cases from persisted results.
		if (view.result?.savedCount) metrics['persist.saved'] += Number(view.result.savedCount);
	}

	return { metrics, byCategory, jobs: views.length, latestState: views.at(-1)?.state ?? null };
}

/**
 * Apply the spec filter matrix: project, module, page URL, browser,
 * category, priority, source phase, review status, duplicate status, date.
 * Each filter is optional; a null/empty filter passes everything.
 */
export const EDGE_TESTGEN_FILTERS = Object.freeze([
	'project', 'module', 'pageUrl', 'browser', 'category', 'priority',
	'sourcePhase', 'reviewStatus', 'duplicateStatus', 'date',
]);

export function filterEdgeCases(candidates, filters = {}) {
	return (candidates ?? []).filter(candidate => {
		if (!candidate || typeof candidate !== 'object') return false;
		if (filters.project && candidate.projectId !== filters.project) return false;
		if (filters.module && candidate.module !== filters.module) return false;
		if (filters.pageUrl && String(candidate.targetPage ?? '') !== filters.pageUrl) return false;
		if (filters.browser && (candidate.browserScope ?? 'agnostic') !== filters.browser) return false;
		if (filters.category && candidate.category !== filters.category) return false;
		if (filters.priority && String(candidate.priority ?? '') !== filters.priority) return false;
		if (filters.sourcePhase && (candidate.sourcePhase ?? null) !== filters.sourcePhase) return false;
		if (filters.reviewStatus && (candidate.reviewStatus ?? 'pending_review') !== filters.reviewStatus) return false;
		if (filters.duplicateStatus && String(candidate.duplicate?.kind ?? 'unique') !== filters.duplicateStatus) return false;
		if (filters.date) {
			const stamp = candidate.generatedAt ? Date.parse(candidate.generatedAt) : null;
			const day = filters.date.length === 10 ? Date.parse(`${filters.date}T00:00:00Z`) : null;
			if (stamp === null || !Number.isFinite(stamp) || day === null || !Number.isFinite(day)) return false;
			if (stamp < day || stamp >= day + 86400000) return false;
		}
		return true;
	});
}

/** Render the dashboard card (same contract as appendEdgeDynamicDashboardCard). */
export function appendEdgeTestGenDashboardCard(root, create, model) {
	if (!model) return;
	const card = create('section', 'qe-card');
	card.setAttribute('data-edge-testgen-dashboard', 'true');
	card.append(create('h3', '', 'Edge AI Test Generation Dashboard'));

	const headline = create('p', 'qe-summary-line');
	headline.append(`${model.jobs} generation job${model.jobs === 1 ? '' : 's'} · ${model.metrics['gen.totalCases']} case${model.metrics['gen.totalCases'] === 1 ? '' : 's'} generated · latest: ${model.latestState ?? 'unknown'}`);
	card.append(headline);

	// Generation-only banner: pass/fail of executions NEVER appears here.
	const separation = create('p', 'qe-coverage-line');
	separation.append('Generation metrics only — executed-test pass/fail is reported on the executions surface.');
	card.append(separation);

	const grid = create('dl', 'qe-metric-grid');
	for (const metric of EDGE_TESTGEN_METRICS) {
		const value = model.metrics[metric.id];
		const cell = create('div', 'qe-metric');
		cell.setAttribute('data-metric', metric.id);
		const label = create('dt', '', metric.label);
		const number = create('dd', '', value === undefined || value === null ? 'not collected' : String(value));
		if (typeof value === 'number' && value > 0) {
			number.dataset.tone = metric.id.startsWith('dup.') || metric.id.startsWith('jobs.failed') || metric.id.startsWith('coverage.') ? 'fail' : 'neutral';
		} else {
			number.dataset.tone = 'neutral';
		}
		cell.append(label, number);
		grid.append(cell);
	}
	card.append(grid);

	// Per-category counts — honest "no cases" for empty categories.
	const catBlock = create('details', 'qe-details');
	catBlock.append(create('summary', '', 'Generated cases by category'));
	for (const category of EDGE_TESTGEN_CATEGORIES) {
		const count = model.byCategory[category] ?? 0;
		const line = create('p', '', `${category}: ${count === 0 ? 'no cases' : count}`);
		catBlock.append(line);
	}
	card.append(catBlock);

	root.append(card);
}
