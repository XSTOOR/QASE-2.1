/**
 * Phase 11 Edge (#24934) · Generation report builder.
 *
 * Pure functions: build the markdown report content from the REAL
 * generation data (job views + staged batch + coverage model). Nine
 * required sections:
 *   1. DOM inspection summary
 *   2. AI analysis summary
 *   3. Generated test cases
 *   4. Element→test mappings
 *   5. Coverage gaps
 *   6. Duplicate analysis
 *   7. QA review decisions
 *   8. Generation errors
 *   9. Evidence references
 *
 * HONESTY: absent sections say "not recorded" instead of disappearing;
 * no execution pass/fail appears anywhere (execution is a separate report
 * produced by the Edge interaction engine).
 */

export const EDGE_TESTGEN_REPORT_VERSION = '1.0.0';

export const REPORT_SECTIONS = Object.freeze([
	'dom-inspection', 'ai-analysis', 'generated-cases', 'element-mappings',
	'coverage-gaps', 'duplicates', 'review-decisions', 'generation-errors',
	'evidence-references',
]);

/**
 * Build the full markdown report.
 * @param {object} input { runId, jobViews, batch, filterSummary, filters }
 *   filters: the server-side filter matrix (category, priority, browser,
 *   pageUrl, reviewStatus, duplicateStatus) — narrows the generated-cases
 *   section; everything else stays unfiltered (the sections are aggregate
 *   views). Null/empty filters pass everything.
 * @returns {string} markdown
 */
export function buildEdgeGenerationReport({ runId = 'unknown', jobViews = [], batch = null, filterSummary = null, filters = null } = {}) {
	const views = (jobViews ?? []).filter(Boolean);
	const lines = [];
	lines.push(`# Edge AI Test Generation Report`);
	lines.push('');
	lines.push(`- Run: ${runId}`);
	lines.push(`- Report version: ${EDGE_TESTGEN_REPORT_VERSION}`);
	lines.push(`- Generated: ${new Date().toISOString()}`);
	lines.push(`- Jobs: ${views.length}`);
	if (filterSummary) lines.push(`- Filters applied: ${filterSummary}`);
	if (filters && Object.keys(filters).length) {
		const active = Object.entries(filters).filter(([, value]) => value).map(([key, value]) => `${key}=${value}`);
		if (active.length) lines.push(`- Report filters: ${active.join(', ')}`);
	}
	lines.push('');
	lines.push('> Generation metrics only. Test-case execution results are reported separately by the Edge interaction engine and are never mixed into this report.');
	lines.push('');

	const sections = [
		renderDomInspection(views),
		renderAiAnalysis(views),
		renderGeneratedCases(views, batch, filters),
		renderElementMappings(views),
		renderCoverageGaps(views),
		renderDuplicates(views, batch),
		renderReviewDecisions(views, batch),
		renderGenerationErrors(views),
		renderEvidenceReferences(views, batch),
	];
	for (const section of sections) lines.push(section, '');

	return lines.join('\n');
}

function renderDomInspection(views) {
	const lines = ['## 1 · DOM inspection summary'];
	let totals = null;
	for (const view of views) {
		if (!view.coverage?.totals) continue;
		totals = totals ?? { elements: 0, interactive: 0, covered: 0, uncovered: 0 };
		totals.elements += view.coverage.totals.elements ?? 0;
		totals.interactive += view.coverage.totals.interactive ?? 0;
		totals.covered += view.coverage.totals.covered ?? 0;
		totals.uncovered += view.coverage.totals.uncovered ?? 0;
	}
	if (!totals) {
		lines.push('DOM inventory totals were not recorded for this generation.');
		return lines.join('\n');
	}
	lines.push(`- Elements analyzed: ${totals.elements}`);
	lines.push(`- Interactive elements identified: ${totals.interactive}`);
	lines.push(`- Covered by generated cases: ${totals.covered}`);
	lines.push(`- Uncovered: ${totals.uncovered}`);
	return lines.join('\n');
}

