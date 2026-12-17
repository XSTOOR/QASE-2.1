import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEdgeLifecycle, EDGE_LIFECYCLE_VERSION } from './edgeLifecycle.js';

const ENV_ON = { QASE_EDGE_ENABLED: 'true', QASE_EDGE_INTERACTION_ENABLED: 'true', QASE_NETWORK_RUNTIME_VALIDATION: 'true', QASE_BUG_DETECTION: 'true' };
const events = [];
const lc = () => createEdgeLifecycle(ENV_ON, { log: e => events.push(e) });

test('EDGE-LIFE-001 unknown module id is refused', async () => {
	const l = lc();
	assert.throws(() => l.validate('EDGE-99'), /unknown module id/);
	await assert.rejects(() => l.initialize('EDGE-99', async () => ({})), /unknown module id/);
	assert.throws(() => l.register({ id: 'EDGE-99' }), /unknown module id/);
});

test('EDGE-LIFE-002 duplicate registration prevented', () => {
	const l = lc();
	assert.throws(() => l.register({ id: 'EDGE-02', name: 'dup' }), /duplicate registration/);
	assert.throws(() => l.register({ id: 'EDGE-42' }), /unknown module id/);
});

test('EDGE-LIFE-003 validation checks registered dependencies and config', () => {
	const l = lc();
	const v = l.validate('EDGE-03');
	assert.equal(v.valid, true);
	assert.deepEqual(v.problems, []);
	const v10 = l.validate('EDGE-10');
	assert.equal(v10.valid, true);
});

test('EDGE-LIFE-004 disabled module cannot initialize and is skipped, not executed', async () => {
	const l = createEdgeLifecycle({ ...ENV_ON, QASE_EDGE_INTERACTION_ENABLED: 'false' }, { log: () => {} });
	await assert.rejects(() => l.initialize('EDGE-07', async () => ({ moduleId: 'EDGE-07', status: 'Passed' })), /disabled/);
	const res = await l.execute('EDGE-07', {});
	assert.equal(res.status, 'Skipped');
	assert.match(res.reason, /disabled/);
});

test('EDGE-LIFE-005 uninitialized module execution refused', async () => {
	const l = lc();
	await assert.rejects(() => l.execute('EDGE-02', {}), /not initialized/);
});

test('EDGE-LIFE-006 initialized module with executor executes; cancellation pre-start returns Cancelled', async () => {
	const l = lc();
	let ran = false;
	await l.initialize('EDGE-02', async (input) => {
		ran = true;
		return { moduleId: 'EDGE-02', status: 'Passed', startedAt: '2026-12-16T10:00:00Z' };
	});
	const out = await l.execute('EDGE-02', {});
	assert.equal(out.status, 'Passed');
	assert.equal(ran, true);
	const cancelled = await l.execute('EDGE-02', { cancellation: { cancelled: true } });
	assert.equal(cancelled.status, 'Cancelled');
});

test('EDGE-LIFE-007 pause/resume only for declared modules; lifecycle states tracked', () => {
	const l = lc();
	assert.throws(() => l.pause('EDGE-02'), /does not declare pause support/);
	assert.throws(() => l.resume('EDGE-02'), /not paused/);
	// cancel + reset work for any module
	const c = l.cancel('EDGE-02');
	assert.equal(c.lifecycleState, 'cancelled');
	const r = l.reset('EDGE-02');
	assert.equal(r.lifecycleState, 'registered');
});

test('EDGE-LIFE-008 unregister requires an authorized role', () => {
	const l = lc();
	assert.throws(() => l.unregister('EDGE-02', 'viewer'), /unauthorized role/);
	const res = l.unregister('EDGE-02', 'owner');
	assert.deepEqual(res, { moduleId: 'EDGE-02', unregistered: true });
	assert.throws(() => l.validate('EDGE-02'), /unknown module id/);
});

test('EDGE-LIFE-009 enable/disable are role-gated and logged', () => {
	const l = lc();
	assert.throws(() => l.disable('EDGE-02', 'developer'), /unauthorized role/);
	const d = l.disable('EDGE-02', 'admin', 'maintenance');
	assert.equal(d.enabled, false);
	const e = l.enable('EDGE-02', 'owner');
	assert.equal(e.enabled, true);
	assert.ok(events.some(x => x.event === 'module-disabled' && x.moduleId === 'EDGE-02'));
});

test('EDGE-LIFE-010 version exported', () => {
	assert.equal(EDGE_LIFECYCLE_VERSION, '1.0.0');
});
