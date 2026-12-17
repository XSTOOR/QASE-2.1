/**
 * UCB-10 (#24469) · test-case execution binding unit tests.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	executionStatusOf, runVerdictToStatus, executionFingerprint,
	buildCaseExecutionRecord, stampCaseExecution,
} from './testCaseExecution.js';

test('#24469: executionStatusOf maps replay verdicts to the unified ladder', () => {
	assert.equal(executionStatusOf({ status: 'passed' }), 'Passed');
	assert.equal(executionStatusOf({ status: 'pass' }), 'Passed');
	assert.equal(executionStatusOf({ status: 'failed' }), 'Failed');
	assert.equal(executionStatusOf({ status: 'fail' }), 'Failed');
	assert.equal(executionStatusOf({ status: 'partial' }), 'Inconclusive');
	assert.equal(executionStatusOf({ status: 'error' }), 'Inconclusive');
	assert.equal(executionStatusOf({ verdict: 'pass' }), 'Passed');
	assert.equal(executionStatusOf({ status: 'whatever' }), 'Inconclusive');
	assert.equal(executionStatusOf(null), 'Inconclusive');
	// Stopped runs are Skipped, never Failed.
	assert.equal(executionStatusOf({ status: 'failed' }, { stopped: true }), 'Skipped');
});

test('#24469: runVerdictToStatus maps report verdicts (findings-aware)', () => {
	assert.equal(runVerdictToStatus({ verdict: 'pass' }, { findings: 0 }), 'Passed');
	assert.equal(runVerdictToStatus({ verdict: 'pass' }, { findings: 3 }), 'Failed');
	assert.equal(runVerdictToStatus({ verdict: 'fail' }, { findings: 0 }), 'Failed');
	assert.equal(runVerdictToStatus({ verdict: 'blocked' }), 'Blocked');
	assert.equal(runVerdictToStatus({ verdict: 'pass_with_issues' }, { findings: 0 }), 'Passed');
	assert.equal(runVerdictToStatus({ verdict: 'pass_with_issues' }, { findings: 2 }), 'Failed');
	assert.equal(runVerdictToStatus({}), 'Inconclusive');
	assert.equal(runVerdictToStatus(null), 'Inconclusive');
});

test('#24469: fingerprint is deterministic and scoped to case×run×browser×url', () => {
	const base = { caseNumber: 'TC-1', runId: 'r1', browser: 'edge', url: 'https://x.test/app' };
	assert.equal(executionFingerprint(base), executionFingerprint({ ...base }));
	assert.equal(executionFingerprint(base).length, 32);
	assert.notEqual(executionFingerprint(base), executionFingerprint({ ...base, runId: 'r2' }));
	assert.notEqual(executionFingerprint(base), executionFingerprint({ ...base, browser: 'firefox' }));
	assert.notEqual(executionFingerprint(base), executionFingerprint({ ...base, url: 'https://y.test/' }));
});

test('#24469: buildCaseExecutionRecord builds the 11-field block from a session', () => {
	const session = {
		id: 'run-42', targetUrl: 'https://x.test/app', engine: 'edge',
		runtimeFacts: { launchedEngineId: 'edge', browserVersion: '142.0.3595.94', os: 'linux' },
		testCaseSnapshot: { expected: 'The list renders 10 items' },
	};
	const record = buildCaseExecutionRecord({
		caseNumber: 'TC-7', session, status: 'Failed', findingsCount: 2, error: 'boom',
	});
	assert.equal(record.executionStatus, 'Failed');
	assert.equal(record.caseNumber, 'TC-7');
	assert.equal(record.runId, 'run-42');
	assert.equal(record.browser, 'edge');
	assert.equal(record.browserVersion, '142.0.3595.94');
	assert.equal(record.os, 'linux');
	assert.equal(record.url, 'https://x.test/app');
	assert.equal(record.expected, 'The list renders 10 items');
	assert.equal(record.findingsCount, 2);
	assert.equal(record.error, 'boom');
	assert.ok(record.executedAt);
	assert.equal(record.fingerprint.length, 32);
	// Absent runtime facts degrade honestly to null, never invented values.
	const bare = buildCaseExecutionRecord({ caseNumber: 'TC-8', session: {}, status: 'Passed' });
	assert.equal(bare.browser, null);
	assert.equal(bare.runId, null);
	assert.equal(bare.url, null);
});

test('#24469: stampCaseExecution dedups by fingerprint and never throws', async () => {
	const calls = [];
	const testCases = {
		async get(caseNumber) { return calls.length ? { lastExecution: { fingerprint: calls[calls.length - 1].fingerprint } } : null; },
		async recordExecution(caseNumber, execution) { calls.push(execution); },
	};
	const session = { id: 'run-9', targetUrl: 'https://x.test/', runtimeFacts: { launchedEngineId: 'chromium' } };
	const record = buildCaseExecutionRecord({ caseNumber: 'TC-1', session, status: 'Passed' });
	assert.equal(await stampCaseExecution(testCases, 'TC-1', record), true);   // first write
	assert.equal(await stampCaseExecution(testCases, 'TC-1', record), false);  // same fingerprint → dedup
	assert.equal(calls.length, 1);
	// Missing service / missing caseNumber → false, no throw.
	assert.equal(await stampCaseExecution(null, 'TC-1', record), false);
	assert.equal(await stampCaseExecution({}, 'TC-1', record), false);
	assert.equal(await stampCaseExecution({ recordExecution: async () => {} }, '', record), false);
	// Store failure → false, never throws.
	const failing = { get: async () => { throw new Error('db down'); } };
	assert.equal(await stampCaseExecution(failing, 'TC-1', record), false);
});
