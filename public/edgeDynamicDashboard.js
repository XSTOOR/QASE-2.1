'use strict';
/**
 * PHASE 09 (#24368) — Edge Dynamic DOM & Animation Dashboard.
 *
 * Pure computation + render pair over ONLY the real edgeDynamic cycles the
 * execution engine stashed on session.domIntelPhaseReports.edgeDynamic
 * (server/edgeDyn/runner.js output: { dynamicVersion, status, subcategories,
 * summary }). Metrics derive from the per-route cycleReport summary blocks
 * (server/dynamic/engine.js runDynamicTests) — absent data renders honest
 * "not collected" states, never zero-filled fabrication.
 *
 * NO new transport: cycles ride the existing session GET (the evidence
 * workspace already renders from session state); live per-subcategory
 * progress rides the existing SSE activity channel (qa_edge_dynamic tool
 * activities, noted through the run store in P3).
 *
 * Rendered as a workspace card via the evidence workspace's create(tag,
 * className, text) factory — same contract as networkRuntimeDashboard.js.
 */

/** Spec metrics for the dashboard, canonical order. Values are honest
 *  sums over the run's real route cycle reports. */
export const EDGE_DYN_METRICS = [
	{ id: 'routes.total',           label: 'Scenario pages monitored' },
	{ id: 'routes.completed',       label: 'Completed scenarios' },
	{ id: 'routes.failed',          label: 'Failed scenarios' },
	{ id: 'dom.monitoredElements',  label: 'Elements monitored' },
	{ id: 'dom.mutations',          label: 'Total DOM changes' },
	{ id: 'dom.events',             label: 'Mutation events' },
	{ id: 'rendering.delayed',      label: 'Delayed rendering events' },
	{ id: 'loading.failures',       label: 'Loading-state failures' },
	{ id: 'animation.events',       label: 'Animation observations' },
	{ id: 'animation.defects',      label: 'Animation failures' },
	{ id: 'layout.shifts',          label: 'Detected layout shifts' },
	{ id: 'layout.stabilitySamples', label: 'Layout stability samples' },
	{ id: 'lazy.candidates',        label: 'Lazy-loading candidates' },
	{ id: 'components.detected',    label: 'Dynamic components detected' },
	{ id: 'spa.navigations',        label: 'SPA navigations' },
	{ id: 'issues.criticalHigh',    label: 'Critical / High findings' },
	{ id: 'issues.findings',        label: 'Total findings' },
	{ id: 'issues.informational',   label: 'Informational observations' },
	{ id: 'duration.totalMs',       label: 'Execution duration (ms)', raw: true }
];
// #24914: freeze the canonical metric list and each entry — labels and ids
// are part of the spec contract, not mutable display state.
Object.freeze(EDGE_DYN_METRICS);
for (const metric of EDGE_DYN_METRICS) Object.freeze(metric);

/**
 * Compute the dashboard model from the run's real edgeDynamic cycles.
 * Returns null when the run has no cycles (the dashboard then does not
 * render — honest absence, never a zero-filled grid).
 */
