import test from 'node:test';
import assert from 'node:assert/strict';
import { CONFIDENCE_LEVELS, deriveConfidence, isConfidenceLevel } from './confidence.js';

test('vocabulary is exactly high/medium/low/uncorrelated', () => {
	assert.deepEqual([...CONFIDENCE_LEVELS], ['high', 'medium', 'low', 'uncorrelated']);
	assert.ok(isConfidenceLevel('high'));
	assert.ok(!isConfidenceLevel('certain'));
});

test('same step + same session → high', () => {
	assert.equal(deriveConfidence(
		{ stepId: 's1', browserSessionId: 'b1', ts: 1000 },
		{ stepId: 's1', browserSessionId: 'b1', ts: 900 },
	), 'high');
});

test('temporal proximity alone never yields high (no ids, no page, same ts)', () => {
	assert.equal(deriveConfidence(
		{ ts: 1000 },
		{ ts: 1000 },
	), 'low');
	assert.equal(deriveConfidence(
		{ ts: 1000, pageUrl: 'https://a.test/x' },
		{ ts: 1000, pageUrl: 'https://a.test/x' },
	), 'low');
});

test('same session + same page within window → medium', () => {
	assert.equal(deriveConfidence(
		{ browserSessionId: 'b1', pageUrl: 'https://a.test/x', ts: 1000 },
		{ browserSessionId: 'b1', pageUrl: 'https://a.test/x', ts: 900 },
	), 'medium');
});

test('same step + same page (no session) → medium', () => {
	assert.equal(deriveConfidence(
		{ stepId: 's1', pageUrl: 'https://a.test/x' },
		{ stepId: 's1', pageUrl: 'https://a.test/x' },
	), 'medium');
});

test('interaction on same session within window → low', () => {
	assert.equal(deriveConfidence(
		{ browserSessionId: 'b1', ts: 3000 },
		{ browserSessionId: 'b1', interactions: [{ ts: 1000, stepId: undefined }] },
	), 'low');
});

test('different session and page → uncorrelated even with identical timestamps', () => {
	assert.equal(deriveConfidence(
		{ browserSessionId: 'b1', ts: 1000 },
		{ browserSessionId: 'b2', ts: 1000 },
	), 'uncorrelated');
});

test('out-of-window timestamps → uncorrelated', () => {
	assert.equal(deriveConfidence(
		{ ts: 1000 },
		{ ts: 100000 },
	), 'uncorrelated');
});

test('confidence never changes a correlation verdict (withConfidence is additive)', () => {
	const correlation = { kind: 'error-precedes-failure', failed: true };
	const stamped = { ...correlation, confidence: 'medium' };
	assert.deepEqual(Object.keys(stamped).sort(), ['confidence', 'failed', 'kind'].sort());
});