function renderAiAnalysis(views) {
	const lines = ['## 2 · AI analysis summary'];
	const analyses = views.map(view => ({
		state: view.state,
		path: view.result?.path ?? 'not recorded',
		engine: view.result?.edge?.engine ?? null,
		phases: view.result?.edge?.phaseEvidence ?? null,
	})).filter(a => a.path !== 'not recorded' || a.state);
	if (!analyses.length) {
		lines.push('No AI analysis was recorded.');
		return lines.join('\n');
	}
	for (const analysis of analyses) {
		const engine = analysis.engine ? `engine: ${analysis.engine}` : 'engine: not recorded';
		lines.push(`- Generation (${analysis.state ?? 'unknown'}): path ${analysis.path}, ${engine}`);
		if (analysis.phases) {
			const present = Object.entries(analysis.phases).filter(([, value]) => value?.present).map(([key]) => key);
			if (present.length) lines.push(`  - Evidence phases used: ${present.join(', ')}`);
		}
	}
	return lines.join('\n');
}

function renderGeneratedCases(views, batch, filters = null) {
	const lines = ['## 3 · Generated test cases'];
	let cases = collectCases(views, batch);
	if (filters && Object.keys(filters).length) {
		cases = cases.filter(candidate =>
			(!filters.category || candidate.category === filters.category)
			&& (!filters.priority || candidate.priority === filters.priority)
			&& (!filters.reviewStatus || candidate.reviewStatus === filters.reviewStatus)
			&& (!filters.browser || (candidate.browserScope ?? 'browser-agnostic') === filters.browser));
	}
	if (!cases.length) {
		lines.push(filters && Object.keys(filters).length
			? 'No generated cases match the applied report filters.'
			: 'No cases were generated.');
		return lines.join('\n');
	}
	lines.push(`Total: ${cases.length}`);
	const byCategory = {};
	for (const candidate of cases) byCategory[candidate.category ?? 'unknown'] = (byCategory[candidate.category ?? 'unknown'] ?? 0) + 1;
	for (const [category, count] of Object.entries(byCategory).sort()) lines.push(`- ${category}: ${count}`);
	for (const candidate of cases.slice(0, 40)) {
		lines.push(`- "${candidate.title ?? `(untitled case)`}" (${candidate.category ?? 'unknown'})`);
	}
	if (cases.length > 40) lines.push(`… and ${cases.length - 40} more.`);
	return lines.join('\n');
}

function renderElementMappings(views) {
	const lines = ['## 4 · Element → test mappings'];
	const mappings = views.flatMap(view => (view.revalidation ?? []).map(entry => ({
		elementId: entry.mapping?.elementId ?? entry.elementId ?? null,
		selector: entry.mapping?.selector ?? entry.selector ?? null,
		status: entry.status,
		reason: entry.reason ?? null,
	})));
	if (!mappings.length) {
		lines.push('No element mappings were recorded for this generation.');
		return lines.join('\n');
	}
	lines.push(`Total mappings: ${mappings.length}`);
	for (const mapping of mappings.slice(0, 40)) {
		lines.push(`- ${mapping.elementId ?? mapping.selector ?? '(no reference)'} — ${mapping.status}${mapping.reason ? `: ${mapping.reason}` : ''}`);
	}
	if (mappings.length > 40) lines.push(`… and ${mappings.length - 40} more (see the traceability view).`);
	return lines.join('\n');
}

function renderCoverageGaps(views) {
	const lines = ['## 5 · Coverage gaps'];
	const gaps = views.flatMap(view => (view.coverage?.elementGaps ?? []).map(gap => ({
		pageUrl: gap.pageUrl, selector: gap.selector, accessibleName: gap.accessibleName, suggested: gap.suggestedCategories,
	})));
	const categoryGaps = views.flatMap(view => view.coverage?.categoryGaps ?? []);
	if (!gaps.length && !categoryGaps.length) {
		lines.push('No coverage gaps were recorded (either fully covered or coverage analysis not run).');
		return lines.join('\n');
	}
	if (gaps.length) {
		lines.push(`Uncovered interactive elements: ${gaps.length}`);
		for (const gap of gaps.slice(0, 30)) {
			lines.push(`- ${gap.selector ?? '(unknown selector)'}${gap.accessibleName ? ` ("${gap.accessibleName}")` : ''}${gap.suggested?.length ? ` — suggested categories: ${gap.suggested.join(', ')}` : ''}`);
		}
		if (gaps.length > 30) lines.push(`… and ${gaps.length - 30} more.`);
	}
	if (categoryGaps.length) {
		lines.push(`Category gaps: ${categoryGaps.length}`);
		for (const gap of categoryGaps) lines.push(`- ${gap.category}: ${gap.reason}`);
	}
	return lines.join('\n');
}