export function computeEdgeDynamicDashboard(session) {
	const cycles = Array.isArray(session?.domIntelPhaseReports?.edgeDynamic)
		? session.domIntelPhaseReports.edgeDynamic.filter(Boolean)
		: [];
	if (!cycles.length) return null;

	// Every route's cycleReport summary (the real per-page numbers).
	const routes = cycles.flatMap(cycle => (cycle.subcategories ?? []).flatMap(
		sub => (sub.routes ?? []).map(route => ({ subcategoryId: sub.subcategoryId, ...route }))
	));
	const liveRoutes = routes.filter(r => !r.rerunOf);
	const summaries = liveRoutes.map(r => r.summary ?? {}).filter(Boolean);

	const sum = key => summaries.reduce((total, s) => total + (s[key] ?? 0), 0);
	const routeReports = liveRoutes.map(r => r.cycleReport).filter(Boolean);
	const allFindings = routeReports.flatMap(r => Array.isArray(r.findings) ? r.findings : []);

	// Monitored elements: mutation groups + components detected + lifecycle
	// events are the engine's real element-activity counters.
	const monitoredElements = sum('events') + sum('componentsDetected') + sum('lifecycleEvents');

	const metrics = {
		'routes.total': liveRoutes.length,
		'routes.completed': liveRoutes.filter(r => r.status === 'completed').length,
		'routes.failed': liveRoutes.filter(r => r.status === 'failed').length,
		'dom.monitoredElements': monitoredElements,
		'dom.mutations': sum('mutations'),
		'dom.events': sum('events'),
		'rendering.delayed': sum('renderingObservations'),
		'loading.failures': sum('stuckStates'),
		'animation.events': sum('animationEvents'),
		// #24914: count animation-class findings directly. (The old
		// `sum('lifecycleEvents') && count` form short-circuited to 0 when
		// no lifecycle events were recorded, masking real findings.)
		'animation.defects': allFindings.filter(f => f.category === 'animation').length,
		'layout.shifts': sum('layoutShiftEntries'),
		'layout.stabilitySamples': sum('layoutStabilitySamples'),
		'lazy.candidates': sum('lazyCandidates'),
		'components.detected': sum('componentsDetected'),
		'spa.navigations': sum('spaNavigations'),
		'issues.criticalHigh': allFindings.filter(f => ['critical', 'high', 'Critical', 'High'].includes(f.severity)).length,
		'issues.findings': allFindings.length,
		'issues.informational': liveRoutes.reduce((total, r) => {
			const info = Object.entries(r.summary?.classCounts ?? {}).filter(([name]) => name === 'Informational').reduce((t, [, v]) => t + v, 0);
			return total + info;
		}, 0),
		'duration.totalMs': routeReports.reduce((total, r) => {
			const started = Date.parse(r.startedAt ?? '');
			const completed = Date.parse(r.completedAt ?? '');
			return total + (Number.isFinite(started) && Number.isFinite(completed) && completed > started ? completed - started : 0);
		}, 0)
	};

	const severity = {};
	for (const finding of allFindings) {
		const key = String(finding.severity ?? 'info').toLowerCase();
		severity[key] = (severity[key] ?? 0) + 1;
	}

	const subcategoryStatuses = [];
	for (const cycle of cycles) {
		for (const sub of cycle.subcategories ?? []) {
			subcategoryStatuses.push({
				subcategoryId: sub.subcategoryId,
				status: sub.status,
				routes: sub.routes?.length ?? 0,
				findings: sub.findings ?? 0,
				note: sub.note ?? null
			});
		}
	}

	// Brand identity: from the FIRST real route cycleReport runContext (P1)
	// — null when no branded binary ran (plain engine run), never invented.
	const brandRunContext = liveRoutes.map(r => r.cycleReport?.runContext).find(rc => rc?.browserName) ?? null;

	return {
		cycles: cycles.length,
		status: cycles.at(-1)?.status ?? null,
		routes: liveRoutes.length,
		reruns: routes.length - liveRoutes.length,
		metrics,
		severity,
		findings: allFindings.length,
		falsePositiveRisks: liveRoutes.filter(r => r.falsePositiveRisk).length,
		subcategoryStatuses,
		optionsApplied: cycles.at(-1)?.summary?.optionsApplied ?? null,
		lastCycleAt: null,
		brand: brandRunContext ? {
			browserName: brandRunContext.browserName ?? null,
			browserBrand: brandRunContext.browserBrand ?? null,
			browserEngine: brandRunContext.browserEngine ?? null,
			browserVersion: brandRunContext.browserVersion ?? null,
			brandFallback: brandRunContext.brandFallback ?? false
		} : null
	};
}

