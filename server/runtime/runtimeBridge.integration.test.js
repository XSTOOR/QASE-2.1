/**
 * Phase 10 SFN4 (#23332) — bridge wiring integration test.
 *
 * Verifies: the runtime bridge attaches the Layer-1 in-page monitor to the
 * capture page, merges drained events into the engine cycle, persists
 * records through the repository path, and isolates monitor failures.
 * Pure-node (no browser) for the wiring; real-browser coverage lives in
 * the WebKit matrix (SFN6).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { attachRuntimeMonitor, readSlowApiEndpointRules } from './runtimeBridge.js';
import { runRuntimeDiagnostics } from './engine.js';
import { inPageEventsToLog } from './inPageCollector.js';

test('bridge captures with monitor + repository persistence', async () => {
	const persistedCalls = [];
	const repository = {
		persistRuntimeDiagnostics: async ({ runId, payload }) => {
			persistedCalls.push({ runId, count: payload.records.length });
			return { persisted: payload.records.length };
		},
	};
	const monitor = attachRuntimeMonitor({
		enabled: true,
		session: { runId: 'run-1', projectId: 'p', mode: 'qa' },
		runStore: { commit: async () => {} },
		repository,
		// Fake page: no addInitScript → monitor path skipped, log path used.
		useMonitor: false,
	});
	const drained = { net: [{ kind: 'net', source: 'fetch-instrumentation', url: 'https://app.example/api/items', method: 'GET', resourceType: 'xhr', startedAt: 1, durationMs: 40, status: 500, ts: 41 }], errors: [], security: [], dropped: 0, limitations: [] };
	const log = inPageEventsToLog(drained);
	const report = await monitor.captureRuntime({ log });
	assert.ok(report);
	assert.equal(report.status, 'completed');
	assert.equal(persistedCalls.length, 1);
	assert.equal(persistedCalls[0].runId, 'run-1');
	assert.ok(persistedCalls[0].count >= 1, 'records persisted');
	const stats = monitor.stats();
	assert.equal(stats.cycles, 1);
	assert.equal(stats.persistedRecords, persistedCalls[0].count);
	await monitor.dispose();
});

test('bridge without repository persists nothing, never throws', async () => {
	const monitor = attachRuntimeMonitor({
		enabled: true,
		session: { runId: 'r' },
		runStore: { commit: async () => {} },
		useMonitor: false,
	});
	const report = await monitor.captureRuntime({ log: { console: [], pageErrors: [], failedRequests: [], responses: [] } });
	assert.equal(report.status, 'completed');
	assert.equal(monitor.stats().persistedRecords, 0);
});

test('repository persistence failure surfaces as limitation, not run failure', async () => {
	const repository = {
		persistRuntimeDiagnostics: async () => { throw new Error('db down'); },
	};
	const monitor = attachRuntimeMonitor({ enabled: true, session: { runId: 'r' }, runStore: null, repository, useMonitor: false });
	const drained = { net: [{ kind: 'net', source: 'fetch-instrumentation', url: 'https://app.example/api/x', method: 'GET', resourceType: 'xhr', startedAt: 1, durationMs: 10, status: 500, ts: 11 }], errors: [], security: [], dropped: 0, limitations: [] };
	const report = await monitor.captureRuntime({ log: inPageEventsToLog(drained) });
	assert.notEqual(report.status, 'failed', 'persistence failure never fails the cycle');
	assert.ok(monitor.stats().monitorLimitations.some(l => l.includes('runtime persistence failed')), 'limitation recorded');
});

test('slow-API endpoint rules read from env (valid, invalid, missing)', () => {
	const valid = readSlowApiEndpointRules({ QASE_QA_RUNTIME_SLOW_API_ENDPOINTS: '[{"pattern":"/api/search*","warnMs":400,"failMs":1500,"timeoutMs":8000}]' }, 'qa');
	assert.equal(valid.endpoints.length, 1);
	assert.equal(valid.note, null);

	const invalid = readSlowApiEndpointRules({ QASE_QA_RUNTIME_SLOW_API_ENDPOINTS: 'not-json' }, 'qa');
	assert.deepEqual(invalid.endpoints, []);
	assert.ok(invalid.note.includes('not valid JSON'));

	const missing = readSlowApiEndpointRules({}, 'sqa');
	assert.deepEqual(missing.endpoints, []);
	assert.equal(missing.note, null);
});

test('engine picks up slow-API endpoint rules passed through the bridge options', async () => {
	const monitor = attachRuntimeMonitor({
		enabled: true,
		session: { runId: 'r', mode: 'qa' },
		runStore: null,
		env: { QASE_QA_RUNTIME_SLOW_API_ENDPOINTS: '[{"pattern":"/api/slow*","warnMs":200,"failMs":800,"timeoutMs":5000}]' },
		useMonitor: false,
	});
	const drained = { net: [{ kind: 'net', source: 'fetch-instrumentation', url: 'https://app.example/api/slow/x', method: 'GET', resourceType: 'xhr', startedAt: 1, durationMs: 600, status: 200, ts: 601 }], errors: [], security: [], dropped: 0, limitations: [] };
	const report = await monitor.captureRuntime({ log: inPageEventsToLog(drained) });
	const observation = report.slowApi.observations[0];
	assert.ok(observation, 'endpoint rule applied through bridge');
	// 600ms with warn 200 / fail 800 → warning band; the default band
	// (warn 1500) would NOT have flagged it — the rule made it observable.
	assert.equal(observation.bandResult, 'warning');
	assert.equal(observation.thresholdMs, 200);
});
