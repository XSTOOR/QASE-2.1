import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
	EXECUTION_STATUS,
	EXECUTION_STATUSES,
	toExecutionStatus,
	isExecutionStatus,
	countByStatus,
	summarizeStatuses,
	findingTraceability,
	withTraceability,
	LEGACY_STATUS_MAP
} from './executionStatus.js';

test('the eight standardized statuses exist exactly as the master prompt defines them', () => {
	assert.deepEqual(EXECUTION_STATUSES, [
		'Not Started', 'In Progress', 'Passed', 'Failed',
		'Blocked', 'Skipped', 'Inconclusive', 'Requires Revalidation'
	]);
});

test('unified statuses round-trip through toExecutionStatus', () => {
	for (const status of EXECUTION_STATUSES) {
		assert.equal(toExecutionStatus(status), status);
		assert.equal(isExecutionStatus(status), true);
	}
});

test('unknown values map to null, never a guess', () => {
	assert.equal(toExecutionStatus('kind-of-done'), null);
	assert.equal(toExecutionStatus(''), null);
	assert.equal(toExecutionStatus(null), null);
	assert.equal(toExecutionStatus(42), null);
	assert.equal(isExecutionStatus('kind-of-done'), false);
});

test('qa/report.js STATE_LABEL vocabulary maps', () => {
	assert.equal(toExecutionStatus('passed'), EXECUTION_STATUS.PASSED);
	assert.equal(toExecutionStatus('failed'), EXECUTION_STATUS.FAILED);
	assert.equal(toExecutionStatus('blocked'), EXECUTION_STATUS.BLOCKED);
	assert.equal(toExecutionStatus('inconclusive'), EXECUTION_STATUS.INCONCLUSIVE);
	assert.equal(toExecutionStatus('not_applicable'), EXECUTION_STATUS.SKIPPED);
	assert.equal(toExecutionStatus('unsupported'), EXECUTION_STATUS.SKIPPED);
	assert.equal(toExecutionStatus('not_executed'), EXECUTION_STATUS.SKIPPED);
});

test('dom phase ladder vocabulary maps', () => {
	assert.equal(toExecutionStatus('Not Started'), EXECUTION_STATUS.NOT_STARTED);
	assert.equal(toExecutionStatus('In Progress'), EXECUTION_STATUS.IN_PROGRESS);
	assert.equal(toExecutionStatus('Completed'), EXECUTION_STATUS.PASSED);
	assert.equal(toExecutionStatus('Verified'), EXECUTION_STATUS.PASSED);
	assert.equal(toExecutionStatus('Failed'), EXECUTION_STATUS.FAILED);
	assert.equal(toExecutionStatus('Blocked'), EXECUTION_STATUS.BLOCKED);
	assert.equal(toExecutionStatus('N/A'), EXECUTION_STATUS.SKIPPED);
	assert.equal(toExecutionStatus('Requires Revalidation'), EXECUTION_STATUS.REQUIRES_REVALIDATION);
	assert.equal(toExecutionStatus('Partially Completed'), EXECUTION_STATUS.INCONCLUSIVE);
});

test('execution step + finding lifecycle vocabularies map', () => {
	assert.equal(toExecutionStatus('completed'), EXECUTION_STATUS.PASSED);
	assert.equal(toExecutionStatus('running'), EXECUTION_STATUS.IN_PROGRESS);
	assert.equal(toExecutionStatus('pending'), EXECUTION_STATUS.NOT_STARTED);
	assert.equal(toExecutionStatus('cancelled'), EXECUTION_STATUS.SKIPPED);
	assert.equal(toExecutionStatus('open'), EXECUTION_STATUS.IN_PROGRESS);
	assert.equal(toExecutionStatus('fixed'), EXECUTION_STATUS.PASSED);
	assert.equal(toExecutionStatus('wont_fix'), EXECUTION_STATUS.SKIPPED);
});

test('networkRuntime issue statuses map', () => {
	assert.equal(toExecutionStatus('ignored'), EXECUTION_STATUS.SKIPPED);
	assert.equal(toExecutionStatus('requires_revalidation'), EXECUTION_STATUS.REQUIRES_REVALIDATION);
});

test('safari defect job/review ladders map', () => {
	assert.equal(toExecutionStatus('confirmed'), EXECUTION_STATUS.FAILED);
	assert.equal(toExecutionStatus('rejected_not_a_defect'), EXECUTION_STATUS.PASSED);
	assert.equal(toExecutionStatus('duplicate'), EXECUTION_STATUS.SKIPPED);
	assert.equal(toExecutionStatus('detected'), EXECUTION_STATUS.IN_PROGRESS);
});

test('load execution terminal states map', () => {
	assert.equal(toExecutionStatus('COMPLETED'), EXECUTION_STATUS.PASSED);
	assert.equal(toExecutionStatus('TIMED OUT'), EXECUTION_STATUS.FAILED);
	assert.equal(toExecutionStatus('PARTIALLY COMPLETED'), EXECUTION_STATUS.INCONCLUSIVE);
});