/** Render the dashboard card (same contract as appendNetworkRuntimeDashboardCard). */
export function appendEdgeDynamicDashboardCard(root, create, model, { live = false } = {}) {
	if (!model) return;
	const card = create('section', 'qe-card');
	card.setAttribute('data-edge-dynamic-dashboard', 'true');
	card.append(create('h3', '', 'Edge Dynamic DOM & Animation Dashboard'));

	const headline = create('p', 'qe-summary-line');
	const parts = [];
	parts.push(`${model.routes} scenario page${model.routes === 1 ? '' : 's'}`);
	if (model.status) parts.push(`status: ${model.status}`);
	const subCount = model.subcategoryStatuses.length;
	if (subCount && subCount < 20) parts.push(`${subCount}/20 subcategories`);
	else if (subCount) parts.push('full scan (20 subcategories)');
	if (model.brand?.browserName) parts.push(`browser: ${model.brand.browserName}${model.brand.brandFallback ? ' (fallback binary)' : ''}`);
	headline.append(parts.join(' · '));
	card.append(headline);

	if (live) {
		const progress = create('p', 'qe-progress-line');
		progress.append('Monitoring in progress — per-subcategory activity streams in the progress strip; metrics update when the cycle completes.');
		card.append(progress);
	}

	const grid = create('dl', 'qe-metric-grid');
	for (const metric of EDGE_DYN_METRICS) {
		const value = model.metrics[metric.id];
		const cell = create('div', 'qe-metric');
		cell.setAttribute('data-metric', metric.id);
		const label = create('dt', '', metric.label);
		const number = create('dd', '', value === undefined || value === null ? 'not collected' : String(value));
		if (typeof value === 'number' && value > 0) {
			number.dataset.tone = metric.id.startsWith('issues.') || metric.id.startsWith('routes.failed') || metric.id.startsWith('loading.') || metric.id.startsWith('animation.defects') ? 'fail' : 'neutral';
		} else {
			number.dataset.tone = 'neutral';
		}
		cell.append(label, number);
		grid.append(cell);
	}
	card.append(grid);

	// Severity ladder — real counts only, non-zero severities.
	const severityOrder = ['critical', 'high', 'medium', 'low', 'info'].filter(s => model.severity[s]);
	if (severityOrder.length) {
		const severityBlock = create('p', 'qe-severity-line');
		severityBlock.append(severityOrder.map(s => `${s}: ${model.severity[s]}`).join(' · '));
		card.append(severityBlock);
	}

	// Per-subcategory execution status (honest statuses only).
	if (model.subcategoryStatuses.length) {
		const subs = create('details', 'qe-details');
		subs.append(create('summary', '', `Subcategory execution (${model.subcategoryStatuses.length})`));
		for (const sub of model.subcategoryStatuses) {
			const line = create('p', '', `${sub.subcategoryId ?? 'unknown'} — ${sub.status}${sub.findings ? `, ${sub.findings} finding(s)` : ''}${sub.note ? ` (${sub.note})` : ''}`);
			subs.append(line);
		}
		card.append(subs);
	}

	// Run options actually applied (server clamped values).
	if (model.optionsApplied && Object.keys(model.optionsApplied).length) {
		const options = create('p', 'qe-coverage-line');
		options.append(`Options applied: ${Object.entries(model.optionsApplied).map(([k, v]) => `${k}=${v}`).join(' · ')}`);
		card.append(options);
	}

	// Honest false-positive-risk surface: clean fixtures that produced
	// findings are flagged, never hidden.
	if (model.falsePositiveRisks) {
		const fp = create('p', 'qe-rerun-line');
		fp.append(`${model.falsePositiveRisks} scenario(s) produced findings on expected-behavior pages (flagged for noise-rule review, not verified defects).`);
		card.append(fp);
	}

	if (model.reruns) {
		const reruns = create('p', 'qe-rerun-line');
		reruns.append(`${model.reruns} revalidation rerun scenario${model.reruns === 1 ? '' : 's'} (linked to original findings; metrics above count primary scenarios only)`);
		card.append(reruns);
	}

	root.append(card);
}
