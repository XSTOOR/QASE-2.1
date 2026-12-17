/**
 * Phase 10 SFN3 (#23331) — slow-API bands + security classification tests.
 *
 * Covers: default band, per-endpoint glob rules, first-match-wins, invalid
 * rules ignored + limitation, strict band ordering, not-observable honesty,
 * mixed-content states, CSP/SRI disposition, observable-only CORS.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { compileSlowApiThresholds, bandForUrl, classifyLatency, classifySlowApi, SLOW_API_BANDS } from './slowApi.js';
import { classifySecurityEvents, classifyCorsFromFailures, resolveMixedContentState, SECURITY_CLASSES, SECURITY_STATES } from './securityClasses.js';

test('default band applies when no endpoints configured', () => {
	const { compiled, defaultBand, limitations } = compileSlowApiThresholds({});
	assert.equal(compiled.length, 0);
	assert.equal(defaultBand.warnMs, 1500);
	assert.equal(defaultBand.failMs, 5000);
	assert.equal(defaultBand.timeoutMs, 30000);
	assert.deepEqual(limitations, []);
});

test('per-endpoint glob rules match URLs, first match wins', () => {
	const { compiled, defaultBand } = compileSlowApiThresholds({
		endpoints: [
			{ pattern: '/api/search*', warnMs: 400, failMs: 1500, timeoutMs: 8000 },
			{ pattern: '/api/**', warnMs: 1000, failMs: 4000, timeoutMs: 20000 },
		],
	});
	assert.equal(bandForUrl('https://app.example/api/search?q=x', { compiled, defaultBand }).warnMs, 400);
	assert.equal(bandForUrl('https://app.example/api/items', { compiled, defaultBand }).warnMs, 1000);
	assert.equal(bandForUrl('https://app.example/other', { compiled, defaultBand }).warnMs, 1500);
});

test('invalid rules are ignored and recorded, never applied', () => {
	const { compiled, limitations } = compileSlowApiThresholds({
		endpoints: [
			{ pattern: '', warnMs: 1, failMs: 2, timeoutMs: 3 },
			{ pattern: '/ok*', warnMs: 500, failMs: 100, timeoutMs: 3000 }, // not increasing
			{ pattern: '/bad*', warnMs: -1, failMs: 2, timeoutMs: 3 },
			{ pattern: '/good*', warnMs: 100, failMs: 200, timeoutMs: 300 },
		],
	});
	assert.equal(compiled.length, 1);
	assert.equal(compiled[0].pattern, '/good*');
	assert.equal(limitations.length, 3);
});

test('classifyLatency resolves strict bands', () => {
	const band = { warnMs: 100, failMs: 500, timeoutMs: 1000 };
	assert.equal(classifyLatency(50, band), 'passed');
	assert.equal(classifyLatency(100, band), 'passed');
	assert.equal(classifyLatency(101, band), 'warning');
	assert.equal(classifyLatency(500, band), 'warning');
	assert.equal(classifyLatency(501, band), 'failure');
	assert.equal(classifyLatency(1000, band), 'failure');
	assert.equal(classifyLatency(1001, band), 'timeout');
	assert.equal(classifyLatency(null, band), 'not-observable');
	assert.equal(classifyLatency(undefined, band), 'not-observable');
});

test('classifySlowApi counts bands and emits informational observations only', () => {
	const result = classifySlowApi([
		{ url: 'https://a.example/api/fast', latencyMs: 100 },
		{ url: 'https://a.example/api/warn', latencyMs: 1700 },
		{ url: 'https://a.example/api/fail', latencyMs: 6000 },
		{ url: 'https://a.example/api/timeout', latencyMs: 40000 },
		{ url: 'https://a.example/api/unknown' },
	]);
	assert.equal(result.summary.passed, 1);
	assert.equal(result.summary.warning, 1);
	assert.equal(result.summary.failure, 1);
	assert.equal(result.summary.timeout, 1);
	assert.equal(result.summary.notObservable, 1);
	assert.equal(result.observations.length, 3);
	for (const observation of result.observations) {
		assert.equal(observation.informational, true, 'slow API is never an auto-defect');
	}
	assert.equal(result.observations.find(o => o.bandResult === 'timeout').severity, 'medium');
});

test('classifySlowApi honors per-endpoint thresholds over the default', () => {
	const result = classifySlowApi([
		{ url: 'https://a.example/api/search?q=1', latencyMs: 600 },
		{ url: 'https://a.example/api/items', latencyMs: 600 },
	], { endpoints: [{ pattern: '/api/search*', warnMs: 400, failMs: 1500, timeoutMs: 8000 }] });
	const search = result.observations.find(o => o.url.includes('/api/search'));
	assert.ok(search, 'search flagged under its strict endpoint rule');
	assert.equal(search.bandResult, 'warning');
	assert.ok(!result.observations.some(o => o.url.includes('/api/items')), 'items passes under the default band');
});

test('per-endpoint rules make latency observable where the default band would miss it', () => {
	const result = classifySlowApi([
		{ url: 'https://a.example/api/critical', latencyMs: 600 },
	], { endpoints: [{ pattern: '/api/critical', warnMs: 300, failMs: 900, timeoutMs: 5000 }] });
	assert.equal(result.summary.warning, 1);
	assert.ok(result.observations.length === 1);
});

test('no latencies at all → honest limitation, empty observations', () => {
	const result = classifySlowApi([{ url: 'https://a.example/api/x' }, { url: 'https://a.example/api/y' }]);
	assert.equal(result.observations.length, 0);
	assert.ok(result.limitations.some(l => l.includes('no request latencies observable')), 'limitation surfaced');
});

test('mixed content observed only when actually loaded', () => {
	const result = classifySecurityEvents([
		{ kind: 'mixed-content', url: 'http://insecure.example/a.png', state: 'loaded', ts: 1 },
	]);
	assert.equal(result.summary.mixedContentLoaded, 1);
	assert.equal(result.observations[0].class, SECURITY_CLASSES.MIXED_CONTENT);
	assert.equal(result.observations[0].state, SECURITY_STATES.LOADED);
	assert.equal(result.observations[0].informational, true);
});

test('CSP and SRI violations distinguished with disposition', () => {
	const result = classifySecurityEvents([
		{ kind: 'spv', directive: 'script-src', blockedUrl: 'https://evil.example/x.js', disposition: 'enforce', statusCode: 200, ts: 2 },
		{ kind: 'spv', directive: 'require-sri-for', blockedUrl: 'https://cdn.example/lib.js', disposition: 'report', statusCode: 200, ts: 3 },
	]);
	assert.equal(result.summary.cspViolations, 1);
	assert.equal(result.summary.sriViolations, 1);
	const csp = result.observations.find(o => o.class === SECURITY_CLASSES.CSP_VIOLATION);
	assert.equal(csp.state, SECURITY_STATES.ENFORCED);
	const sri = result.observations.find(o => o.class === SECURITY_CLASSES.SRI_VIOLATION);
	assert.equal(sri.state, SECURITY_STATES.REPORTED);
	assert.equal(sri.severity, 'info');
});

test('empty security channel is an honest limitation, not a pass', () => {
	const result = classifySecurityEvents([]);
	assert.equal(result.observations.length, 0);
	assert.ok(result.limitations.some(l => l.includes('empty is not a pass')));
});

test('CORS observation from cross-origin failure evidence only', () => {
	const observations = classifyCorsFromFailures([
		{ url: 'https://other.example/api', failure: 'TypeError: NetworkError when attempting to fetch resource', pageOrigin: 'https://app.example' },
		{ url: 'https://app.example/api', failure: 'TypeError: NetworkError when attempting to fetch resource', pageOrigin: 'https://app.example' },
		{ url: 'https://other.example/api', failure: 'AbortError', pageOrigin: 'https://app.example' },
	]);
	assert.equal(observations.length, 1, 'only cross-origin network-refused failures observed');
	assert.equal(observations[0].class, SECURITY_CLASSES.CORS_OBSERVATION);
	assert.ok(observations[0].evidence.includes('possible CORS'), 'never confirmed');
});

test('mixed-content state resolution is evidence-based', () => {
	assert.equal(resolveMixedContentState([{ kind: 'mixed-content', state: 'loaded' }], 'https://a.example/').state, SECURITY_STATES.LOADED);
	assert.equal(resolveMixedContentState([], 'https://a.example/').state, SECURITY_STATES.NOT_OBSERVABLE);
	assert.equal(resolveMixedContentState([], 'http://a.example/').state, SECURITY_STATES.NOT_OBSERVABLE);
});

test('SLOW_API_BANDS vocabulary is frozen and complete', () => {
	assert.deepEqual([...SLOW_API_BANDS], ['passed', 'warning', 'failure', 'timeout']);
});
