'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';
import { SNAPSHOT_VERSION, SNAPSHOT_STATUS, SNAPSHOT_CODES, newSnapshotId, createSnapshotRecord, createSnapshotSummary } from './snapshotModel.js';

test('snapshot status enum matches Phase 3 honest statuses (partial WITH SPACE)', () => {
	assert.equal(SNAPSHOT_STATUS.COMPLETED, 'completed');
	assert.equal(SNAPSHOT_STATUS.PARTIAL, 'partially completed');
	assert.equal(SNAPSHOT_STATUS.FAILED, 'failed');
	assert.equal(SNAPSHOT_STATUS.SKIPPED, 'skipped');
});

test('newSnapshotId embeds run id and sequence', () => {
	assert.equal(newSnapshotId('run-abc', 3), '3.run-abc.3');
	assert.equal(newSnapshotId('', 1), '1.run.1');
});

test('createSnapshotRecord validates required fields', () => {
	assert.throws(() => createSnapshotRecord({ snapshotStatus: 'completed' }), err => err.code === SNAPSHOT_CODES.INVALID_RECORD);
	assert.throws(() => createSnapshotRecord({ snapshotStatus: 'completed', projectId: 'p', runId: 'r', snapshotId: 's', sequenceNumber: 1, pageUrl: 'u' }), err => err.code === SNAPSHOT_CODES.INVALID_RECORD); // timestamp missing
});

test('createSnapshotRecord rejects unknown statuses', () => {
	assert.throws(() => createSnapshotRecord({ projectId: 'p', runId: 'r', pageUrl: 'u', snapshotId: 's', sequenceNumber: 1, timestamp: 't', status: 'partial' }), err => err.code === SNAPSHOT_CODES.INVALID_STATUS);
});

test('createSnapshotRecord freezes and preserves extras via spread', () => {
	const record = createSnapshotRecord({
		projectId: 'p1', runId: 'r1', pageUrl: 'https://x/', snapshotId: '1.r1.1', sequenceNumber: 1,
		timestamp: '2026-01-01T00:00:00Z', snapshotStatus: SNAPSHOT_STATUS.COMPLETED, testStep: 'step 2',
		documents: [{ frameId: 'main' }],
	});
	assert.equal(record.snapshotVersion, SNAPSHOT_VERSION);
	assert.equal(record.snapshotStatus, 'completed');
	assert.equal(record.testStep, 'step 2');
	assert.ok(Array.isArray(record.documents));
	assert.ok(Object.isFrozen(record));
	// status aliases: `snapshotStatus` wins over `status` in the spread
	const aliased = createSnapshotRecord({ projectId: 'p', runId: 'r', pageUrl: 'u', snapshotId: 's', sequenceNumber: 1, timestamp: 't', snapshotStatus: 'skipped', status: 'failed' });
	assert.equal(aliased.snapshotStatus, 'skipped');
});

test('createSnapshotSummary counts honestly', () => {
	const summary = createSnapshotSummary({ snapshotId: 'x', sequenceNumber: 2, snapshotStatus: 'partially completed', documents: 2, elements: 42, approxBytes: 123, truncated: true, reason: 'limit' });
	assert.equal(summary.status, 'partially completed');
	assert.equal(summary.truncated, true);
	assert.ok(Object.isFrozen(summary));
});
