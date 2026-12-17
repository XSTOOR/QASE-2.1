import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEdgeModuleAdapters, runWithLockPolicy, EDGE_ADAPTERS_VERSION } from './edgeModuleAdapters.js';
import { createEdgePageLock } from './edgePageLock.js';

const ALL_GATES_OFF = {};
const GATES_ON = {
	QASE_EDGE_ENABLED: 'true',
	QASE_EDGE_INTERACTION_ENABLED: 'true',
	QASE_NETWORK_RUNTIME_VALIDATION: 'true',
	QASE_BUG_DETECTION: 'true',
};

test('EDGE-ADAPT-001 all 11 adapters exist with a version', () => {
	const adapters = createEdgeModuleAdapters({ services: {}, env: ALL_GATES_OFF });
	assert.equal(EDGE_ADAPTERS_VERSION, '1.0.0');
	const ids = Object.keys(adapters.adapters);
	assert.equal(ids.length, 11);
	for (const id of ['EDGE-01', 'EDGE-02', 'EDGE-03', 'EDGE-04', 'EDGE-05', 'EDGE-06', 'EDGE-07', 'EDGE-08', 'EDGE-09', 'EDGE-10', 'EDGE-11']) {
		assert.equal(typeof adapters.adapters[id], 'function', `${id} adapter`);
	}
});

test('EDGE-ADAPT-002 gate off → Not Supported with honest reason, never fabricated', async () => {
	const adapters = createEdgeModuleAdapters({
		services: { 'EDGE-07': async () => ({ status: 'Passed' }) },
		env: { QASE_EDGE_INTERACTION_ENABLED: 'false' },
	});
	const out = await adapters.adapters['EDGE-07']({ executionId: 'e', executionMode: 'sequential' });
	assert.equal(out.status, 'Not Supported');
	assert.match(out.skippedChecks[0], /gate QASE_EDGE_INTERACTION_ENABLED is not enabled/);
	assert.equal(out.startedAt !== undefined, true);
});

test('EDGE-ADAPT-003 gate on → real service invoked and its raw output returned', async () => {
	let called = 0;
	const adapters = createEdgeModuleAdapters({
		services: { 'EDGE-02': async (input) => { called += 1; return { status: 'Passed', counts: { elements: 3 }, evidenceIds: [] }; } },
		env: GATES_ON,
	});
	const out = await adapters.adapters['EDGE-02']({ executionId: 'e', executionMode: 'safe-parallel' });
	assert.equal(out.status, 'Passed');
	assert.equal(out.counts.elements, 3);
	assert.equal(called, 1);
});

test('EDGE-ADAPT-004 service throws → adapter reports Errored honestly', async () => {
	const adapters = createEdgeModuleAdapters({
		services: { 'EDGE-04': async () => { throw new Error('snapshot engine crashed'); } },
		env: GATES_ON,
	});
	const out = await adapters.adapters['EDGE-04']({});
	assert.equal(out.status, 'Errored');
	assert.match(out.errors[0], /snapshot engine crashed/);
});

test('EDGE-ADAPT-005 no implementation wired → Not Supported with the reason', async () => {
	const adapters = createEdgeModuleAdapters({ services: {}, env: GATES_ON });
	const out = await adapters.adapters['EDGE-10']({});
	assert.equal(out.status, 'Not Supported');
	assert.match(out.summary, /no implementation wired/);
});

test('EDGE-ADAPT-006 page-changing module runs inside the shared page lock; passive module does not', async () => {
	const events = [];
	const lock = createEdgePageLock({ log: e => events.push(e) });
	const session = { lock };
	const passive = await runWithLockPolicy('EDGE-02', { sharedBrowser: session }, async () => 'no-lock');
	assert.equal(passive, 'no-lock');
	assert.equal(events.filter(e => e.event === 'page-lock-acquired').length, 0, 'passive module never locks');
	const pageChanging = await runWithLockPolicy('EDGE-07', { sharedBrowser: session }, async () => 'locked');
	assert.equal(pageChanging, 'locked');
	assert.equal(events.filter(e => e.event === 'page-lock-acquired').length, 1, 'interaction acquired the lock');
	assert.ok(lock.idle());
});

test('EDGE-ADAPT-007 lock-body throw propagates and the lock is released', async () => {
	const lock = createEdgePageLock();
	const session = { lock };
	await assert.rejects(() => runWithLockPolicy('EDGE-04', { sharedBrowser: session }, async () => { throw new Error('page died'); }), /page died/);
	assert.ok(lock.idle());
});
