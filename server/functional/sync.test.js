import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withSync, waitFor, waitForDomQuiet, SYNC_FAILURES } from './sync.js';

function verb(overrides = {}) {
	return { dispatched: false, verb: 'click', elementId: 'e1', label: 'Save', before: null, after: null, refused: null, error: 'timeout: 5000ms exceeded', syncFailure: 'timeout', detail: {}, ...overrides };
}

test('dispatched verbs pass through untouched', async () => {
	const evidence = verb({ dispatched: true, error: null, syncFailure: null });
	assert.equal((await withSync(async () => evidence)).dispatched, true);
});

test('refused verbs never retry', async () => {
	let calls = 0;
	const result = await withSync(async () => { calls++; return verb({ refused: 'destructive' }); }, { revalidate: async () => ({ found: true }) });
	assert.equal(calls, 1);
	assert.ok(result.refused);
});

test('transient failure retries once after successful revalidation', async () => {
	let calls = 0;
	const result = await withSync(async () => {
		calls++;
		return calls === 1 ? verb() : verb({ dispatched: true, error: null, syncFailure: null, detail: { retries: 1 } });
	}, { revalidate: async () => ({ found: true }) });
	assert.equal(calls, 2);
	assert.equal(result.dispatched, true);
});

test('revalidation failure blocks the retry and records stale-element', async () => {
	let calls = 0;
	const result = await withSync(async () => { calls++; return verb(); }, { revalidate: async () => ({ found: false, reason: 'gone' }) });
	assert.equal(calls, 1);
	assert.equal(result.syncFailure, 'stale-element');
	assert.match(result.detail.reason, /not re-located/);
});

test('noRetry actions are never retried (irreversible/duplicating)', async () => {
	let calls = 0;
	const result = await withSync(async () => { calls++; return verb(); }, { noRetry: true, revalidate: async () => ({ found: true }) });
	assert.equal(calls, 1);
	assert.match(result.detail.reason, /not retried/);
});

test('a submit identified at dispatch is never retried after a timeout', async () => {
	let calls = 0;
	const result = await withSync(async () => { calls++; return verb({ detail: { noRetry: true } }); }, {
		revalidate: async () => ({ found: true }),
	});
	assert.equal(calls, 1);
	assert.equal(result.detail.retries, 0);
});

test('hard sync failures (stale, disconnected) are not retried', async () => {
	let calls = 0;
	const result = await withSync(async () => { calls++; return verb({ syncFailure: 'disconnected', error: 'Target closed' }); }, { revalidate: async () => ({ found: true }) });
	assert.equal(calls, 1);
	assert.match(result.detail.reason, /hard sync failure/);
});

test('zero retry budget short-circuits', async () => {
	let calls = 0;
	const result = await withSync(async () => { calls++; return verb(); }, { maxRetries: 0, revalidate: async () => ({ found: true }) });
	assert.equal(calls, 1);
	assert.match(result.detail.reason, /budget is zero/);
});

test('waitFor polls a predicate to truthy', async () => {
	let flips = 0;
	const page = { isClosed: () => false, evaluate: async () => ++flips >= 3 };
	assert.equal(await waitFor(page, () => true, { timeoutMs: 1000, pollMs: 5 }), true);
	assert.equal(flips, 3);
});

test('waitFor times out honestly', async () => {
	const page = { isClosed: () => false, evaluate: async () => false };
	assert.equal(await waitFor(page, () => true, { timeoutMs: 80, pollMs: 10 }), false);
});

test('waitFor rejects non-function predicate', async () => {
	await assert.rejects(() => waitFor({ evaluate: async () => true }, 'not-a-function'), { code: 'FUNCTIONAL_INVALID_WAIT' });
});

test('waitForDomQuiet returns false on a closed page', async () => {
	assert.equal(await waitForDomQuiet({ isClosed: () => true }), false);
});

test('sync failure taxonomy is frozen', () => {
	assert.ok(Object.isFrozen(SYNC_FAILURES));
	assert.deepEqual([...SYNC_FAILURES], ['stale-element', 'timeout', 'not-visible', 'covered', 'disconnected', 'unknown']);
});
