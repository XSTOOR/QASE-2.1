/**
 * Unit tests for the Phase 8 dynamic status model.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DYNAMIC_VERSION, DYNAMIC_STATUS, dynamicEventId, aggregateDynamicStatus, createDynamicReport } from './status.js';

test('DYNAMIC_STATUS frozen with the Phase 3/4/7 conventions (partial WITH space)', () => {
	assert.deepEqual(
		Object.values(DYNAMIC_STATUS),
		['completed', 'partially completed', 'failed', 'skipped'],
	);
	assert.equal(Object.isFrozen(DYNAMIC_STATUS), true);
	assert.equal(DYNAMIC_VERSION, '1.0.0');
});

test('dynamicEventId is stable-shaped and embeds the run + sequence', () => {
	const id = dynamicEventId('r123', 7);
	assert.match(id, /^de-r123-7-[a-z0-9]{4}$/);
	assert.equal(dynamicEventId('r123', 7, 'abcd'), 'de-r123-7-abcd');
});

test('aggregateDynamicStatus: failed wins over everything', () => {
	assert.equal(aggregateDynamicStatus(['completed', 'failed', 'partially completed']), 'failed');
});

test('aggregateDynamicStatus: partial beats completed/skipped', () => {
	assert.equal(aggregateDynamicStatus(['completed', 'partially completed', 'skipped']), 'partially completed');
	assert.equal(aggregateDynamicStatus(['completed', 'skipped']), 'completed');
});

test('aggregateDynamicStatus: only-skipped or empty → skipped, never a success claim', () => {
	assert.equal(aggregateDynamicStatus(['skipped', 'skipped']), 'skipped');
	assert.equal(aggregateDynamicStatus([]), 'skipped');
});

test('createDynamicReport skeleton starts honest (skipped, zeroed summary, reasons array)', () => {
	const report = createDynamicReport({ runId: 'r1', projectId: 'p1', pageUrl: 'https://example.test/' });
	assert.equal(report.status, 'skipped');
	assert.equal(report.version, '1.0.0');
	assert.equal(report.summary.events, 0);
	assert.equal(report.summary.droppedRecords, 0);
	assert.ok(Array.isArray(report.reasons));
	assert.equal(report.completedAt, null);
	assert.ok(report.pageUrl.startsWith('https://example.test'));
});
