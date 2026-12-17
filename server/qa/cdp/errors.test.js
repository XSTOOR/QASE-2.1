import test from 'node:test';
import assert from 'node:assert/strict';
import { cdpError, CDP_ERROR_CODES, isCdpError, classifyCdpFailure, unsupportedResult } from './errors.js';

test('errors: cdpError carries code, identity and retriable flag', () => {
	const error = cdpError(CDP_ERROR_CODES.TIMEOUT, 'boom', { runId: 'r1', targetId: 't1', retriable: true, cause: new Error('x') });
	assert.equal(error.code, 'cdp.timeout');
	assert.equal(error.runId, 'r1');
	assert.equal(error.targetId, 't1');
	assert.equal(error.retriable, true);
	assert.ok(isCdpError(error));
	assert.ok(!isCdpError(new Error('plain')));
});

test('errors: classifyCdpFailure maps closed-browser failures to disconnected (retriable)', () => {
	const classified = classifyCdpFailure(new Error('Target closed\nsecond line'));
	assert.equal(classified.code, 'cdp.disconnected');
	assert.equal(classified.retriable, true);
});

test('errors: classifyCdpFailure maps newCDPSession rejection to detached (not retriable)', () => {
	const classified = classifyCdpFailure(new Error('Browser: newCDPSession is not supported'));
	assert.equal(classified.code, 'cdp.detached');
	assert.equal(classified.retriable, false);
});

test('errors: unknown failures become command_failed', () => {
	const classified = classifyCdpFailure(new Error('Something odd'));
	assert.equal(classified.code, 'cdp.command_failed');
});

test('errors: unsupportedResult is a frozen structured result, not a throw', () => {
	const result = unsupportedResult('firefox has no CDP');
	assert.equal(result.unsupported, true);
	assert.equal(result.reason, 'firefox has no CDP');
	assert.ok(Object.isFrozen(result));
});
