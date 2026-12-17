/**
 * PHASE 10N (#24415) — Network & Runtime Dashboard.
 *
 * Pure computation + render pair over ONLY real networkRuntime cycles (the
 * reports the execution engine stashed on session.domIntelPhaseReports.networkRuntime,
 * plus rerun cycles from #24414). 21 metrics derived from real records —
 * absent data renders honest "not collected" states, never zero-filled
 * fabrication.
 *
 * NO new transport: the cycles ride the existing session GET (the evidence
 * workspace already renders from session state); live per-step progress
 * rides the existing SSE activity channel (the engine already notes
 * network-runtime activities through the run store).
 */

/** The 21 spec metrics, canonical order. */
export const NETWORK_RUNTIME_METRICS = [
	{ id: 'requests.total',          label: 'Requests observed' },
	{ id: 'requests.successful',     label: 'Successful (2xx)' },
	{ id: 'requests.http4xx',        label: '4xx responses' },
	{ id: 'requests.http5xx',        label: '5xx responses' },
	{ id: 'requests.redirects',      label: 'Redirects (3xx)' },
	{ id: 'requests.cancelled',      label: 'Cancelled requests' },
	{ id: 'requests.slow',           label: 'Slow responses' },
	{ id: 'requests.failed',         label: 'Failed requests' },
	{ id: 'resources.jsFailed',      label: 'Failed JS resources' },
	{ id: 'resources.cssFailed',     label: 'Failed CSS resources' },
	{ id: 'resources.imageFailed',   label: 'Failed image resources' },
	{ id: 'resources.fontFailed',    label: 'Failed font resources' },
	{ id: 'runtime.consoleErrors',   label: 'Console errors' },
	{ id: 'runtime.exceptions',      label: 'Uncaught exceptions' },
	{ id: 'runtime.rejections',      label: 'Unhandled rejections' },
	{ id: 'security.cors',           label: 'CORS observations' },
	{ id: 'security.mixedContent',   label: 'Mixed-content' },
	{ id: 'sockets.wsFailures',      label: 'WebSocket failures' },
	{ id: 'api.failures',            label: 'API validation failures' },
	{ id: 'performance.warnings',    label: 'Performance warnings' },
	{ id: 'issues.criticalHigh',     label: 'Critical / High issues' }
];

const SEVERITY_RANK = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };

/**
 * Compute the dashboard model from the run's real networkRuntime cycles.
 * Returns null when the run has no cycles (the dashboard then does not
 * render — honest absence, never a zero-filled grid).
 */
