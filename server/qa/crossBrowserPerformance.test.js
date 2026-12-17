/**
 * UCB-07 (#24466) — cross-browser performance comparison unit tests.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { perEnginePerformanceRows, compareMetricsAcrossEngines, buildCrossBrowserPerformance } from './crossBrowserPerformance.js';

const chromiumVitals = {
	paint: { fcpMs: 812.4 },
	lcp: { value: 1834.2, size: 42000 },
	cls: { value: 0.03 },
	inp: { value: 96, interactions: 4 },
	navigation: { ttfbMs: 180, dnsMs: 12, tcpMs: 20, tlsMs: 24, domContentLoadedMs: 900, loadMs: 1700, transferSize: 40000 },
	support: { paint: true, lcp: true, cls: true, inp: true, nav: true },
	limitations: []
};

// Firefox reality: no LCP / no event timing (INP).
const firefoxVitals = {
	paint: { fcpMs: 1020.1 },
	lcp: null,
	cls: { value: 0.12 },
	inp: null,
	navigation: { ttfbMs: 240, dnsMs: 30, tcpMs: 26, tlsMs: 40, domContentLoadedMs: 1100, loadMs: 2000, transferSize: 38000 },
	support: { paint: true, lcp: false, cls: true, inp: false, nav: true },
	limitations: ['lcp-unsupported', 'inp-unsupported']
};

test('rows: engine-stamped, lab-labeled, honest support per metric', () => {
	const rows = perEnginePerformanceRows([
		{ engine: 'chromium', vitals: chromiumVitals },
		{ engine: 'firefox', vitals: firefoxVitals },
		{ engine: 'edge', vitals: null }
	]);
	assert.equal(rows.length, 3);
	assert.ok(rows.every(r => r.lab === true));
	const ff = rows.find(r => r.engine === 'firefox');
	assert.equal(ff.metrics.fcp.valueMs, 1020);
	assert.equal(ff.metrics.lcp.valueMs, undefined);
	assert.match(ff.metrics.lcp.notCollected, /largest-contentful-paint unsupported/);
	assert.match(ff.metrics.inp.notCollected, /event timing unsupported/);
	assert.deepEqual(ff.limitations, ['lcp-unsupported', 'inp-unsupported']);
	const edge = rows.find(r => r.engine === 'edge');
	assert.equal(edge.collectorNotRun, true);
	assert.match(edge.metrics.fcp.notCollected, /not observed/);
	// navigation rides the row when present
	assert.equal(ff.navigation.ttfbMs, 240);
});

test('comparison: only metrics with ≥2 real values are compared', () => {
	const rows = perEnginePerformanceRows([
		{ engine: 'chromium', vitals: chromiumVitals },
		{ engine: 'firefox', vitals: firefoxVitals }
	]);
	const comparisons = compareMetricsAcrossEngines(rows);
	const byMetric = Object.fromEntries(comparisons.map(c => [c.metric, c]));
	// fcp: both have values → compared
	assert.equal(byMetric.fcp.compared, true);
	assert.equal(byMetric.fcp.slowest.engine, 'firefox');
	assert.equal(byMetric.fcp.fastest.engine, 'chromium');
	assert.equal(byMetric.fcp.spread.value, 208); // 1020 - 812 (rounded)
	assert.equal(byMetric.fcp.spread.unit, 'ms');
	// lcp: firefox unsupported → not compared, honest reason
	assert.equal(byMetric.lcp.compared, false);
	assert.match(byMetric.lcp.reason, /only 1 engine reported/);
	// cls: both → compared
	assert.equal(byMetric.cls.compared, true);
	assert.equal(byMetric.cls.slowest.engine, 'firefox');
	assert.equal(byMetric.cls.spread.unit, 'score');
	// inp: firefox unsupported → not compared
	assert.equal(byMetric.inp.compared, false);
	// every compared metric carries the lab note
	assert.match(byMetric.fcp.note, /not field data/);
});

test('build: null when fewer than 2 engines, lab: true when built', () => {
	assert.equal(buildCrossBrowserPerformance({ entries: [{ engine: 'chromium', vitals: chromiumVitals }] }), null);
	assert.equal(buildCrossBrowserPerformance({ entries: [] }), null);
	const report = buildCrossBrowserPerformance({ entries: [
		{ engine: 'chromium', vitals: chromiumVitals },
		{ engine: 'firefox', vitals: firefoxVitals }
	] });
	assert.ok(report);
	assert.equal(report.lab, true);
	assert.equal(report.label, 'Cross-browser performance (lab)');
	assert.equal(report.summary.engines, 2);
	// 2 of 4 metrics comparable (fcp, cls); lcp+inp honestly not
	assert.equal(report.summary.metricsCompared, 2);
	assert.equal(report.summary.metricsNotComparable, 2);
	assert.match(report.summary.note, /2 of 4 metrics comparable/);
	// per-engine observations reuse the Phase 10N classifier wording + thresholds
	const ffObs = report.perEngineObservations.find(o => o.engine === 'firefox');
	assert.ok(ffObs.observations.some(o => o.metric === 'cls' && o.severity === 'warning'), 'CLS 0.12 > 0.1 threshold flagged');
	assert.ok(ffObs.observations.some(o => o.metric === 'lcp' && /not collected/i.test(o.message)));
	// every observation is lab-labeled
	assert.ok(ffObs.observations.every(o => o.lab === true));
});

test('build: collector-not-run rows get an honest note, no fabricated values', () => {
	const report = buildCrossBrowserPerformance({ entries: [
		{ engine: 'chromium', vitals: chromiumVitals },
		{ engine: 'firefox', vitals: null }
	] });
	assert.ok(report);
	const ff = report.rows.find(r => r.engine === 'firefox');
	assert.equal(ff.collectorNotRun, true);
	const ffObs = report.perEngineObservations.find(o => o.engine === 'firefox');
	assert.match(ffObs.note, /did not run/);
	assert.deepEqual(ffObs.observations, []);
});

test('thresholds flow into the shared Phase 10N classifier defaults', () => {
	const report = buildCrossBrowserPerformance({
		entries: [
			{ engine: 'chromium', vitals: { ...chromiumVitals, lcp: { value: 3000, size: 1 } } },
			{ engine: 'firefox', vitals: firefoxVitals }
		],
		thresholds: { lcpWarningMs: 2500 }
	});
	const chrome = report.perEngineObservations.find(o => o.engine === 'chromium');
	assert.ok(chrome.observations.some(o => o.metric === 'lcp' && o.severity === 'warning' && /3000ms/.test(o.message)));
});
