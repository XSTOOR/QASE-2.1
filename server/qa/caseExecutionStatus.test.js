import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
	CASE_EXECUTION_STATUSES,
	CASE_HISTORY_STATUSES,
	MODULE_STATUS_TO_CASE_STATUS,
	isModuleResultStatus,
	moduleStatusToCaseStatus,
	moduleStatusToLegacyCaseStatus,
	moduleStatusDetail
} from './caseExecutionStatus.js';
import { MODULE_RESULT_STATUSES } from '../edgeOrchestration/edgeModuleRegistry.js';

test('Table A covers every module result status exactly (audit §3 is total)', () => {
	assert.equal(MODULE_RESULT_STATUSES.length, 14);
	for (const status of MODULE_RESULT_STATUSES) {
		assert.ok(MODULE_STATUS_TO_CASE_STATUS[status], `Table A missing ${status}`);
	}
	// Table A is exactly the module vocabulary — no invented keys.
	assert.deepEqual(
		Object.keys(MODULE_STATUS_TO_CASE_STATUS).sort(),
		[...MODULE_RESULT_STATUSES].sort()
	);
});

test('Table A direct mappings are 1:1 (audit §3)', () => {
	assert.equal(moduleStatusToCaseStatus('Passed'), 'Passed');
	assert.equal(moduleStatusToCaseStatus('Failed'), 'Failed');
	assert.equal(moduleStatusToCaseStatus('Blocked'), 'Blocked');
	assert.equal(moduleStatusToCaseStatus('Skipped'), 'Skipped');
	assert.equal(moduleStatusToCaseStatus('Inconclusive'), 'Inconclusive');
});

test('Timed Out maps to Failed with the module wording preserved in detail', () => {
	assert.equal(moduleStatusToCaseStatus('Timed Out'), 'Failed');
	assert.equal(moduleStatusToLegacyCaseStatus('Timed Out'), 'Failed');
	assert.match(moduleStatusDetail('Timed Out'), /^module timed out: Timed Out/);
});

test('Cancelled persists as its own history value and folds to Inconclusive only for legacy consumers', () => {
	assert.equal(moduleStatusToCaseStatus('Cancelled'), 'Cancelled');
	assert.ok(CASE_HISTORY_STATUSES.includes('Cancelled'));
	assert.ok(!CASE_EXECUTION_STATUSES.includes('Cancelled'));
	assert.equal(moduleStatusToLegacyCaseStatus('Cancelled'), 'Inconclusive');
});

test('Interrupted maps to Cancelled (O4 recovery vocabulary)', () => {
	assert.equal(moduleStatusToCaseStatus('Interrupted'), 'Cancelled');
	assert.equal(moduleStatusToLegacyCaseStatus('Interrupted'), 'Inconclusive');
});

test('Not Supported maps to Blocked (capability-gated)', () => {
	assert.equal(moduleStatusToCaseStatus('Not Supported'), 'Blocked');
	assert.match(moduleStatusDetail('Not Supported'), /not supported/);
});

test('Invalid and Partially Completed map to Inconclusive (honesty: nothing proven)', () => {
	assert.equal(moduleStatusToCaseStatus('Invalid'), 'Inconclusive');
	assert.equal(moduleStatusToCaseStatus('Partially Completed'), 'Inconclusive');
});

test('Never Ran maps to Skipped with the blocking-module reason retained', () => {
	assert.equal(moduleStatusToCaseStatus('Never Ran'), 'Skipped');
	assert.match(moduleStatusDetail('Never Ran'), /never ran \(blocked by dependency\)/);
});

test('Errored and Recoverable Failure map to Failed (detail carries the class)', () => {
	assert.equal(moduleStatusToCaseStatus('Errored'), 'Failed');
	assert.equal(moduleStatusToCaseStatus('Recoverable Failure'), 'Failed');
	assert.match(moduleStatusDetail('Errored'), /module error/);
	assert.match(moduleStatusDetail('Recoverable Failure'), /retry budget/);
});

test('unknown module statuses map to null — never guess', () => {
	assert.equal(moduleStatusToCaseStatus('Eventually Fine'), null);
	assert.equal(moduleStatusToCaseStatus(''), null);
	assert.equal(moduleStatusToCaseStatus(null), null);
	assert.equal(moduleStatusToCaseStatus(undefined), null);
	assert.equal(moduleStatusToLegacyCaseStatus('Somehow Passed'), null);
	assert.equal(isModuleResultStatus('Passed'), true);
	assert.equal(isModuleResultStatus('Passed '), false);
	assert.equal(isModuleResultStatus('not-a-status'), false);
});

test('detail bounds and module note travel along', () => {
	assert.ok(moduleStatusDetail('Timed Out', 'after 3 attempts over https://example.com/').length <= 300);
	assert.match(moduleStatusDetail('Timed Out', 'after 3 attempts'), /after 3 attempts/);
	assert.equal(moduleStatusDetail('Timed Out', '   '), 'module timed out: Timed Out');
	assert.equal(moduleStatusDetail('Passed'), 'Passed');
	assert.equal(moduleStatusDetail(null), null);
});

test('mapping never collapses Cancelled/Skipped into Passed', () => {
	for (const status of MODULE_RESULT_STATUSES) {
		const mapped = moduleStatusToCaseStatus(status);
		if (mapped !== 'Passed') continue;
		assert.equal(status, 'Passed', `only Passed maps to Passed (got ${status})`);
	}
});