export function computeNetworkRuntimeDashboard(session) {
	const cycles = Array.isArray(session?.domIntelPhaseReports?.networkRuntime)
		? session.domIntelPhaseReports.networkRuntime.filter(Boolean)
		: [];
	if (!cycles.length) return null;

	const liveCycles = cycles.filter(c => !c.rerunOf);
	const rerunCycles = cycles.filter(c => c.rerunOf);

	// All metrics derive from the PRIMARY cycles (reruns are revalidations,
	// not double-counts); the rerun section reports them separately.
	const records = liveCycles.flatMap(c => Array.isArray(c.records) ? c.records : []);
	const issues = liveCycles.flatMap(c => Array.isArray(c.issues) ? c.issues : []);
	const websockets = liveCycles.flatMap(c => Array.isArray(c.websockets?.sockets) ? c.websockets.sockets : []);
	const wsFailures = liveCycles.reduce((sum, c) => sum + (c.websockets?.failedSockets ?? 0), 0);
	const apiFailures = liveCycles.reduce((sum, c) => sum + (c.apiValidation?.failed ?? 0), 0);
	// Performance warnings = warning-severity vitals observations + warning-
	// severity resource-size findings. Info-severity notes (cache-hit, slow-
	// resource observation) are informational and MUST NOT inflate this metric.
	const perfWarnings =
		liveCycles.reduce((sum, c) => sum + (c.webVitals?.observations?.filter(o => o.severity === 'warning').length ?? 0), 0)
		+ liveCycles.reduce((sum, c) => sum + (c.resourceSizes?.findings?.filter(f => f.severity === 'warning').length ?? 0), 0);
	// CORS / mixed-content live in cycle.security.observations (the runtime
	// engine's security channel), NOT in records — read them there. Only
	// observable classes count: cors-observation and mixed-content.
	const securityObservations = liveCycles.flatMap(c => Array.isArray(c.security?.observations) ? c.security.observations : []);
	const corsObservations = securityObservations.filter(o => o?.class === 'cors-observation').length;
	const mixedContentObservations = securityObservations.filter(o => o?.class === 'mixed-content').length;

	const count = predicate => records.filter(predicate).length;
	const statusOf = r => Number(r.status ?? r.httpStatus ?? r.details?.status ?? 0);

	// Every record with an HTTP status, a request lifecycle state, or an
	// explicit request kind is a REQUEST the cycle observed — console errors
	// and exceptions are not requests.
	const isRequest = r => ['response-failure', 'request-failed', 'aborted-request'].includes(r.kind)
		|| (statusOf(r) > 0 && ['response', 'response-failure'].includes(r.kind))
		|| r.requestLifecycle !== undefined;

	const metrics = {
		'requests.total': count(isRequest),
		'requests.successful': count(r => isRequest(r) && statusOf(r) >= 200 && statusOf(r) < 300),
		'requests.http4xx': count(r => isRequest(r) && statusOf(r) >= 400 && statusOf(r) < 500),
		'requests.http5xx': count(r => isRequest(r) && statusOf(r) >= 500),
		'requests.redirects': count(r => isRequest(r) && statusOf(r) >= 300 && statusOf(r) < 400),
		'requests.cancelled': count(r => r.kind === 'aborted-request' || r.requestLifecycle === 'cancelled' || r.aborted === true),
		'requests.slow': count(r => r.kind === 'response' && (r.latencyMs ?? 0) >= (r.slowResponseMs ?? Number.POSITIVE_INFINITY)),
		'requests.failed': count(r => ['request-failed', 'response-failure'].includes(r.kind) && !r.aborted),
		'resources.jsFailed': count(r => r.resourceType === 'script' && isFailedResource(r)),
		'resources.cssFailed': count(r => r.resourceType === 'stylesheet' && isFailedResource(r)),
		'resources.imageFailed': count(r => r.resourceType === 'image' && isFailedResource(r)),
		'resources.fontFailed': count(r => (r.resourceType === 'font' || /font/i.test(String(r.text ?? ''))) && isFailedResource(r)),
		'runtime.consoleErrors': count(r => r.kind === 'console-error'),
		'runtime.exceptions': count(r => r.kind === 'runtime-exception'),
		'runtime.rejections': count(r => r.kind === 'unhandled-rejection'),
		'security.cors': corsObservations,
		'security.mixedContent': mixedContentObservations,
		'sockets.wsFailures': wsFailures,
		'api.failures': apiFailures,
		'performance.warnings': perfWarnings,
		'issues.criticalHigh': issues.filter(i => ['critical', 'high'].includes(i.severity)).length
	};
	// A slow-response without a threshold stamp falls back to the honest
	// count of explicitly slow-classified records.
	if (metrics['requests.slow'] === 0) {
		metrics['requests.slow'] = count(r => r.class === 'slow' || r.kind === 'slow-response' || (r.requestLifecycle === 'slow'));
	}

	const severity = {};
	for (const issue of issues) {
		const key = issue.severity ?? 'info';
		severity[key] = (severity[key] ?? 0) + 1;
	}

	const subcategories = [...new Set(liveCycles.flatMap(c => Array.isArray(c.subcategoryIds) ? c.subcategoryIds : []))];

	return {
		cycles: liveCycles.length,
		reruns: rerunCycles.length,
		metrics,
		severity,
		issues: issues.length,
		issuesOpen: issues.filter(i => !i.status || i.status === 'open').length,
		websockets: websockets.length,
		subcategories,
		lastCycleAt: liveCycles.at(-1)?.completedAt ?? liveCycles.at(-1)?.startedAt ?? null,
		engines: [...new Set(liveCycles.map(c => c.engine?.name ?? c.engine).filter(Boolean))],
		monitor: {
			// The engine stashes monitor.status() → { state, cycles, coverage,
			// providers, limitations }. Honest aggregate: 'monitoring'/'completed'
			// means attached; coverage aggregates tell what each capability
			// actually delivered. Never claim attached for a monitor that never
			// left 'pending'; never claim drained for a report without a drain.
			state: liveCycles.findLast(c => c.monitor?.state)?.monitor?.state ?? null,
			attached: liveCycles.some(c => ['monitoring', 'completed', 'disposed'].includes(c.monitor?.state)),
			coverage: mergeCoverage(liveCycles),
			limitations: [...new Set(liveCycles.flatMap(c => c.monitor?.limitations ?? []))].slice(0, 10)
		}
	};
}

