import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEdgePageLock, EDGE_PAGE_LOCK_VERSION } from './edgePageLock.js';

const sleep = ms => new Promise(r => setTimeout(r, ms));

test('EDGE-LOCK-001 concurrent page-changing operations serialize (FIFO, both succeed, order logged)', async () => {
	const events = [];
	const lock = createEdgePageLock({ log: e => events.push(e) });
	const order = [];
	const [a, b] = await Promise.all([
		lock.withPageLock('EDGE-07', async () => { order.push('interaction-start'); await sleep(30); order.push('interaction-end'); }),
		lock.withPageLock('EDGE-04', async () => { order.push('snapshot-start'); await sleep(10); order.push('snapshot-end'); }),
	]);
	assert.deepEqual(order, ['interaction-start', 'interaction-end', 'snapshot-start', 'snapshot-end']);
	const acquires = events.filter(e => e.event === 'page-lock-acquired').map(e => e.moduleId);
	assert.deepEqual(acquires, ['EDGE-07', 'EDGE-04']);
	assert.ok(lock.idle());
});

test('EDGE-LOCK-002 read-only operations run without the lock', async () => {
	const events = [];
	const lock = createEdgePageLock({ log: e => events.push(e) });
	// Hold the page lock, then run a read-only op — it must NOT wait.
	const held = lock.acquire('EDGE-07', 'interaction');
	const readDone = lock.withPageLock('EDGE-02', async () => 'read-ok', { readOnly: true });
	assert.equal(await readDone, 'read-ok');
	assert.equal(lock.currentOwner()?.moduleId, 'EDGE-07', 'read-only bypassed the held lock');
	assert.equal(lock.queueLength(), 0);
	lock.release('EDGE-07');
	await held;
});

test('EDGE-LOCK-003 release by non-owner is recorded, not fatal; owner release works', async () => {
	const events = [];
	const lock = createEdgePageLock({ log: e => events.push(e) });
	await lock.acquire('EDGE-04', 'snapshot');
	const r = lock.release('EDGE-07');
	assert.equal(r.released, false);
	assert.equal(r.heldBy, 'EDGE-04');
	assert.ok(events.some(e => e.event === 'page-lock-release-ignored'));
	const ok = lock.release('EDGE-04');
	assert.equal(ok.released, true);
	assert.equal(lock.currentOwner(), null);
});

test('EDGE-LOCK-004 acquisition timeout rejects the waiter, owner unaffected', async () => {
	const lock = createEdgePageLock({ timeoutMs: 30 });
	await lock.acquire('EDGE-04', 'snapshot');
	await assert.rejects(() => lock.acquire('EDGE-07', 'interaction'), /timed out/);
	assert.equal(lock.currentOwner()?.moduleId, 'EDGE-04');
	lock.release('EDGE-04');
	assert.ok(lock.idle());
});

test('EDGE-LOCK-005 dead-owner reclamation frees the lock', async () => {
	let alive = true;
	const lock = createEdgePageLock({ healthCheck: () => alive });
	await lock.acquire('EDGE-07', 'interaction');
	alive = false; // owner "died" (page closed)
	assert.equal(lock.reclaimIfDead(), true);
	assert.equal(lock.currentOwner(), null);
	// A new module can acquire immediately.
	await lock.acquire('EDGE-04', 'snapshot');
	lock.release('EDGE-04');
});

test('EDGE-LOCK-006 drain rejects queued waiters at teardown', async () => {
	const lock = createEdgePageLock();
	await lock.acquire('EDGE-04', 'snapshot');
	const waiter = lock.acquire('EDGE-07', 'interaction');
	// let the waiter enqueue
	await sleep(5);
	lock.drain('session closed');
	await assert.rejects(() => waiter, /drained: session closed/);
	assert.ok(lock.idle());
});

test('EDGE-LOCK-007 version + withPageLock releases on throw', async () => {
	assert.equal(EDGE_PAGE_LOCK_VERSION, '1.0.0');
	const lock = createEdgePageLock();
	await assert.rejects(() => lock.withPageLock('EDGE-07', async () => { throw new Error('boom'); }), /boom/);
	assert.ok(lock.idle(), 'lock released even when the body threw');
});
