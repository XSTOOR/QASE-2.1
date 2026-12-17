/**
 * Phase 14 P14-4 (#25131) — Edge performance benchmark record builder.
 *
 * Pure functions only: takes measured samples in, produces the frozen
 * benchmark record + markdown report. Every number in the record comes from
 * the caller's MEASURED samples — this module never invents, estimates, or
 * hard-codes a measurement. Samples missing a metric are recorded as
 * { value: null, reason: 'not-measured' } rather than fabricated.
 */

export const EDGE_PERF_BENCHMARK_VERSION = '1.0.0';

/** The 20 Phase 14 metrics (names stable; ordering is report order). */
export const EDGE_PERF_METRICS = Object.freeze([
	{ id: 'launch_ms', label: 'Edge launch' },
	{ id: 'cdp_connection_ms', label: 'CDP session establishment' },
	{ id: 'navigation_ms', label: 'Page navigation' },
	{ id: 'dom_extraction_ms', label: 'DOM extraction' },
	{ id: 'shadow_dom_ms', label: 'Shadow-DOM traversal' },
	{ id: 'iframe_ms', label: 'Iframe traversal' },
	{ id: 'snapshot_generation_ms', label: 'Snapshot generation' },
	{ id: 'snapshot_compare_ms', label: 'Snapshot comparison' },
	{ id: 'css_facts_ms', label: 'CSS layout facts' },
	{ id: 'a11y_scan_ms', label: 'Accessibility scan' },
	{ id: 'interaction_ms', label: 'Interaction execution' },
	{ id: 'network_overhead_ms', label: 'Network-runtime overhead' },
	{ id: 'ai_generation_ms', label: 'AI test generation' },
	{ id: 'screenshot_ms', label: 'Screenshot capture' },
	{ id: 'evidence_upload_ms', label: 'Evidence upload' },
	{ id: 'total_run_ms', label: 'Total run' },
	{ id: 'cpu_user_ms', label: 'CPU (user)' },
	{ id: 'cpu_system_ms', label: 'CPU (system)' },
	{ id: 'memory_mb', label: 'RSS memory' },
	{ id: 'active_sessions', label: 'Active sessions' },
]);

export function normalizeSampleId(id) {
	return String(id ?? '').trim().toLowerCase();
}

/** Coerce one measured value into the honest record shape. A caller may
 * attach an honest reason (e.g. 'requires-live-reasoner-session') to a
 * null value — it is preserved verbatim in the record. */
export function normalizeMeasuredMetric(value, { elapsedMs, count, reason = 'not-measured' } = {}) {
	if (value !== undefined && value !== null && Number.isFinite(Number(value))) {
		return { value: Number(value), source: 'measured' };
	}
	if (Number.isFinite(Number(elapsedMs))) {
		return { value: Number(elapsedMs), source: 'measured' };
	}
	if (Number.isFinite(Number(count))) {
		return { value: Number(count), source: 'measured' };
	}
	return { value: null, reason: String(reason) || 'not-measured' };
}

/**
 * Build the frozen benchmark record from measured samples.
 * @param {object} input
 * @param {Array<{id:string,label:string,nodes:number,metrics:object,conditions:object}>} input.categories
 * @param {object} input.conditions — host/browser conditions (measured facts)
 * @param {object} [input.baseline] — previously RECORDED baseline record
 */
export function buildBenchmarkRecord({ categories = [], conditions = {}, baseline = null } = {}) {
	if (!Array.isArray(categories) || categories.length === 0) {
		throw Object.assign(new TypeError('benchmark record requires at least one measured category'), { code: 'QASE_PERF_NO_SAMPLES' });
	}
	const normalizedCategories = categories.map(category => {
		const metrics = {};
		for (const { id } of EDGE_PERF_METRICS) {
			const raw = category.metrics?.[id];
			metrics[id] = normalizeMeasuredMetric(raw?.value, { elapsedMs: raw?.elapsedMs, count: raw?.count, reason: raw?.reason });
		}
		return {
			id: normalizeSampleId(category.id),
			label: String(category.label ?? category.id),
			nodes: Number(category.nodes) || null,
			metrics,
		};
	});
	const record = {
		version: EDGE_PERF_BENCHMARK_VERSION,
		recordedAt: new Date().toISOString(),
		kind: 'edge-performance-benchmark',
		conditions: conditions ?? {},
		categories: normalizedCategories,
	};
	if (baseline && Array.isArray(baseline.categories)) {
		record.regressions = detectRegressions(record, baseline);
	}
	return deepFreeze(record);
}

