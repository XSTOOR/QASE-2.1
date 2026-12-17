import test from 'node:test';
import assert from 'node:assert/strict';
import { REQUEST_LIFECYCLE, deriveRequestLifecycle, deriveResponseLifecycle, deriveFailedRequestLifecycle, isRequestLifecycle } from './requestLifecycle.js';

test('vocabulary holds exactly the eight spec states', () => {
	assert.equal(REQUEST_LIFECYCLE.length, 8);
	assert.deepEqual([...REQUEST_LIFECYCLE], [
		'request-started', 'request-redirected', 'response-received', 'request-finished',
		'request-failed', 'request-cancelled', 'timed-out', 'unknown-or-incomplete',
	]);
});

test('successful responses derive finished; 3xx derive redirected', () => {
	assert.equal(deriveResponseLifecycle({ status: 200 }), 'request-finished');
	assert.equal(deriveResponseLifecycle({ status: 302 }), 'request-redirected');
	assert.equal(deriveResponseLifecycle({ status: 201 }), 'request-finished');
});

test('4xx/5xx derive response-received (failure classification is separate)', () => {
	assert.equal(deriveResponseLifecycle({ status: 404 }), 'response-received');
	assert.equal(deriveResponseLifecycle({ status: 500 }), 'response-received');
});

test('missing status derives unknown-or-incomplete, never a guess', () => {
	assert.equal(deriveResponseLifecycle({}), 'unknown-or-incomplete');
	assert.equal(deriveResponseLifecycle({ status: 'oops' }), 'unknown-or-incomplete');
});

test('failed requests: timeout vs cancellation vs transport failure', () => {
	assert.equal(deriveFailedRequestLifecycle({ failure: 'net::ERR_CONNECTION_TIMED_OUT' }), 'timed-out');
	assert.equal(deriveFailedRequestLifecycle({ failure: 'Request timed out' }), 'timed-out');
	assert.equal(deriveFailedRequestLifecycle({ failure: 'net::ERR_ABORTED' }), 'request-cancelled');
	assert.equal(deriveFailedRequestLifecycle({ failure: 'request cancelled by client' }), 'request-cancelled');
	assert.equal(deriveFailedRequestLifecycle({ failure: 'net::ERR_CONNECTION_REFUSED' }), 'request-failed');
	assert.equal(deriveFailedRequestLifecycle({ failure: 'dns ENOTFOUND' }), 'request-failed');
	assert.equal(deriveFailedRequestLifecycle({ failure: '' }), 'unknown-or-incomplete');
});

test('pending requests derive unknown-or-incomplete (never finished)', () => {
	assert.equal(deriveFailedRequestLifecycle({ pending: true, pendingReason: 'never responded' }), 'unknown-or-incomplete');
});

test('record-kind mapping', () => {
	assert.equal(deriveRequestLifecycle({ kind: 'aborted-request' }), 'request-cancelled');
	assert.equal(deriveRequestLifecycle({ kind: 'request-failed', failure: 'net::ERR_TIMED_OUT' }), 'timed-out');
	assert.equal(deriveRequestLifecycle({ kind: 'navigation-failure', text: 'page.goto: Timeout 30000ms exceeded' }), 'timed-out');
	assert.equal(deriveRequestLifecycle({ kind: 'navigation-failure', text: 'net::ERR_NAME_NOT_RESOLVED' }), 'request-failed');
	assert.equal(deriveRequestLifecycle({ kind: 'response-failure', status: 500 }), 'response-received');
	assert.equal(deriveRequestLifecycle({ kind: 'response-failure', status: 200 }), 'request-finished');
});

test('non-request records derive null (not forced into the vocabulary)', () => {
	assert.equal(deriveRequestLifecycle({ kind: 'console-error' }), null);
	assert.equal(deriveRequestLifecycle({ kind: 'runtime-exception' }), null);
	assert.equal(deriveRequestLifecycle({ kind: 'unhandled-rejection' }), null);
});

test('unknown kinds derive unknown-or-incomplete', () => {
	assert.equal(deriveRequestLifecycle({ kind: 'mystery' }), 'unknown-or-incomplete');
});

test('explicit lifecycle survives validation; invalid one re-derives', () => {
	assert.equal(deriveResponseLifecycle({ status: 200, lifecycle: 'timed-out' }), 'timed-out');
	assert.ok(isRequestLifecycle('timed-out'));
	assert.ok(!isRequestLifecycle('request-timed-out'));
});