function renderDuplicates(views, batch) {
	const lines = ['## 6 · Duplicate analysis'];
	const duplicates = [
		...(views.flatMap(view => view.duplicates ?? [])),
		...((batch?.items ?? []).map(item => item.duplicate).filter(Boolean)),
	];
	if (!duplicates.length) {
		lines.push('No duplicate candidates were flagged.');
		return lines.join('\n');
	}
	const byKind = {};
	for (const dup of duplicates) byKind[dup.kind ?? 'unknown'] = (byKind[dup.kind ?? 'unknown'] ?? 0) + 1;
	lines.push(`Flagged: ${duplicates.length}`);
	for (const [kind, count] of Object.entries(byKind).sort()) lines.push(`- ${kind}: ${count}`);
	for (const dup of duplicates.filter(d => d.matches?.length).slice(0, 20)) {
		lines.push(`- ${dup.kind} → existing case(s): ${(dup.matches ?? []).join(', ')}`);
	}
	return lines.join('\n');
}

function renderReviewDecisions(views, batch) {
	const lines = ['## 7 · QA review decisions'];
	const decisions = (batch?.items ?? []).filter(item => item.reviewStatus && item.reviewStatus !== 'pending_review');
	if (!decisions.length) {
		lines.push('No review decisions were recorded yet for this batch.');
		return lines.join('\n');
	}
	for (const item of decisions) {
		const record = item.record ?? {};
		lines.push(`- "${record.title ?? `case #${(item.index ?? 0) + 1}`}" → ${item.reviewStatus}${item.reviewer ? ` (by ${item.reviewer})` : ''}${item.reviewedAt ? ` at ${item.reviewedAt}` : ''}`);
	}
	return lines.join('\n');
}

function renderGenerationErrors(views) {
	const lines = ['## 8 · Generation errors'];
	const issues = views.flatMap(view => view.result?.issues ?? []);
	const failed = views.filter(view => view.state === 'failed' || view.state === 'partially-completed');
	if (!issues.length && !failed.length) {
		lines.push('No generation errors were recorded.');
		return lines.join('\n');
	}
	for (const view of failed) lines.push(`- Job ended in state "${view.state}".`);
	for (const issue of issues.slice(0, 30)) lines.push(`- ${issue}`);
	if (issues.length > 30) lines.push(`… and ${issues.length - 30} more.`);
	return lines.join('\n');
}

function renderEvidenceReferences(views, batch) {
	const lines = ['## 9 · Evidence references'];
	const refs = new Set();
	for (const view of views) {
		for (const candidate of view.cases ?? []) {
			for (const ref of candidate.expected?.evidenceRefs ?? []) refs.add(ref);
		}
	}
	for (const item of batch?.items ?? []) {
		for (const ref of item.meta?.evidenceRefs ?? []) refs.add(ref);
	}
	if (!refs.size) {
		lines.push('No evidence references were recorded.');
		return lines.join('\n');
	}
	for (const ref of [...refs].sort().slice(0, 60)) lines.push(`- ${ref}`);
	return lines.join('\n');
}

function collectCases(views, batch) {
	const fromViews = views.flatMap(view => view.cases ?? []);
	const fromBatch = (batch?.items ?? []).map(item => ({
		title: item.record?.title, category: item.record?.category,
	}));
	return fromViews.length ? fromViews : fromBatch;
}