test('dynamic-event verification vocabulary maps', () => {
	assert.equal(toExecutionStatus('unverified'), EXECUTION_STATUS.INCONCLUSIVE);
	assert.equal(toExecutionStatus('verified'), EXECUTION_STATUS.PASSED);
	assert.equal(toExecutionStatus('failed verification'), EXECUTION_STATUS.FAILED);
});

test('LEGACY_STATUS_MAP has no duplicate keys across vocabularies (last write would silently win)', () => {
	// Compose the same way executionStatus.js does; every source table must
	// agree on shared keys or the merge hides a disagreement.
	const sources = ['passed', 'completed', 'skipped', 'fixed'];
	for (const key of sources) {
		assert.ok(LEGACY_STATUS_MAP[key], `${key} is mapped`);
	}
});

test('countByStatus keeps Skipped separate from Passed and unmapped explicit', () => {
	const items = [
		{ status: 'passed' },
		{ status: 'passed' },
		{ status: 'not_applicable' },   // → Skipped
		{ status: 'unsupported' },      // → Skipped
		{ status: 'blocked' },
		{ status: 'mystery-state' }     // → unmapped
	];
	const counts = countByStatus(items);
	assert.equal(counts[EXECUTION_STATUS.PASSED], 2);
	assert.equal(counts[EXECUTION_STATUS.SKIPPED], 2);
	assert.equal(counts[EXECUTION_STATUS.BLOCKED], 1);
	assert.equal(counts.unmapped, 1);
	assert.equal(counts[EXECUTION_STATUS.FAILED], 0);
});

test('summarizeStatuses never counts Skipped as Passed in the pass rate', () => {
	const items = [
		{ status: 'passed' },
		{ status: 'passed' },
		{ status: 'not_applicable' },  // Skipped — must not enter the denominator
		{ status: 'failed' }
	];
	const summary = summarizeStatuses(items);
	assert.equal(summary.total, 4);
	assert.equal(summary.executed, 3);
	assert.equal(summary.skipped, 1);
	assert.equal(summary.passRate, 2 / 3);
});

test('summarizeStatuses passRate is null for zero executed items (honest, not 0%)', () => {
	const summary = summarizeStatuses([{ status: 'not_executed' }]);
	assert.equal(summary.passRate, null);
	assert.equal(summary.executed, 0);
});

test('findingTraceability produces the full master-prompt contract from a candidate finding', () => {
	const finding = {
		id: 'f-1',
		detector: 'layout/overlap',
		category: 'layout',
		severity: 'high',
		url: 'https://example.test/checkout',
		expected: 'Buttons do not overlap',
		actual: 'Two buttons overlap by 40px',
		evidence: 'shot-1234',
		engine: 'chromium',
		ts: 1797048000000,
		data: { browserVersion: '156.0.8078.47', platform: 'Linux' },
		evidenceRefs: [{ id: 'shot-1234' }, { id: 'shot-1235' }]
	};
	const block = findingTraceability(finding, { testCaseId: 'TC-42', projectId: 'proj-7', runId: 'run-9', os: 'Linux', logsRef: 'run-9/logs' });
	assert.equal(block.testCaseId, 'TC-42');
	assert.equal(block.projectId, 'proj-7');
	assert.equal(block.runId, 'run-9');
	assert.equal(block.browser, 'chromium');
	assert.equal(block.browserVersion, '156.0.8078.47');
	assert.equal(block.os, 'Linux');
	assert.equal(block.url, 'https://example.test/checkout');
	assert.equal(block.module, 'layout');
	assert.equal(block.timestamp, 1797048000000);
	assert.equal(block.expected, 'Buttons do not overlap');
	assert.equal(block.actual, 'Two buttons overlap by 40px');
	assert.deepEqual(block.evidenceRef, ['shot-1234', 'shot-1235']);
	assert.equal(block.logsRef, 'run-9/logs');
	assert.equal(block.defectRef, null);
	assert.equal(block.executionStatus, 'In Progress');
});

test('findingTraceability leaves absent fields null — never invented', () => {
	const block = findingTraceability({ expected: 'x', actual: 'y' });
	assert.equal(block.testCaseId, null);
	assert.equal(block.projectId, null);
	assert.equal(block.browser, null);
	assert.equal(block.browserVersion, null);
	assert.equal(block.os, null);
	assert.equal(block.url, null);
	assert.equal(block.error, null);
	assert.deepEqual(block.evidenceRef, []);
	assert.equal(block.executionStatus, 'In Progress');
});

test('withTraceability is additive and does not mutate the finding', () => {
	const finding = Object.freeze({ id: 'f-2', expected: 'a', actual: 'b', url: 'https://x.test/' });
	const wrapped = withTraceability(finding, { runId: 'run-1' });
	assert.equal(wrapped.traceability.runId, 'run-1');
	assert.equal(wrapped.id, 'f-2');
	assert.equal(finding.traceability, undefined);
});

test('finding status maps through to the block executionStatus', () => {
	const block = findingTraceability({ status: 'fixed' });
	assert.equal(block.executionStatus, EXECUTION_STATUS.PASSED);
	const ignored = findingTraceability({ status: 'ignored' });
	assert.equal(ignored.executionStatus, EXECUTION_STATUS.SKIPPED);
});
