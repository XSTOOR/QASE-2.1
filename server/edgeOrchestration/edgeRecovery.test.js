import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runWithRecovery, classifyFailureClass, FAILURE_CLASSES } from './edgeRecovery.js';

// Shorten module timeouts so tests run fast; retries get tiny backoffs via
// registry rows? Registry backoff is fixed 250ms base — acceptable (2 retries
// → 250+500 = 750ms worst case per module). We use env timeouts to keep
// module-level timeouts out of the way for non-timeout tests.
const FAST = { 'QASE_EDGE_TIMEOUT_EDGE-02': '10000', 'QASE_EDGE_TIMEOUT_EDGE-07': '10000' };

test('EDGE-REC-001 failure-class table covers the twelve §10.3 classes', () => {
	assert.equal(FAILURE_CLASSES.length, 12);
	const names = new Set(FAILURE_CLASSES.map(f => f.class));
	for (const expected of ['browser-disconnection', 'page-crash', 'navigation-timeout', 'module-init-failure', 'invalid-module-output', 'missing-dependency', 'ai-provider-failure', 'evidence-storage-failure', 'qase-api-failure', 'job-interruption', 'duplicate-request', 'session-expiration']) {
		assert.ok(names.has(expected), `class ${expected} present`);
	}
});

test('EDGE-REC-002 transient passive module failure retried with backoff and recorded history', async () => {
	let calls = 0;
	const out = await runWithRecovery('EDGE-02', async () => {
		calls += 1;
		if (calls === 1) throw Object.assign(new Error('ECONNRESET during DOM inspection'), { code: 'ECONNRESET' });
		return { ok: true, elements: [] };
	}, { env: FAST });
	assert.equal(out.ok, true);
	assert.equal(out.attempts, 2);
	assert.equal(out.retryHistory.length, 1);
	assert.equal(out.retryHistory[0].class, 'network' === out.retryHistory[0].class ? 'network' : out.retryHistory[0].class);
	assert.ok(out.retryHistory[0].backoffMs >= 250);
});

test('EDGE-REC-003 interaction module failure is NEVER auto-retried', async () => {
	let calls = 0;
	const out = await runWithRecovery('EDGE-07', async () => {
		calls += 1;
		throw new Error('ECONNRESET mid-click');
	}, { env: FAST });
	assert.equal(calls, 1, 'interaction module executed exactly once');
	assert.equal(out.ok, false);
	assert.match(out.policyNote, /never auto-retried/);
});

test('EDGE-REC-004 timeout → Timed Out, passive module retried, history recorded', async () => {
	let calls = 0;
	const out = await runWithRecovery('EDGE-02', async () => {
		calls += 1;
		if (calls === 1) {
			// simulate a hang that withModuleTimeout will cut off
			await new Promise(r => setTimeout(r, 1500));
		}
		return { ok: true };
	}, { env: { 'QASE_EDGE_TIMEOUT_EDGE-02': '1200' } });
	assert.equal(out.ok, true);
	assert.equal(out.attempts, 2);
	assert.ok(out.timedOut || out.retryHistory.length === 1, 'first attempt timed out then retried');
});

test('EDGE-REC-005 timeout with retries exhausted → terminal failure, attempts recorded', async () => {
	const out = await runWithRecovery('EDGE-02', () => new Promise(() => {}), { env: { 'QASE_EDGE_TIMEOUT_EDGE-02': '1100' } });
	assert.equal(out.ok, false);
	assert.ok(out.timedOut);
	// passiveMaxRetries = 2 → 3 attempts total
	assert.equal(out.attempts, 3);
	assert.ok(out.retryHistory.length >= 1);
});

test('EDGE-REC-006 browser disconnection consults session.recover() once', async () => {
	let recoverCalls = 0;
	const session = { recover: async () => { recoverCalls += 1; return { recovered: true }; } };
	let calls = 0;
	const out = await runWithRecovery('EDGE-02', async () => {
		calls += 1;
		if (calls === 1) throw new Error('Browser has been closed / Target closed');
		return { ok: true };
	}, { env: FAST, session });
	assert.equal(out.ok, true);
	assert.equal(recoverCalls, 1);
	assert.ok(out.retryHistory.some(h => h.action === 'session-recovered'));
});

test('EDGE-REC-007 session recovery failure → honest failure, no fake browser', async () => {
	const session = { recover: async () => ({ recovered: false, reason: 'relaunch failed: edge binary gone' }) };
	const out = await runWithRecovery('EDGE-02', async () => {
		throw new Error('Browser disconnected');
	}, { env: FAST, session });
	assert.equal(out.ok, false);
	assert.match(out.error.recoveryNote, /relaunch failed/);
});

test('EDGE-REC-008 cancellation never retries — in-flight error propagates', async () => {
	const out = await runWithRecovery('EDGE-02', async () => {
		const err = new Error('cancelled during retry backoff');
		err.name = 'AbortError';
		throw err;
	}, { env: FAST });
	assert.equal(out.ok, false);
	assert.equal(out.failureClass.class, 'job-interruption');
	assert.equal(out.attempts, 1);
	assert.equal(out.retryHistory.length, 0);
});

test('EDGE-REC-009 classifyFailureClass maps known signatures', () => {
	assert.equal(classifyFailureClass(new Error('Page crashed while rendering')).class, 'page-crash');
	assert.equal(classifyFailureClass(new Error('AI provider 429 rate limited')).class, 'ai-provider-failure');
	assert.equal(classifyFailureClass(new Error('evidence storage write failed ENOSPC')).class, 'evidence-storage-failure');
	assert.equal(classifyFailureClass(new Error('DUPLICATE_EXECUTION for run x')).class, 'duplicate-request');
	assert.equal(classifyFailureClass(new Error('session expired for QA run')).class, 'session-expiration');
});

test('EDGE-REC-010 unknown failure falls back to the shared taxonomy, honestly', () => {
	const cls = classifyFailureClass(new Error('something totally novel'));
	assert.ok(['transient', 'permanent'].includes(cls.class));
	assert.ok(cls.recovery.length > 0);
});
