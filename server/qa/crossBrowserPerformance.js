/**
 * UCB-07 (#24466) — cross-browser performance comparison.
 *
 * Compares LAB web-vitals collected per engine on REAL browser sessions
 * (the same PerformanceObserver-based collector Phase 10N built — reused
 * via installWebVitalsCollector, never duplicated). Every value is:
 *  - engine-stamped and LAB-labeled (measured inside a synthetic QASE
 *    session — NEVER presented as production field data);
 *  - honest about support: a metric the engine did not expose reads
 *    notCollected with the reason from the collector's support flags
 *    (e.g. Firefox does not expose 'largest-contentful-paint'; INP/event
 *    timing is Chromium-only in practice). No value is fabricated.
 *
 * Thresholds default to the Phase 10N networkRuntime values (FCP 1800ms,
 * LCP 2500ms, CLS 0.1, INP 200ms) via the shared classifyWebVitals — and
 * remain overridable by callers passing an explicit `thresholds` object
 * (the production call uses the shared defaults).
 *
 * Pure computation — no browser work, no I/O, no model calls.
 */

import { classifyWebVitals } from '../networkRuntime/webVitals.js';

const ENGINE_LABELS = { chromium: 'Chromium', edge: 'Microsoft Edge', firefox: 'Firefox', webkit: 'WebKit (Safari engine)' };

const round = (value, digits = 0) => {
	const n = Number(value);
	if (!Number.isFinite(n)) return null;
	const f = 10 ** digits;
	return Math.round(n * f) / f;
};

/**
 * Read the per-engine vitals the fan-out cycle collected. Input shape per
 * engine: { engine, vitals, support?, limitations? } where `vitals` is the
 * drained collector snapshot (may be null — honest absence).
 */
export function perEnginePerformanceRows(entries = []) {
	return entries
		.filter(entry => entry && typeof entry.engine === 'string')
		.map(entry => {
			const vitals = entry.vitals ?? null;
			const row = {
				engine: entry.engine,
				label: ENGINE_LABELS[entry.engine] ?? entry.engine,
				lab: true,
				metrics: {
					fcp: vitals?.paint?.fcpMs != null ? { valueMs: round(vitals.paint.fcpMs) } : { notCollected: vitals?.support?.paint === false ? 'paint timing unsupported by this engine' : 'not observed in this session' },
					lcp: vitals?.lcp?.value != null ? { valueMs: round(vitals.lcp.value), elementSize: vitals.lcp.size ?? null } : { notCollected: vitals?.support?.lcp === false ? 'largest-contentful-paint unsupported by this engine' : 'no LCP candidate observed' },
					cls: vitals?.cls?.value != null ? { value: vitals.cls.value } : { notCollected: vitals?.support?.cls === false ? 'layout-shift unsupported by this engine' : 'no layout shifts observed' },
					inp: vitals?.inp?.value != null ? { valueMs: round(vitals.inp.value), interactions: vitals.inp.interactions ?? 0 } : { notCollected: vitals?.support?.inp === false ? 'event timing unsupported by this engine' : 'no interaction observed in the monitoring window' }
				},
				navigation: vitals?.navigation ? {
					ttfbMs: round(vitals.navigation.ttfbMs),
					dnsMs: round(vitals.navigation.dnsMs),
					tcpMs: round(vitals.navigation.tcpMs),
					tlsMs: round(vitals.navigation.tlsMs),
					domContentLoadedMs: round(vitals.navigation.domContentLoadedMs),
					loadMs: round(vitals.navigation.loadMs)
				} : null
			};
			if (entry.vitals === null || entry.vitals === undefined) row.collectorNotRun = true;
			// limitations ride the drained snapshot (readWebVitals returns
			// them); also accept the entry-level list the cycle may record.
			const limitations = [...(Array.isArray(vitals?.limitations) ? vitals.limitations : []), ...(Array.isArray(entry.limitations) ? entry.limitations : [])];
			if (limitations.length) row.limitations = [...new Set(limitations)].slice(0, 12);
			return row;
		});
}

/**
 * Metric-level comparison across engines. Only compares metrics where
 * ≥2 engines have a REAL value; anything else is a support/absence note.
 * The verdict per metric is descriptive (slowest engine, spread) — never
 * a pass/fail judgment; thresholds live in the per-engine classification.
 */
export function compareMetricsAcrossEngines(rows = []) {
	const enginesWithValues = rows.filter(row => row && !row.collectorNotRun);
	const metrics = ['fcp', 'lcp', 'cls', 'inp'];
	const comparisons = [];
	for (const metric of metrics) {
		const observed = enginesWithValues
			.map(row => {
				const m = row.metrics?.[metric];
				return m && (m.valueMs != null || m.value != null) ? { engine: row.engine, label: row.label, value: m.valueMs ?? m.value, unit: metric === 'cls' ? 'score' : 'ms' } : null;
			})
			.filter(Boolean);
		if (observed.length < 2) {
			comparisons.push({
				metric,
				compared: false,
				reason: observed.length === 0
					? 'no engine reported this metric'
					: `only ${observed.length} engine reported this metric — a comparison needs at least 2`
			});
			continue;
		}
		const values = observed.map(o => o.value);
		const slowest = observed.reduce((a, b) => (b.value > a.value ? b : a));
		const fastest = observed.reduce((a, b) => (b.value < a.value ? b : a));
		comparisons.push({
			metric,
			compared: true,
			engines: observed.map(o => ({ engine: o.engine, label: o.label, value: o.value, unit: o.unit })),
			slowest: { engine: slowest.engine, label: slowest.label, value: slowest.value, unit: slowest.unit },
			fastest: { engine: fastest.engine, label: fastest.label, value: fastest.value, unit: fastest.unit },
			spread: { value: round(slowest.value - fastest.value), unit: slowest.unit },
			note: `Lab measurement across ${observed.length} engine(s); synthetic session — not field data.`
		});
	}
	return comparisons;
}

/**
 * Build the cross-browser performance section for the run report. Returns
 * null when fewer than 2 engines collected anything (nothing fabricated).
 * Threshold observations per engine reuse classifyWebVitals (the Phase 10N
 * classifier) so thresholds and wording stay identical across features.
 */
export function buildCrossBrowserPerformance({ entries = [], thresholds = {} } = {}) {
	const rows = perEnginePerformanceRows(entries, thresholds);
	if (rows.length < 2) return null;
	const comparisons = compareMetricsAcrossEngines(rows);
	const perEngineObservations = rows.map(row => ({
		engine: row.engine,
		label: row.label,
		...(row.collectorNotRun
			? { note: 'The performance collector did not run in this engine cycle.', observations: [] }
			: { observations: classifyWebVitals(entries.find(e => e.engine === row.engine)?.vitals ?? null, thresholds).observations })
	}));
	const comparedCount = comparisons.filter(c => c.compared).length;
	return {
		lab: true,
		label: 'Cross-browser performance (lab)',
		engines: rows.map(r => r.engine),
		rows,
		comparisons,
		perEngineObservations,
		summary: {
			engines: rows.length,
			metricsCompared: comparedCount,
			metricsNotComparable: comparisons.length - comparedCount,
			note: comparedCount
				? `${comparedCount} of ${comparisons.length} metrics comparable across ≥2 engines; the rest lack engine support (honest absence, never imputed).`
				: 'No metric was reported by at least 2 engines — comparison not possible; per-engine support notes below.'
		}
	};
}
