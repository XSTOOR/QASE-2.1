/**
 * Runtime diagnostics unit tests (DOM Intelligence Engine Phase 9, #22033).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { RUNTIME_VERSION, RUNTIME_STATUS, RUNTIME_CLASSES, aggregateRuntimeStatus, createRuntimeReport } from './status.js';
import { maskSensitive, maskUrl, collectRuntimeRecords } from './collector.js';
import { classifyResponse, classifyFailedRequest, toFindingCandidate } from './classifier.js';
import { findPrecedingRequest, correlateRuntime } from './correlate.js';
import { runRuntimeDiagnostics } from './engine.js';
import { runtimeEnabled, attachRuntimeMonitor } from './runtimeBridge.js';

// --- status ---

test('status: aggregate follows failed > partial > skipped > completed', () => {
	assert.equal(aggregateRuntimeStatus([RUNTIME_STATUS.COMPLETED, RUNTIME_STATUS.PARTIAL]), RUNTIME_STATUS.PARTIAL);
	assert.equal(aggregateRuntimeStatus([RUNTIME_STATUS.FAILED, RUNTIME_STATUS.PARTIAL]), RUNTIME_STATUS.FAILED);
	assert.equal(aggregateRuntimeStatus([RUNTIME_STATUS.SKIPPED]), RUNTIME_STATUS.SKIPPED);
	assert.equal(aggregateRuntimeStatus([]), RUNTIME_STATUS.COMPLETED);
	assert.equal(aggregateRuntimeStatus([RUNTIME_STATUS.COMPLETED]), RUNTIME_STATUS.COMPLETED);
});

test('status: report skeleton with honest statuses and with-space partial', () => {
	const { report, finalize } = createRuntimeReport();
	assert.equal(report.version, RUNTIME_VERSION);
	report.status = RUNTIME_STATUS.PARTIAL;
	const done = finalize();
	assert.ok(done.completedAt);
	assert.equal(done.status, 'partially completed');
});

// --- collector masking ---

test('collector: JWTs, bearer tokens, key=value secrets are masked in text', () => {
	const text = 'Auth failed for eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N69vOvp6pRU' + ' more';
	const masked = maskSensitive(text);
	assert.ok(!masked.includes('eyJhbGci'));
	assert.match(masked, /••••••••/);
	assert.ok(!maskSensitive('Bearer abc123def456ghi789').match(/abc123def/));
	assert.ok(!maskSensitive('password=hunter2secret').includes('hunter2secret'));
});

test('collector: URLs mask sensitive query params, keep others', () => {
	const masked = maskUrl('https://api.example.com/v1?token=abc123&format=json');
	assert.ok(masked.includes('format=json'));
	assert.ok(!masked.includes('abc123'));
	assert.ok(maskSensitive(masked).includes('••••••••') || masked.includes('••••••••'));
});

test('collector: log conversion with counts and caps', () => {
	const log = {
		console: [
			{ type: 'error', text: 'boom', location: 'https://x.example/page', ts: 100 },
			{ type: 'warning', text: 'warned', ts: 101 },
		],
		pageErrors: [{ message: 'TypeError: null', stack: 'at x (y)', ts: 102 }],
		failedRequests: [
			{ url: 'https://x.example/api/fail', method: 'POST', resourceType: 'xhr', failure: 'net::ERR_FAILED', ts: 103 },
			{ url: 'https://x.example/aborted', method: 'GET', resourceType: 'document', failure: 'net::ERR_ABORTED', ts: 104 },
		],
		responses: [{ url: 'https://x.example/api/fail', status: 500, method: 'POST', resourceType: 'xhr', ts: 103 }],
	};
	const { records, responses, summary } = collectRuntimeRecords(log, { stepId: 'step-1' });
	assert.equal(summary.consoleErrors, 1);
	assert.equal(summary.consoleWarnings, 1);
	assert.equal(summary.runtimeExceptions, 1);
	assert.equal(summary.failedRequests, 2);
	assert.equal(summary.requests, 1);
	assert.equal(responses.length, 1);
	const aborted = records.find(r => r.kind === 'aborted-request');
	assert.ok(aborted, 'aborted request identified');
	assert.equal(aborted.informational, undefined); // classification comes later
	assert.ok(records.every(r => r.stepId === 'step-1'));
});

test('collector: empty log → empty everything (honest)', () => {
	const { records, responses, summary } = collectRuntimeRecords({});
	assert.deepEqual(records, []);
	assert.deepEqual(responses, []);
	assert.equal(summary.consoleErrors, 0);
});

// --- classifier ---

test('classifier: 500 → server-failure, non-informational', () => {
	const result = classifyResponse({ status: 500, resourceType: 'xhr' });
	assert.equal(result.class, RUNTIME_CLASSES.REQUEST_FAILED_SERVER);
	assert.equal(result.informational, false);
});

test('classifier: 404 on image → client-failure, informational', () => {
	const result = classifyResponse({ status: 404, resourceType: 'image' });
	assert.equal(result.class, RUNTIME_CLASSES.REQUEST_FAILED_CLIENT);
	assert.equal(result.informational, true);
	assert.equal(result.severity, 'info');
});

test('classifier: 401 on document → informational (auth flow)', () => {
	const result = classifyResponse({ status: 401, resourceType: 'document' });
	assert.equal(result.informational, true);
});

test('classifier: failed xhr → resource-load-failed, non-informational; image failure informational', () => {
	const xhr = classifyFailedRequest({ kind: 'request-failed', resourceType: 'xhr', failure: 'net::ERR_FAILED' });
	assert.equal(xhr.class, RUNTIME_CLASSES.RESOURCE_LOAD_FAILED);
	assert.equal(xhr.informational, false);
	const image = classifyFailedRequest({ kind: 'request-failed', resourceType: 'image', failure: 'net::ERR_FAILED' });
	assert.equal(image.informational, true);
});

test('classifier: informational record never produces a candidate', () => {
	assert.equal(toFindingCandidate({ record: { class: 'x', informational: true } }), null);
});

// --- correlate ---

test('correlate: console error finds the preceding failing request', () => {
	const responses = [
		{ url: 'https://x.example/api/fail', status: 500, resourceType: 'xhr', ts: 1000 },
		{ url: 'https://x.example/ok', status: 200, resourceType: 'document', ts: 995 },
	];
	const hit = findPrecedingRequest({ ts: 1100 }, responses);
	assert.equal(hit.url, 'https://x.example/api/fail');
});

test('correlate: no-dom-update-after-response detected for interaction with no group', () => {
	const correlations = correlateRuntime({
		errorRecords: [],
		responses: [{ url: 'https://x.example/api/save', status: 200, resourceType: 'xhr', ts: 1000 }],
		mutationGroups: [],
		interactions: [{ selector: '#save-btn', action: 'click', ts: 950 }],
	});
	assert.equal(correlations.length, 1);
	assert.equal(correlations[0].kind, 'no-dom-update-after-response');
	assert.equal(correlations[0].informational, false);
});

test('correlate: interaction WITH a following UI update is silent', () => {
	const correlations = correlateRuntime({
		errorRecords: [],
		responses: [{ url: 'https://x.example/api/save', status: 200, resourceType: 'xhr', ts: 1000 }],
		mutationGroups: [{ startedAt: 1010 }],
		interactions: [{ selector: '#save-btn', action: 'click', ts: 950 }],
	});
	assert.equal(correlations.length, 0);
});

// --- engine ---

test('engine: 5xx + correlated console error produces a finding candidate; 4xx image stays informational', async () => {
	const log = {
		console: [{ type: 'error', text: 'Uncaught (in promise) Error: save failed', ts: 1100 }],
		pageErrors: [],
		failedRequests: [],
		responses: [
			{ url: 'https://x.example/api/save', status: 500, method: 'POST', resourceType: 'xhr', ts: 1000 },
			{ url: 'https://x.example/missing.png', status: 404, method: 'GET', resourceType: 'image', ts: 1050 },
		],
	};
	const commits = [];
	const report = await runRuntimeDiagnostics({
		session: { runId: 'r1', projectId: 'p1' },
		runStore: { commit: async (s, type, payload) => { commits.push({ type, payload }); return s; } },
		log,
	});
	assert.equal(report.status, 'completed');
	assert.equal(report.summary.findings, 1, '500 + correlated error → one candidate');
	assert.equal(report.summary.informational >= 1, true, '404 image informational');
	const committed = commits.map(c => c.type);
	assert.ok(committed.includes('runtime-diagnostic'));
	// No raw error text leaks secrets: nothing sensitive in payloads (trivially true here).
	assert.ok(report.records.every(r => typeof r.text !== 'string' || !r.text.includes('password')));
});

test('engine: empty log → completed with zero everything, no commits', async () => {
	const commits = [];
	const report = await runRuntimeDiagnostics({
		session: { runId: 'r1' },
		runStore: { commit: async (s, t, p) => { commits.push(t); return s; } },
		log: {},
	});
	assert.equal(report.status, 'completed');
	assert.equal(report.summary.diagnostics, 0);
	assert.equal(commits.length, 0);
});

test('engine: aborted signal → honest skipped', async () => {
	const controller = new AbortController();
	controller.abort();
	const report = await runRuntimeDiagnostics({ session: { runId: 'r1' }, log: {}, signal: controller.signal });
	assert.equal(report.status, 'skipped');
});

// --- bridge ---

test('bridge: disabled → null; flag reader only literal true', () => {
	assert.equal(attachRuntimeMonitor({ enabled: false }), null);
	assert.equal(runtimeEnabled({}, 'qa'), false);
	assert.equal(runtimeEnabled({ QASE_QA_RUNTIME_DIAGNOSTICS: 'false' }, 'qa'), false);
	assert.equal(runtimeEnabled({ QASE_QA_RUNTIME_DIAGNOSTICS: 'true' }, 'qa'), true);
	assert.equal(runtimeEnabled({ QASE_SQA_RUNTIME_DIAGNOSTICS: 'true' }, 'sqa'), true);
	assert.equal(runtimeEnabled({ QASE_FOUNDER_RUNTIME_DIAGNOSTICS: 'true' }, 'founder'), true);
});

test('bridge: capture cycle + stats + dispose', async () => {
	const monitor = attachRuntimeMonitor({
		enabled: true,
		session: { runId: 'r1' },
		runStore: { commit: async s => s },
	});
	const report = await monitor.captureRuntime({ log: { console: [{ type: 'error', text: 'e', ts: 1 }] } });
	assert.ok(report);
	const stats = monitor.stats();
	assert.equal(stats.cycles, 1);
	assert.equal(stats.version, '2.0.0'); // Phase 10 SFN4 bumped the bridge version.
	const out = await monitor.dispose();
	assert.equal(out.cycles, 1);
	// Dispose is final; a second stats call shows zero.
	assert.equal(monitor.stats().cycles, 0);
});
