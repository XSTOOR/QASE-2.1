/**
 * Phase 10 SFN3 (#23331) — engine integration: in-page collector events flow
 * through the runtime engine with latency stamps, slow-API bands, and
 * security observations.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { runRuntimeDiagnostics } from './engine.js';
import { inPageEventsToLog } from './inPageCollector.js';

test('engine classifies in-page responses with latencyMs into slow-API bands', async () => {
	const drained = {
		net: [
			{ kind: 'net', source: 'fetch-instrumentation', url: 'https://app.example/api/search?q=x', method: 'GET', resourceType: 'xhr', startedAt: 1000, durationMs: 2400, status: 200, ts: 3400 },
			{ kind: 'net', source: 'fetch-instrumentation', url: 'https://app.example/api/items', method: 'GET', resourceType: 'xhr', startedAt: 2000, durationMs: 80, status: 200, ts: 2080 },
			{ kind: 'net', source: 'fetch-instrumentation', url: 'https://app.example/api/dead', method: 'GET', resourceType: 'xhr', startedAt: 3000, durationMs: 60, status: 500, ts: 3060 },
		],
		errors: [{ kind: 'uncaught', message: 'TypeError: boom', ts: 3100 }],
		security: [{ kind: 'mixed-content', url: 'http://insecure.example/a.png', state: 'loaded', ts: 1 }],
		dropped: 0, limitations: [],
	};
	const log = inPageEventsToLog(drained, { stepId: 's1' });
	const commits = [];
	const report = await runRuntimeDiagnostics({
		session: { runId: 'r1', projectId: 'p1', currentStepId: 's1' },
		runStore: { commit: async (session, type, payload) => { commits.push({ type, payload }); } },
		log,
		options: {
			slowApiEndpoints: [{ pattern: '/api/search*', warnMs: 400, failMs: 1500, timeoutMs: 8000 }],
		},
	});
	assert.equal(report.status, 'completed');
	// slow-API observation for search under its strict endpoint rule.
	const search = report.slowApi.observations.find(o => o.url.includes('/api/search'));
	assert.ok(search, 'search slow observation present');
	assert.equal(search.bandResult, 'failure');
	assert.equal(search.latencyMs, 2400);
	assert.ok(report.slowApi.summary.passed >= 1, 'fast item response passed');
	// 500 response classified with lifecycle.
	const dead = report.records.find(r => r.url?.includes('/api/dead'));
	assert.ok(dead, '500 response classified into a record');
	assert.equal(dead.class, 'request-failed (server)');
	// Security observations surfaced.
	assert.equal(report.security.summary.mixedContentState, 'loaded');
	assert.equal(report.summary.securityObservations, 1);
	// Persistence: records committed as runtime-diagnostic entries.
	assert.ok(commits.length > 0);
	assert.ok(commits.every(c => c.type === 'runtime-diagnostic'));
});

test('engine stays honest without latency stamps (browser-layer-only log)', async () => {
	const log = { console: [], pageErrors: [{ message: 'old', ts: 1 }], failedRequests: [], responses: [{ url: 'https://app.example/api/x', status: 200, method: 'GET', resourceType: 'xhr', ts: 1 }] };
	const report = await runRuntimeDiagnostics({ session: { runId: 'r' }, runStore: null, log });
	assert.equal(report.slowApi.summary.notObservable, 1);
	assert.ok(report.slowApi.limitations.some(l => l.includes('no request latencies observable')));
});

test('engine slow-API band from default configuration applies when no endpoints match', async () => {
	const drained = {
		net: [{ kind: 'net', source: 'fetch-instrumentation', url: 'https://app.example/api/other', method: 'GET', resourceType: 'xhr', startedAt: 1, durationMs: 5200, status: 200, ts: 5201 }],
		errors: [], security: [], dropped: 0, limitations: [],
	};
	const log = inPageEventsToLog(drained);
	const report = await runRuntimeDiagnostics({ session: { runId: 'r' }, runStore: null, log });
	// Default band: warn 1500 / fail 5000 / timeout 30000 → 5200ms is 'failure'.
	const observation = report.slowApi.observations[0];
	assert.equal(observation.bandResult, 'failure');
	assert.equal(observation.severity, 'low');
});