/** Freeze the record and everything reachable from it (defensive against
 * post-hoc edits to measured evidence). */
function deepFreeze(value) {
	if (value && typeof value === 'object' && !Object.isFrozen(value)) {
		Object.freeze(value);
		for (const key of Object.keys(value)) deepFreeze(value[key]);
	}
	return value;
}

/**
 * Flag regressions ONLY against a previously recorded baseline. A metric
 * regresses when the new measured value exceeds the baseline value by more
 * than the tolerance ratio. No baseline → no regression claims. Values that
 * are null on either side are skipped honestly (no comparison possible).
 */
export function detectRegressions(current, baseline, { tolerance = 0.25 } = {}) {
	const regressions = [];
	if (!baseline || !Array.isArray(baseline.categories)) return regressions;
	const baseByid = new Map(baseline.categories.map(c => [c.id, c]));
	for (const category of current.categories) {
		const baseCategory = baseByid.get(category.id);
		if (!baseCategory) continue;
		for (const { id } of EDGE_PERF_METRICS) {
			const now = category.metrics[id];
			const was = baseCategory.metrics?.[id];
			if (!now || now.value === null || !was || was.value === null) continue;
			// Count-style metrics (sessions) are not duration regressions.
			if (id === 'active_sessions') continue;
			if (now.value > was.value * (1 + tolerance)) {
				regressions.push({
					category: category.id,
					metric: id,
					baselineValue: was.value,
					measuredValue: now.value,
					tolerance,
					severity: now.value > was.value * (1 + tolerance * 4) ? 'significant' : 'moderate',
				});
			}
		}
	}
	return regressions;
}

/** Render the markdown benchmark report from a frozen record. */
export function renderBenchmarkReport(record) {
	if (!record || record.kind !== 'edge-performance-benchmark') {
		throw Object.assign(new TypeError('not an edge-performance-benchmark record'), { code: 'QASE_PERF_INVALID_RECORD' });
	}
	const lines = [];
	lines.push('# Edge Performance Benchmark Report (Phase 14 P14-4, #25131)');
	lines.push('');
	lines.push(`Recorded: ${record.recordedAt} — every value below was measured on this host with the real Microsoft Edge browser.`);
	lines.push('');
	lines.push('## Conditions');
	lines.push('');
	const conditions = record.conditions ?? {};
	for (const key of Object.keys(conditions)) {
		lines.push(`- **${key}**: ${conditions[key] === null || conditions[key] === undefined ? 'not recorded' : String(conditions[key])}`);
	}
	lines.push('');
	for (const category of record.categories) {
		lines.push(`## ${category.label} (${category.nodes ?? '?'} nodes)`);
		lines.push('');
		lines.push('| Metric | Measured (ms) | Source |');
		lines.push('| --- | --- | --- |');
		for (const { id, label } of EDGE_PERF_METRICS) {
			const metric = category.metrics[id];
			const value = metric.value === null ? 'not measured' : String(metric.value);
			lines.push(`| ${label} | ${value} | ${metric.source ?? metric.reason} |`);
		}
		lines.push('');
	}
	if (record.regressions && record.regressions.length > 0) {
		lines.push('## Regressions vs recorded baseline');
		lines.push('');
		lines.push('| Category | Metric | Baseline | Measured | Tolerance | Severity |');
		lines.push('| --- | --- | --- | --- | --- | --- |');
		for (const r of record.regressions) {
			lines.push(`| ${r.category} | ${r.metric} | ${r.baselineValue} | ${r.measuredValue} | +${Math.round(r.tolerance * 100)}% | ${r.severity} |`);
		}
		lines.push('');
	} else if (record.regressions) {
		lines.push('## Regressions vs recorded baseline');
		lines.push('');
		lines.push('None — no measured metric exceeded the tolerance band over the recorded baseline.');
		lines.push('');
	}
	lines.push('---');
	lines.push('');
	lines.push('_No timing target in this report is a pass/fail threshold: performance assertions in the test suite are behavioral (limits, cancellation, resource release). All numbers are honest recordings of this run._');
	return lines.join('\n');
}
