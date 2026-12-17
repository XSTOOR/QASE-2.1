'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';

import {
	SAFARI_EXECUTION_STATUSES,
	SAFARI_STATUS_DESCRIPTIONS,
	TERMINAL_SAFARI_STATUSES,
	isSafariExecutionStatus,
	isTerminalSafariStatus,
	assertSafariExecutionStatus
} from './statuses.js';

test('statuses vocabulary is frozen', () => {
	assert.throws(() => { SAFARI_EXECUTION_STATUSES.push('nope'); }, TypeError);
});

test('all 9 Prompt 00 Phase 09 statuses are present', () => {
	const expected = [
		'initialized', 'environment_not_available', 'browser_not_installed',
		'webdriver_not_available', 'connection_failed', 'capability_unsupported',
		'partially_supported', 'ready_for_next_phase', 'initialization_failed'
	];
	assert.deepEqual([...SAFARI_EXECUTION_STATUSES].sort(), [...expected].sort());
});

test('every status has a description', () => {
	for (const status of SAFARI_EXECUTION_STATUSES) {
		assert.ok(typeof SAFARI_STATUS_DESCRIPTIONS[status] === 'string' && SAFARI_STATUS_DESCRIPTIONS[status].length > 0,
			`missing description for ${status}`);
	}
	assert.throws(() => { SAFARI_STATUS_DESCRIPTIONS.newly = 'x'; }, TypeError);
});

test('isSafariExecutionStatus validates membership', () => {
	assert.equal(isSafariExecutionStatus('initialized'), true);
	assert.equal(isSafariExecutionStatus('chromium'), false);
	assert.equal(isSafariExecutionStatus(42), false);
	assert.equal(isSafariExecutionStatus(null), false);
	assert.equal(isSafariExecutionStatus('INITIALIZED'), false); // case-sensitive
});

test('isTerminalSafariStatus', () => {
	assert.equal(isTerminalSafariStatus('environment_not_available'), true);
	assert.equal(isTerminalSafariStatus('initialized'), false);
	assert.equal(isTerminalSafariStatus('ready_for_next_phase'), false);
	assert.deepEqual([...TERMINAL_SAFARI_STATUSES].sort(),
		['browser_not_installed', 'capability_unsupported', 'environment_not_available', 'initialization_failed']);
});

test('assertSafariExecutionStatus throws field-specific TypeError', () => {
	assert.equal(assertSafariExecutionStatus('connection_failed'), 'connection_failed');
	assert.throws(() => assertSafariExecutionStatus('ok-ish'), /Invalid Safari execution status/);
	assert.throws(() => assertSafariExecutionStatus(undefined), /Invalid Safari execution status/);
});
