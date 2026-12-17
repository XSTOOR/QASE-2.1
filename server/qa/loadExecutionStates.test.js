/**
 * #24401 Phase 5 — load-execution-state machine tests.
 * Pure-data module: state ladder, terminal mapping, narration coverage and
 * the honest execution-host label (engine-equivalent vs real Safari).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LOAD_EXECUTION_STATES, isTerminalLoadState, narrationFor, terminalStateForCategory, executionHostLabel } from './loadExecutionStates.js';

test('the ladder is the agreed sequence: seven progress states then five terminal', () => {
	const progress = LOAD_EXECUTION_STATES.slice(0, 7);
	assert.deepEqual(progress, ['INITIALIZING', 'CONNECTING', 'NAVIGATING', 'WAITING FOR PAGE', 'VERIFYING DOM', 'READY FOR INSPECTION', 'INSPECTING']);
	assert.deepEqual(LOAD_EXECUTION_STATES.slice(7), ['COMPLETED', 'FAILED', 'BLOCKED', 'TIMED OUT', 'PARTIALLY COMPLETED']);
});

test('every state has a narration and terminal states are recognized', () => {
	for (const state of LOAD_EXECUTION_STATES) {
		assert.ok(typeof narrationFor(state) === 'string' && narrationFor(state).length > 0, `narration exists for ${state}`);
	}
	assert.equal(isTerminalLoadState('COMPLETED'), true);
	assert.equal(isTerminalLoadState('INSPECTING'), false);
	assert.equal(isTerminalLoadState('NOT A STATE'), false);
});

test('nav-error categories map to the agreed terminal states', () => {
	assert.equal(terminalStateForCategory('navigation_timeout'), 'TIMED OUT');
	assert.equal(terminalStateForCategory('ssl_certificate'), 'BLOCKED');
	assert.equal(terminalStateForCategory('http_error_status'), 'BLOCKED');
	assert.equal(terminalStateForCategory('dns_failure'), 'BLOCKED');
	assert.equal(terminalStateForCategory('browser_launch'), 'FAILED');
	assert.equal(terminalStateForCategory('cross_origin_restricted'), 'PARTIALLY COMPLETED');
	assert.equal(terminalStateForCategory('unknown'), 'FAILED');
	assert.equal(terminalStateForCategory('not-a-category'), 'FAILED');
});

test('execution host is honest: webkit without WebDriver is engine-equivalent, never "real Safari"', () => {
	const eq = executionHostLabel({ engineId: 'webkit' });
	assert.equal(eq.real, false);
	assert.match(eq.host, /QASE host/);
	assert.match(eq.host, /WebKit/);
	assert.match(eq.host, /engine-equivalent/);
	assert.match(eq.host, /not real Safari/);
	// Unset QASE_SAFARI_* explicitly: still engine-equivalent.
	const off = executionHostLabel({ engineId: 'webkit', safariEnabled: false, remoteWebDriverUrl: undefined });
	assert.equal(off.real, false);
});

test('execution host: real Safari only when env-gated WebDriver is configured', () => {
	const real = executionHostLabel({ engineId: 'webkit', safariEnabled: true, remoteWebDriverUrl: 'http://safari-mac.local:4444/wd/hub' });
	assert.equal(real.real, true);
	assert.match(real.host, /safari-mac\.local/);
	// webdriver URL present but flag off → still engine-equivalent (env gate both)
	const gated = executionHostLabel({ engineId: 'webkit', safariEnabled: false, remoteWebDriverUrl: 'http://safari-mac.local:4444/wd/hub' });
	assert.equal(gated.real, false);
});

test('chromium/firefox label is plain QASE host', () => {
	const label = executionHostLabel({ engineId: 'chromium' });
	assert.equal(label.real, false);
	assert.equal(label.host, 'the QASE host');
});
