import test from 'node:test';
import assert from 'node:assert/strict';
import { createLatencyTracker, classifyRoute, classifyFallback } from './middleware.js';

test('routes are classified: lightweight / standard / long-running', () => {
	assert.equal(classifyRoute('/api/sessions/abc-123').class, 'lightweight');
	assert.equal(classifyRoute('/api/health').class, 'lightweight');
	assert.equal(classifyRoute('/api/sessions/abc/state').class, 'lightweight');
	assert.equal(classifyRoute('/api/analytics/trends').class, 'standard');
	assert.equal(classifyRoute('/api/sessions').class, 'long-running');
	assert.equal(classifyRoute('/api/sqa/sessions').class, 'long-running');
	assert.equal(classifyRoute('/api/safari/connect').class, 'long-running');
	assert.equal(classifyRoute('/api/sessions/abc-123/report.md').class, 'long-running');
	assert.equal(classifyRoute('/api/sessions/abc-123/qa-evidence').class, 'long-running');
	assert.equal(classifyRoute('/api/sessions/abc-123/artifacts').class, 'long-running');
});

test('classifyFallback collapses unmatched concrete URLs into stable route keys', () => {
	assert.equal(classifyFallback('/api/sessions/abc-123'), '/api/sessions/:id');
	assert.equal(classifyFallback('/api/sessions/abc-123/report.md'), '/api/sessions/:id/report');
	assert.equal(classifyFallback('/api/sessions'), '/api/sessions');
	assert.equal(classifyFallback('/api/nope/nothing-here'), 'unmatched');
	assert.equal(classifyFallback('/api/sessions/abc-123/network-runtime-report'), 'unmatched');
});

test('percentiles computed from real measured samples; met/missed honest', () => {
	const tracker = createLatencyTracker();
	// 20 samples at 100ms, 2 at 900ms → p95 above the 300ms lightweight target
	for (let i = 0; i < 20; i++) tracker.record('/api/sessions/x', 100);
	tracker.record('/api/sessions/x', 900);
	tracker.record('/api/sessions/x', 950);
	// a fully-in-target route recorded BEFORE the report snapshot
	for (let i = 0; i < 50; i++) tracker.record('/api/health', 40);
	const report = tracker.report();
	const route = report.routes.find(r => r.route === '/api/sessions/x');
	assert.equal(route.samples, 22);
	assert.equal(route.p50, 100);
	assert.equal(route.met, false); // honest MISS: p95 950 > 300
	const health = report.routes.find(r => r.route === '/api/health');
	assert.equal(health.met, true);
	assert.equal(health.p95, 40);
	assert.equal(report.lightweightTargetSummary.routesMissed, 1);
	assert.equal(report.lightweightTargetSummary.routesMet, 1);
});

test('routes with no samples report met=null — never a claimed pass', () => {
	const tracker = createLatencyTracker();
	const report = tracker.report();
	assert.deepEqual(report.routes, []);
	assert.equal(report.lightweightTargetSummary.routesMeasured, 0);
	const tracker2 = createLatencyTracker();
	tracker2.record('/api/health', 50);
	// class exists but zero samples on another route never appears as measured
	const r2 = tracker2.report();
	assert.equal(r2.routes.length, 1);
});

test('long-running routes are excluded from the 300ms lightweight target', () => {
	const tracker = createLatencyTracker();
	for (let i = 0; i < 10; i++) tracker.record('/api/sessions', 15_000);
	const report = tracker.report();
	const route = report.routes.find(r => r.route === '/api/sessions');
	assert.equal(route.class, 'long-running');
	assert.equal(route.targetMs, 10_000);
	assert.equal(route.met, false); // vs the ACK target, honestly
	assert.equal(report.lightweightTargetSummary.routesMeasured, 0); // not counted against 300ms
});

test('memory is bounded: ring caps at 200 samples, route table at 300 routes', () => {
	const tracker = createLatencyTracker();
	for (let i = 0; i < 1000; i++) tracker.record('/api/health', i % 50);
	const route = tracker.report().routes.find(r => r.route === '/api/health');
	assert.equal(route.samples, 200); // ring limit
	for (let i = 0; i < 400; i++) tracker.record(`/api/x${i}`, 10);
	const report = tracker.report();
	assert.equal(report.routes.length, 300);
	assert.equal(report.droppedRoutes > 0, true); // overflow counted, never silent
});

test('middleware measures real duration and sets the honest header', async () => {
	const { createServer } = await import('node:http');
	const tracker = createLatencyTracker();
	const wrapped = createServer((request, response) => {
		const next = () => {
			setTimeout(() => { response.writeHead(200); response.end('ok'); }, 25);
		};
		tracker.middleware()(request, response, next);
	});
	await new Promise(resolve => wrapped.listen(0, '127.0.0.1', resolve));
	try {
		const response = await fetch(`http://127.0.0.1:${wrapped.address().port}/api/health`);
		assert.equal(response.status, 200);
		const header = response.headers.get('x-qase-latency-ms');
		assert.ok(header !== null && Number(header) >= 20, `header carries measured value, got ${header}`);
		const report = tracker.report();
		assert.equal(report.routes.length, 1);
		assert.ok(report.routes[0].p50 >= 20);
	} finally {
		await new Promise(resolve => wrapped.close(resolve));
	}
});

test('invalid durations are rejected, never recorded as 0 or negative', () => {
	const tracker = createLatencyTracker();
	assert.equal(tracker.record('/api/health', NaN), null);
	assert.equal(tracker.record('/api/health', -5), null);
	assert.equal(tracker.record('/api/health', 'fast'), null);
	assert.equal(tracker.report().routes.length, 0);
});
