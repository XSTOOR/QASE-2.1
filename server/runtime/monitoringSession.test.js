import test from 'node:test';
import assert from 'node:assert/strict';
import { MONITORING_SESSION_STATUS, createMonitoringSessionRecord, finalizeMonitoringSessionRecord, aggregateMonitoringSessions, isMonitoringSessionStatus } from './monitoringSession.js';

test('vocabulary holds exactly the nine spec statuses', () => {
	assert.equal(MONITORING_SESSION_STATUS.length, 9);
	assert.deepEqual([...MONITORING_SESSION_STATUS], [
		'pending', 'initializing', 'monitoring', 'completed', 'partially-completed',
		'failed', 'blocked', 'cancelled', 'not-verified',
	]);
	assert.ok(isMonitoringSessionStatus('not-verified'));
	assert.ok(!isMonitoringSessionStatus('not verified'));
});

test('created record starts pending with ids from the session', () => {
	const record = createMonitoringSessionRecord({ session: { runId: 'run-1', projectId: 'p-1', currentStepId: 'step-2' } });
	assert.equal(record.status, 'pending');
	assert.equal(record.runId, 'run-1');
	assert.equal(record.projectId, 'p-1');
	assert.equal(record.testStepId, 'step-2');
	assert.match(record.monitoringSessionId, /^rtm-[0-9a-f]{8}$/);
	assert.equal(record.endedAt, null);
	assert.deepEqual(record.counts, { networkEvents: 0, runtimeEvents: 0, consoleEvents: 0, requests: 0, failedRequests: 0, correlations: 0, dropped: 0 });
});

test('finalized completed report keeps completed and carries real counts', () => {
	const record = createMonitoringSessionRecord({});
	const final = finalizeMonitoringSessionRecord(record, {
		status: 'completed',
		summary: { requests: 10, failedRequests: 2, consoleErrors: 1, consoleWarnings: 3, runtimeExceptions: 1, correlations: 4 },
		evidenceIds: ['e1', 'e2'],
		reasons: [],
	});
	assert.equal(final.status, 'completed');
	assert.equal(final.counts.networkEvents, 12);
	assert.equal(final.counts.requests, 10);
	assert.equal(final.counts.failedRequests, 2);
	assert.equal(final.counts.consoleEvents, 4);
	assert.equal(final.counts.runtimeEvents, 5);
	assert.equal(final.correlationStatus, 'weakly-correlated');
	assert.deepEqual(final.evidenceRefs, ['e1', 'e2']);
	assert.ok(final.endedAt);
});

test('partially completed report → partially-completed (never completed) even with counts', () => {
	const final = finalizeMonitoringSessionRecord(createMonitoringSessionRecord({}), {
		status: 'partially completed',
		summary: { requests: 5 },
	});
	assert.equal(final.status, 'partially-completed');
});

test('skipped cycle → not-verified, never zero-event completed', () => {
	const final = finalizeMonitoringSessionRecord(createMonitoringSessionRecord({}), {
		status: 'skipped',
		summary: {},
		reasons: ['Runtime diagnostics aborted before collection.'],
	});
	assert.equal(final.status, 'not-verified');
	assert.ok(final.limitations.length === 1);
});

test('failed cycle → failed with errors carried', () => {
	const final = finalizeMonitoringSessionRecord(createMonitoringSessionRecord({}), {
		status: 'failed',
		summary: {},
		errors: ['boom'],
	});
	assert.equal(final.status, 'failed');
	assert.deepEqual(final.errors, ['boom']);
});

test('aggregate: all completed → completed; any partial → partially-completed', () => {
	const c = (status) => ({ status, counts: { networkEvents: 1, runtimeEvents: 1, requests: 1, failedRequests: 0, correlations: 0, dropped: 0 } });
	assert.equal(aggregateMonitoringSessions([c('completed'), c('completed')]).status, 'completed');
	assert.equal(aggregateMonitoringSessions([c('completed'), c('partially-completed')]).status, 'partially-completed');
	assert.equal(aggregateMonitoringSessions([c('completed'), c('failed')]).status, 'failed');
	assert.equal(aggregateMonitoringSessions([]).status, 'not-verified');
	const agg = aggregateMonitoringSessions([c('completed'), c('completed')]);
	assert.equal(agg.counts.networkEvents, 2);
	assert.equal(agg.cycles, 2);
});
