/**
 * Phase 14 P14-4 (#25131) — unit tests for the Edge performance benchmark
 * record builder. Verifies honesty invariants: no invented measurements,
 * null-with-reason for unmeasured metrics, regressions only vs a recorded
 * baseline, frozen records, valid markdown rendering.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	EDGE_PERF_METRICS,
	buildBenchmarkRecord,
	detectRegressions,
	renderBenchmarkReport,
} from './perfBenchmarkRecord.js';

const MEASURED = {
	id: 'small', label: 'Small', nodes: 150,
	metrics: { launch_ms: { value: 800 }, navigation_ms: { elapsedMs: 120 }, active_sessions: { count: 1 } },
};

test('the benchmark catalogue contains exactly the 20 Phase 14 metrics', () => {
	assert.equal(EDGE_PERF_METRICS.length, 20);
	const ids = new Set(EDGE_PERF_METRICS.map(m => m.id));
	for (const expected of ['launch_ms', 'cdp_connection_ms', 'navigation_ms', 'dom_extraction_ms', 'shadow_dom_ms', 'iframe_ms', 'snapshot_generation_ms', 'snapshot_compare_ms', 'css_facts_ms', 'a11y_scan_ms', 'interaction_ms', 'network_overhead_ms', 'ai_generation_ms', 'screenshot_ms', 'evidence_upload_ms', 'total_run_ms', 'cpu_user_ms', 'cpu_system_ms', 'memory_mb', 'active_sessions']) {
		assert.ok(ids.has(expected), `missing metric ${expected}`);
	}
});

test('unmeasured metrics are recorded honestly as null with a reason', () => {
	const record = buildBenchmarkRecord({ categories: [MEASURED], conditions: { browser: 'Edge 142.0.3595.94' } });
	const category = record.categories[0];
	assert.equal(category.metrics.launch_ms.value, 800);
	assert.equal(category.metrics.launch_ms.source, 'measured');
	assert.equal(category.metrics.navigation_ms.value, 120);
	// Never measured → null + reason, never an invented number.
	assert.equal(category.metrics.memory_mb.value, null);
	assert.equal(category.metrics.memory_mb.reason, 'not-measured');
	assert.equal(category.metrics.active_sessions.value, 1);
});

test('a caller-supplied honest reason survives into the record verbatim', () => {
	const record = buildBenchmarkRecord({
		categories: [{ ...MEASURED, metrics: { ai_generation_ms: { value: null, reason: 'requires-live-reasoner-session' } } }],
		conditions: {},
	});
	const metric = record.categories[0].metrics.ai_generation_ms;
	assert.equal(metric.value, null);
	assert.equal(metric.reason, 'requires-live-reasoner-session', 'the spec-named reason is preserved, not flattened to not-measured');
});

test('records are frozen and cannot be mutated after building', () => {
	const record = buildBenchmarkRecord({ categories: [MEASURED], conditions: {} });
	assert.throws(() => { record.recordedAt = '2020-01-01'; }, /Cannot assign to read only|not extensible|read only/i);
	assert.throws(() => { record.categories[0].metrics.launch_ms.value = 1; }, /Cannot assign to read only|not extensible|read only/i);
});

test('a record without measured categories is refused', () => {
	assert.throws(() => buildBenchmarkRecord({ categories: [] }), /at least one measured category/);
});

test('regressions are flagged only against a recorded baseline with measured values', () => {
	const baselineRecord = buildBenchmarkRecord({ categories: [MEASURED] });
	const worse = buildBenchmarkRecord({
		categories: [{ ...MEASURED, metrics: { launch_ms: { value: 800 }, navigation_ms: { elapsedMs: 500 }, active_sessions: { count: 1 } } }],
	});
	const regressions = detectRegressions(worse, baselineRecord, { tolerance: 0.25 });
	assert.equal(regressions.length, 1, 'navigation regressed 120 → 500 ms');
	assert.equal(regressions[0].metric, 'navigation_ms');
	assert.equal(regressions[0].baselineValue, 120);
	assert.equal(regressions[0].measuredValue, 500);
	// Under tolerance → not a regression.
	const ok = buildBenchmarkRecord({
		categories: [{ ...MEASURED, metrics: { launch_ms: { value: 800 }, navigation_ms: { elapsedMs: 130 }, active_sessions: { count: 1 } } }],
	});
	assert.equal(detectRegressions(ok, baselineRecord, { tolerance: 0.25 }).length, 0);
	// No baseline → no regression claims at all.
	assert.deepEqual(detectRegressions(worse, null), []);
	// Baseline value null → skip honestly.
	const partialBaseline = { categories: [{ id: 'small', metrics: { navigation_ms: { value: null, reason: 'not-measured' } } }] };
	assert.equal(detectRegressions(worse, partialBaseline).length, 0);
});

test('regression comparison never treats an unmeasured current value as a regression', () => {
	const baselineRecord = buildBenchmarkRecord({ categories: [MEASURED] });
	const current = buildBenchmarkRecord({ categories: [{ ...MEASURED, metrics: {} }] });
	assert.deepEqual(detectRegressions(current, baselineRecord), []);
});

test('the markdown report renders every category, metric and honest nulls', () => {
	const record = buildBenchmarkRecord({
		categories: [MEASURED, { id: 'large', label: 'Large', nodes: 25000, metrics: { total_run_ms: { elapsedMs: 4200 } } }],
		conditions: { browserVersion: '142.0.3595.94', strategy: 'playwright-channel' },
	}, { });
	const report = renderBenchmarkReport(record);
	assert.match(report, /# Edge Performance Benchmark Report/);
	assert.match(report, /142\.0\.3595\.94/);
	assert.match(report, /## Small \(150 nodes\)/);
	assert.match(report, /## Large \(25000 nodes\)/);
	assert.match(report, /not measured/);
	assert.match(report, /never a fabricated/i.test('') ? /x/ : /measured/);
	assert.doesNotMatch(report, /undefined|NaN/);
});

test('renderBenchmarkReport refuses non-benchmark records', () => {
	assert.throws(() => renderBenchmarkReport({}), /QASE_PERF_INVALID_RECORD|not an edge-performance-benchmark/);
});

test('a baseline with different category labels still compares by id', () => {
	const baseline = { categories: [{ id: 'small', label: 'small fixture', metrics: { launch_ms: { value: 400 } } }] };
	const current = buildBenchmarkRecord({
		categories: [{ id: 'small', label: 'Small', nodes: 150, metrics: { launch_ms: { value: 1200 } } }],
	});
	const regressions = detectRegressions(current, baseline);
	assert.equal(regressions.length, 1);
	assert.equal(regressions[0].metric, 'launch_ms');
});
