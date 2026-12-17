/**
 * Unit tests for status computation (Phase 3.4).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { computeStatus, skippedStatus } from './status.js';
import { INSPECTION_STATUS } from './inspection.js';

const counts = (discovered, inspected, uninspected) => ({ discovered, inspected, uninspected });

test('all inspected, no skips or failures → COMPLETED', () => {
	const status = computeStatus({ counts: counts(10, 10, 0), skipped: [], failures: [] });
	assert.equal(status.inspectionStatus, INSPECTION_STATUS.COMPLETED);
	assert.deepEqual(status.reasons, []);
});

test('traversal limits, skips and failures all → PARTIAL with itemized reasons', () => {
	const status = computeStatus({
		counts: counts(500, 500, 4500),
		skipped: [{ kind: 'frame-unreachable', reason: 'The iframe is cross-origin.' }],
		failures: [{ reason: 'The settle probe could not run.' }],
	});
	assert.equal(status.inspectionStatus, INSPECTION_STATUS.PARTIAL);
	assert.equal(status.reasons.length, 3);
	assert.match(status.reasons[0], /Traversal limit reached: 4500/);
	assert.match(status.reasons[1], /frame-unreachable.*cross-origin/);
	assert.match(status.reasons[2], /settle probe/);
});

test('critical failure (CDP/browser death) → FAILED with the cause', () => {
	const status = computeStatus({ counts: counts(5, 3, 2), criticalFailure: 'The browser disconnected mid-inspection.' });
	assert.equal(status.inspectionStatus, INSPECTION_STATUS.FAILED);
	assert.deepEqual(status.reasons, ['The browser disconnected mid-inspection.']);
});

test('an empty but successful inspection is COMPLETED, not FAILED', () => {
	const status = computeStatus({ counts: counts(0, 0, 0) });
	assert.equal(status.inspectionStatus, INSPECTION_STATUS.COMPLETED);
});

test('whole-area skip helper', () => {
	const status = skippedStatus('cdp', 'CDP needs Chromium.');
	assert.equal(status.inspectionStatus, INSPECTION_STATUS.SKIPPED);
	assert.equal(status.area, 'cdp');
	assert.deepEqual(status.reasons, ['CDP needs Chromium.']);
});