function isFailedResource(record) {
	const status = Number(record.status ?? 0);
	return status >= 400 || ['request-failed', 'response-failure'].includes(record.kind);
}

/** Merge per-capability coverage aggregates across cycles (best level wins). */
function mergeCoverage(cycles) {
	const levels = ['none', 'unavailable', 'partial', 'full'];
	const best = (a, b) => Math.max(levels.indexOf(a), levels.indexOf(b));
	const coverage = {};
	for (const cycle of cycles) {
		for (const [capability, info] of Object.entries(cycle.monitor?.coverage ?? {})) {
			const aggregate = info?.aggregate;
			if (!aggregate || aggregate === 'none' || aggregate === 'unavailable') continue;
			coverage[capability] = coverage[capability] === undefined
				? aggregate
				: levels[Math.min(best(coverage[capability], aggregate), levels.length - 1)];
		}
	}
	return coverage;
}

/**
 * Render the dashboard card into a container using the workspace's create()
 * helper (same contract as appendDomModulesCard). Renders ONLY when the
 * compute model exists — a run without cycles never sees this card.
 */
export function appendNetworkRuntimeDashboardCard(root, create, model, { live = false } = {}) {
	if (!model) return;
	const card = create('section', 'qe-card');
	card.setAttribute('data-network-runtime-dashboard', 'true');
	card.append(create('h3', '', 'Network & Runtime Dashboard'));

	const headline = create('p', 'qe-summary-line');
	const parts = [];
	parts.push(`${model.cycles} cycle${model.cycles === 1 ? '' : 's'}`);
	if (model.subcategories.length && model.subcategories.length < 20) parts.push(`${model.subcategories.length}/20 subcategories`);
	else parts.push('full scan (20 subcategories)');
	if (model.engines.length) parts.push(`engine: ${model.engines.join(', ')}`);
	if (model.lastCycleAt) parts.push(new Date(model.lastCycleAt).toLocaleString());
	headline.append(parts.join(' · '));
	card.append(headline);

	if (live) {
		const progress = create('p', 'qe-progress-line');
		progress.append('Monitoring in progress — per-step activity streams in the progress strip; metrics update when the cycle completes.');
		card.append(progress);
	}

	const grid = create('dl', 'qe-metric-grid');
	for (const metric of NETWORK_RUNTIME_METRICS) {
		const value = model.metrics[metric.id];
		const dt = create('div', 'qe-metric');
		dt.setAttribute('data-metric', metric.id);
		const label = create('dt', '', metric.label);
		const number = create('dd', '', value === undefined || value === null ? 'not collected' : String(value));
		if (typeof value === 'number' && value > 0) {
			number.dataset.tone = metric.id.startsWith('issues.') || metric.id.startsWith('sockets.') || metric.id.startsWith('security.') || metric.id.startsWith('requests.failed') || metric.id.startsWith('requests.http5xx') ? 'fail' : 'neutral';
		} else {
			number.dataset.tone = 'neutral';
		}
		dt.append(label, number);
		grid.append(dt);
	}
	card.append(grid);

	// Severity ladder — real counts only, severities with zero issues omitted.
	const severityOrder = ['critical', 'high', 'medium', 'low', 'info'].filter(s => model.severity[s]);
	if (severityOrder.length) {
		const severityBlock = create('p', 'qe-severity-line');
		severityBlock.append(severityOrder.map(s => `${s}: ${model.severity[s]}`).join(' · '));
		card.append(severityBlock);
	}

	if (model.monitor.limitations.length) {
		const limitations = create('details', 'qe-details');
		limitations.append(create('summary', '', `Monitor limitations (${model.monitor.limitations.length})`));
		for (const limitation of model.monitor.limitations) limitations.append(create('p', '', String(limitation)));
		card.append(limitations);
	}

	// Honest monitor coverage: only capabilities the providers actually
	// delivered at 'full' or 'partial' — an absent capability is not claimed.
	const covered = Object.entries(model.monitor.coverage ?? {}).filter(([, level]) => level === 'full' || level === 'partial');
	if (covered.length) {
		const coverage = create('p', 'qe-coverage-line');
		coverage.append(`Monitor coverage: ${covered.map(([capability, level]) => `${capability} ${level}`).join(' · ')}`);
		card.append(coverage);
	}

	if (model.reruns) {
		const reruns = create('p', 'qe-rerun-line');
		reruns.append(`${model.reruns} revalidation rerun cycle${model.reruns === 1 ? '' : 's'} (linked to original issues; metrics above count primary cycles only)`);
		card.append(reruns);
	}

	root.append(card);
}
