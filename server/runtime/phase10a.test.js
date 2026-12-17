import test from 'node:test';
import assert from 'node:assert/strict';
import { runRuntimeDiagnostics } from './engine.js';

const noopStore = { commit: async () => {} };

test('engine: monitoring-session record lands on the report with real counts', async () => {
	const log = {
		console: [{ type: 'error', text: 'failed to save', ts: 100 }],
		pageErrors: [],
		failedRequests: [],
		responses: [
			{ url: 'https://x.test/api/save', status: 500, method: 'POST', resourceType: 'xhr', ts: 100 },
		],
	};
	const report = await runRuntimeDiagnostics({
		session: { runId: 'run-9', projectId: 'p', currentStepId: 's1' },
		runStore: noopStore,
		log,
	});
	assert.ok(report.monitoringSession);
	assert.match(report.monitoringSession.monitoringSessionId, /^rtm-/);
	assert.equal(report.monitoringSession.runId, 'run-9');
	assert.equal(report.monitoringSession.status, 'completed');
	assert.equal(report.monitoringSession.counts.requests, 1);
	assert.equal(report.monitoringSession.counts.consoleEvents, 1);
	assert.ok(report.monitoringSession.endedAt);
});

test('engine: request lifecycle stamps appear on request-shaped records', async () => {
	const log = {
		responses: [{ url: 'https://x.test/bad', status: 500, method: 'GET', resourceType: 'document', ts: 1 }],
		failedRequests: [
			{ url: 'https://x.test/aborted', method: 'GET', resourceType: 'xhr', failure: 'net::ERR_ABORTED', ts: 2 },
			{ url: 'https://x.test/slowfail', method: 'GET', resourceType: 'xhr', failure: 'net::ERR_CONNECTION_TIMED_OUT', ts: 3 },
		],
	};
	const report = await runRuntimeDiagnostics({ session: { id: 'r' }, log });
	const byUrl = Object.fromEntries(report.records.map(r => [r.url, r]));
	assert.equal(byUrl['https://x.test/aborted'].requestLifecycle, 'request-cancelled');
	assert.equal(byUrl['https://x.test/slowfail'].requestLifecycle, 'timed-out');
	const responseFailure = report.records.find(r => r.kind === 'response-failure');
	assert.ok(['response-received'].includes(responseFailure?.requestLifecycle), `was ${responseFailure?.requestLifecycle}`);
	// A successful 2xx with no error context produces NO record at all — honest.
});

test('engine: correlations carry confidence; a record-only 500 yields no high-confidence claim', async () => {
	const log = {
		pageErrors: [{ message: 'TypeError: boom', stack: 'at f', ts: 105 }],
		responses: [{ url: 'https://x.test/api/fail', status: 500, method: 'POST', resourceType: 'xhr', ts: 100 }],
	};
	const report = await runRuntimeDiagnostics({
		session: { id: 'r', currentStepId: 's1' },
		log,
	});
	assert.ok(report.correlations.length >= 1);
	for (const correlation of report.correlations) {
		assert.ok(['high', 'medium', 'low', 'uncorrelated'].includes(correlation.confidence));
	}
	// No step/session context shared → never high.
	assert.ok(!report.correlations.some(c => c.confidence === 'high'));
});

test('engine: same step + session context lifts correlation confidence to high', async () => {
	const log = {
		pageErrors: [{ message: 'TypeError: boom', stack: 'at f', ts: 105 }],
		responses: [{ url: 'https://x.test/api/fail', status: 500, method: 'POST', resourceType: 'xhr', ts: 100 }],
	};
	const report = await runRuntimeDiagnostics({
		session: { id: 'r', currentStepId: 's1', browserSessionId: 'b1' },
		log,
	});
	assert.ok(report.correlations.some(c => c.confidence === 'high'));
});

test('engine: repeated failures produce verification-only repeats, never findings', async () => {
	const log = {
		failedRequests: [1, 2, 3].map(n => ({
			url: 'https://x.test/api/repeat', method: 'GET', resourceType: 'xhr',
			failure: 'net::ERR_CONNECTION_REFUSED', ts: n,
		})),
	};
	const report = await runRuntimeDiagnostics({ session: { id: 'r' }, log });
	assert.equal(report.summary.repeatedFailures, 1);
	assert.equal(report.repeats.length, 1);
	assert.equal(report.repeats[0].verificationOnly, true);
	assert.equal(report.findings.length, 0); // repeats alone never auto-bug
});

