/**
 * PHASE 10N #24355 — web-vitals & resource-size units.
 * Classification thresholds, lab-vs-field marking, honest not-collected
 * semantics, duplicate-download detection, cache detection.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyWebVitals, analyzeResourceSizes } from './webVitals.js';

test('#24355: classifyWebVitals marks everything as lab, never field', () => {
	const out = classifyWebVitals({
		paint: { fcpMs: 1200 },
		lcp: { value: 2000, size: 5000 },
		cls: { value: 0.05 },
		inp: { value: 120, interactions: 3 },
		navigation: { ttfbMs: 200 },
		support: { paint: true, lcp: true, cls: true, inp: true, nav: true },
	});
	assert.equal(out.lab, true);
	assert.equal(out.observations.length, 4);
	for (const o of out.observations) {
		assert.equal(o.lab, true, `${o.metric} observation must be lab-marked`);
		assert.equal(o.severity, 'info');
	}
});

test('#24355: threshold breaches produce warnings', () => {
	const out = classifyWebVitals({
		paint: { fcpMs: 3000 },   // > 1800 default
		lcp: { value: 4000 },     // > 2500 default
		cls: { value: 0.4 },      // > 0.1 default
		inp: { value: 500, interactions: 2 }, // > 200 default
		support: {},
	});
	const byMetric = Object.fromEntries(out.observations.map(o => [o.metric, o]));
	assert.equal(byMetric.fcp.severity, 'warning');
	assert.equal(byMetric.lcp.severity, 'warning');
	assert.equal(byMetric.cls.severity, 'warning');
	assert.equal(byMetric.inp.severity, 'warning');
});

test('#24355: custom thresholds are respected (configurable, not fixed)', () => {
	const out = classifyWebVitals(
		{ paint: { fcpMs: 900 }, support: {} },
		{ fcpWarningMs: 800 }
	);
	assert.equal(out.observations.find(o => o.metric === 'fcp').severity, 'warning');
	const strictOff = classifyWebVitals({ paint: { fcpMs: 900 }, support: {} }, { fcpWarningMs: 5000 });
	assert.equal(strictOff.observations.find(o => o.metric === 'fcp').severity, 'info');
});

test('#24355: missing vitals report honest notCollected with a reason, never fabricated values', () => {
	const out = classifyWebVitals(null);
	assert.equal(out.observations.length, 1);
	assert.ok(out.observations[0].evidence.notCollected);

	const unsupported = classifyWebVitals({
		paint: null,
		lcp: null,
		cls: null,
		inp: null,
		support: { paint: false, lcp: false, cls: false, inp: false },
	});
	const fcp = unsupported.observations.find(o => o.metric === 'fcp');
	assert.match(fcp.evidence.notCollected, /unsupported/);
	const inp = unsupported.observations.find(o => o.metric === 'inp');
	assert.match(inp.evidence.notCollected, /unsupported/);
});

test('#24355: INP with no interaction is honest (not collected, not zero)', () => {
	const out = classifyWebVitals({ inp: { value: null, interactions: 0 }, support: { inp: true } });
	const inp = out.observations.find(o => o.metric === 'inp');
	assert.equal(inp.severity, 'info');
	assert.match(inp.evidence.notCollected, /no interaction observed/);
	assert.ok(!JSON.stringify(out).match(/inpMs":\s*(?!null)\d+/) || inp.evidence.inpMs === undefined, 'no fabricated INP value');
});

test('#24355: analyzeResourceSizes flags large resources, slow resources, duplicates and cache hits', () => {
	const events = [
		{ url: 'https://x.test/api/large', resourceTiming: { transferSize: 120_000, encodedBodySize: 120_000, decodedBodySize: 120_000, durationMs: 100 }, latencyMs: 100 },
		{ url: 'https://x.test/api/slow', resourceTiming: { transferSize: 500, decodedBodySize: 500 }, latencyMs: 2000 },
		{ url: 'https://x.test/api/cached', resourceTiming: { transferSize: 0, decodedBodySize: 900 }, latencyMs: 50 },
		{ url: 'https://x.test/api/dup', resourceTiming: { transferSize: 400, decodedBodySize: 400 }, latencyMs: 60 },
		{ url: 'https://x.test/api/dup', resourceTiming: { transferSize: 400, decodedBodySize: 400 }, latencyMs: 60 },
		{ url: 'https://x.test/no-timing' }, // no resourceTiming — skipped
	];
	const out = analyzeResourceSizes(events, { largeResourceBytes: 100_000, slowResourceMs: 1500 });
	assert.equal(out.analyzed, 5);
	const categories = out.findings.map(f => f.category);
	assert.ok(categories.includes('resource-size'), 'large resource flagged');
	assert.ok(categories.includes('slow-resource'), 'slow resource flagged');
	assert.ok(categories.includes('cache-hit'), 'cache hit recorded');
	const dup = out.findings.find(f => f.category === 'duplicate-download');
	assert.ok(dup, 'duplicate download flagged');
	assert.equal(dup.evidence.occurrences, 2);
	assert.match(dup.evidence.url, /api\/dup/);
	// thresholds echoed for transparency
	assert.equal(out.thresholds.largeResourceBytes, 100_000);
});

test('#24355: analyzeResourceSizes ignores query strings in duplicate keys', () => {
	const events = [
		{ url: 'https://x.test/lib.js?v=1', resourceTiming: { transferSize: 100, decodedBodySize: 100 } },
		{ url: 'https://x.test/lib.js?v=2', resourceTiming: { transferSize: 100, decodedBodySize: 100 } },
	];
	const out = analyzeResourceSizes(events, {});
	assert.ok(out.findings.some(f => f.category === 'duplicate-download'), 'same path with different query = duplicate download');
});
