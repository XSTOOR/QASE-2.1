import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeRepeats, REPEAT_FAILURE_THRESHOLD } from './repeatAnalysis.js';

test('three identical failures group into a repeated-failure flag', () => {
	const records = [1, 2, 3].map(n => ({
		kind: 'request-failed', url: 'https://a.test/api/save', method: 'POST', ts: n * 100,
	}));
	const { repeats, summary } = analyzeRepeats(records);
	assert.equal(summary.failedRepeats, 1);
	assert.equal(repeats[0].kind, 'repeated-failure');
	assert.equal(repeats[0].count, 3);
	assert.equal(repeats[0].verificationOnly, true);
});

test('two identical failures do not flag (below threshold)', () => {
	const records = [1, 2].map(n => ({ kind: 'request-failed', url: 'https://a.test/api/x', method: 'GET', ts: n }));
	assert.equal(analyzeRepeats(records).repeats.length, 0);
});

test('query-string variants group to the same target fingerprint', () => {
	const records = [1, 2, 3].map(n => ({
		kind: 'request-failed', url: `https://a.test/api/items?page=${n}`, method: 'GET', ts: n,
	}));
	assert.equal(analyzeRepeats(records).repeats.length, 1);
});

test('different endpoints never merge', () => {
	const records = [
		{ kind: 'request-failed', url: 'https://a.test/api/a', method: 'GET', ts: 1 },
		{ kind: 'request-failed', url: 'https://a.test/api/b', method: 'GET', ts: 2 },
	];
	assert.equal(analyzeRepeats(records).repeats.length, 0);
});

test('repeated slow responses flag with average latency, never as failure', () => {
	const records = [1, 2].map(n => ({
		kind: 'response-failure', url: 'https://a.test/api/slow', method: 'GET', status: 200,
		informational: true, latencyMs: 2000, ts: n,
	}));
	const { repeats } = analyzeRepeats(records, { slowResponseMs: 1500 });
	assert.equal(repeats.length, 1);
	assert.equal(repeats[0].kind, 'repeated-slow');
	assert.equal(repeats[0].avgLatencyMs, 2000);
	assert.equal(repeats[0].verificationOnly, true);
});

test('informational failures below non-informational bar never count as repeat failures', () => {
	const records = [1, 2, 3, 4].map(n => ({
		kind: 'response-failure', url: 'https://a.test/img.png', method: 'GET', status: 404,
		informational: true, ts: n,
	}));
	assert.equal(analyzeRepeats(records).repeats.length, 0);
});

test('aborted requests are failures for grouping purposes', () => {
	const records = [1, 2, 3].map(n => ({
		kind: 'aborted-request', url: 'https://a.test/api/abort', method: 'GET', ts: n,
	}));
	assert.equal(analyzeRepeats(records).repeats[0]?.kind, 'repeated-failure');
});

test('empty and malformed input is safe', () => {
	assert.deepEqual(analyzeRepeats([]).repeats, []);
	assert.deepEqual(analyzeRepeats(null).repeats, []);
	assert.deepEqual(analyzeRepeats([{}, { url: 1 }]).repeats, []);
	assert.equal(REPEAT_FAILURE_THRESHOLD, 3);
});