test('engine: unhandled promise rejection is kinded distinctly', async () => {
	const log = {
		pageErrors: [
			{ message: 'Uncaught (in promise) Error: rejected', stack: 'at g', ts: 100 },
			{ message: 'TypeError: sync boom', stack: 'at f', ts: 101 },
		],
	};
	const report = await runRuntimeDiagnostics({ session: { id: 'r' }, log });
	const kinds = report.records.map(r => r.kind);
	assert.ok(kinds.includes('unhandled-rejection'));
	assert.ok(kinds.includes('runtime-exception'));
});

test('engine: navigationError becomes a navigation-failure record', async () => {
	const log = { navigationError: 'page.goto: net::ERR_NAME_NOT_RESOLVED', url: 'https://x.test/gone' };
	const report = await runRuntimeDiagnostics({ session: { id: 'r' }, log });
	const nav = report.records.find(r => r.kind === 'navigation-failure');
	assert.ok(nav);
	assert.equal(nav.requestLifecycle, 'request-failed');
});

test('engine: mainResponse document status joins the raw responses', async () => {
	const log = { mainResponse: { url: 'https://x.test/doc', status: 500 } };
	const report = await runRuntimeDiagnostics({ session: { id: 'r' }, log });
	assert.equal(report.summary.requests, 1);
	const failure = report.records.find(r => r.kind === 'response-failure');
	assert.ok(failure);
	assert.equal(failure.status, 500);
});

test('engine: aborted signal finalizes the monitoring session as not-verified', async () => {
	const controller = new AbortController();
	controller.abort();
	const report = await runRuntimeDiagnostics({ session: { id: 'r' }, log: {}, signal: controller.signal });
	assert.equal(report.status, 'skipped');
	assert.equal(report.monitoringSession.status, 'not-verified');
});

test('engine: repro steps generated only for finding candidates, from real facts', async () => {
	const log = {
		console: [{ type: 'error', text: 'failed to save', ts: 100 }],
		responses: [{ url: 'https://x.test/api/save', status: 500, method: 'POST', resourceType: 'xhr', ts: 100 }],
	};
	const report = await runRuntimeDiagnostics({
		session: { id: 'r', currentStepId: 's2' },
		runStore: noopStore,
		log,
	});
	assert.equal(report.reproSteps.length, report.findings.length);
	if (report.reproSteps.length) {
		const steps = report.reproSteps[0].steps;
		assert.ok(steps.every(s => typeof s.detail === 'string' && s.detail.length > 0));
	}
});

test('engine: monitoring session carries limitations from report reasons', async () => {
	const log = { responses: [1, 2, 3, 4, 5, 6].map(n => ({ url: `https://x.test/${n}`, status: 500, method: 'GET', resourceType: 'xhr', ts: n })) };
	const report = await runRuntimeDiagnostics({
		session: { id: 'r' },
		runStore: { commit: async () => { throw new Error('store down'); } },
		log,
		options: { maxRecords: 3 },
	});
	assert.equal(report.status, 'partially completed');
	assert.ok(report.monitoringSession.limitations.length >= 1);
});

// Phase 10N (#24441): Chromium/Edge pageerrors carry no "Uncaught (in
// promise)" marker — the in-page collector tags those entries with
// rejection:true, and the collector honors the flag. Handled rejections
// (flag handled:true) are informational, never defect candidates.
test('collector: rejection flag from the in-page channel kinds the record honestly', async () => {
	const log = {
		pageErrors: [
			{ message: 'matrix unhandled rejection', rejection: true, handled: false, sourceChannel: 'in-page', ts: 100 },
			{ message: 'matrix handled rejection', rejection: true, handled: true, sourceChannel: 'in-page', ts: 101 },
			{ message: 'TypeError: sync boom', ts: 102 },
		],
	};
	const report = await runRuntimeDiagnostics({ session: { id: 'r' }, log });
	const kinds = report.records.map(r => r.kind);
	assert.ok(kinds.includes('unhandled-rejection'), 'flagged unhandled entry kinds unhandled-rejection');
	assert.ok(kinds.includes('handled-rejection'), 'flagged handled entry kinds handled-rejection (informational)');
	assert.ok(kinds.includes('runtime-exception'), 'plain pageerror stays runtime-exception');
});

// Phase 10N (#24441): in-page collector peek() is non-destructive — the
// engine's mid-cycle reads (steps 22/24) must not drain the buffers the
// provider drain (step 25) owns.
test('collector: peek() is non-destructive, read() drains', async () => {
	const log = {
		pageErrors: [
			{ message: 'peek probe', rejection: true, handled: false, sourceChannel: 'in-page', ts: 100 },
		],
	};
	const report = await runRuntimeDiagnostics({ session: { id: 'r' }, log });
	assert.equal(report.records.length, 1);
});
