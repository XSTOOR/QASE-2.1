import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEdgeScheduler, resolveConcurrency, SCHEDULER_MODULE_STATES } from './edgeScheduler.js';

const SIMPLE_PLAN = ['EDGE-01', 'EDGE-02', 'EDGE-03', 'EDGE-05', 'EDGE-06'];

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

test('EDGE-SCHD-001 resolveConcurrency: default 3, env override, floor 1, ceil 11', () => {
	assert.equal(resolveConcurrency({}), 3);
	assert.equal(resolveConcurrency(undefined), 3);
	assert.equal(resolveConcurrency({ QASE_EDGE_ORCH_CONCURRENCY: '5' }), 5);
	assert.equal(resolveConcurrency({ QASE_EDGE_ORCH_CONCURRENCY: '1' }), 1);
	assert.equal(resolveConcurrency({ QASE_EDGE_ORCH_CONCURRENCY: '0' }), 3); // invalid → default
	assert.equal(resolveConcurrency({ QASE_EDGE_ORCH_CONCURRENCY: '99' }), 11); // clamped
});

test('EDGE-SCHD-002 dependency readiness: EDGE-02 only starts after EDGE-01 finished', async () => {
	const events = [];
	const s = createEdgeScheduler({
		moduleIds: ['EDGE-01', 'EDGE-02'],
		runModule: async id => { events.push(`start:${id}`); await sleep(20); events.push(`end:${id}`); return { status: 'Passed' }; },
		concurrency: 4,
	});
	await s.drain('parallel');
	const i1 = events.indexOf('start:EDGE-01');
	const i2 = events.indexOf('start:EDGE-02');
	const i1e = events.indexOf('end:EDGE-01');
	assert.ok(i2 > i1e, 'EDGE-02 starts only after EDGE-01 ended');
	assert.equal(i1, 0);
});

test('EDGE-SCHD-003 concurrency limit: at most N modules active at once', async () => {
	const plan = ['EDGE-02', 'EDGE-03', 'EDGE-05', 'EDGE-06', 'EDGE-08', 'EDGE-09']; // all depth siblings-ish, no deps between them
	let active = 0;
	let maxActive = 0;
	const s = createEdgeScheduler({
		moduleIds: plan,
		runModule: async () => {
			active += 1; maxActive = Math.max(maxActive, active);
			await sleep(30);
			active -= 1;
			return { status: 'Passed' };
		},
		concurrency: 2,
	});
	const snap = await s.drain('parallel');
	assert.equal(maxActive, 2, `max concurrent = 2 (observed ${maxActive})`);
	assert.equal(snap.completed, plan.length);
});

test('EDGE-SCHD-004 concurrency 1 degenerates to strictly sequential', async () => {
	const plan = ['EDGE-02', 'EDGE-05', 'EDGE-06'];
	const active = [];
	let cur = 0, maxCur = 0;
	const s = createEdgeScheduler({
		moduleIds: plan,
		runModule: async id => {
			cur += 1; maxCur = Math.max(maxCur, cur);
			await sleep(15);
			cur -= 1;
			return { status: 'Passed' };
		},
		concurrency: 1,
	});
	await s.drain('parallel');
	assert.equal(maxCur, 1);
});

test('EDGE-SCHD-005 no duplicate scheduling: each module runs exactly once', async () => {
	const counts = new Map();
	const plan = ['EDGE-01', 'EDGE-02', 'EDGE-03', 'EDGE-05', 'EDGE-06', 'EDGE-10', 'EDGE-11'];
	const s = createEdgeScheduler({
		moduleIds: plan,
		runModule: async id => { counts.set(id, (counts.get(id) ?? 0) + 1); return { status: 'Passed' }; },
		concurrency: 3,
	});
	await s.drain('hybrid');
	for (const id of plan) assert.equal(counts.get(id), 1, `${id} ran exactly once`);
});

test('EDGE-SCHD-006 required-dep failure blocks only dependents; independents complete', async () => {
	const plan = ['EDGE-01', 'EDGE-02', 'EDGE-03', 'EDGE-05', 'EDGE-06', 'EDGE-10'];
	const s = createEdgeScheduler({
		moduleIds: plan,
		runModule: async id => {
			if (id === 'EDGE-02') return { status: 'Failed', errors: ['DOM unreadable'] };
			return { status: 'Passed' };
		},
		concurrency: 3,
	});
	const snap = await s.drain('hybrid');
	const byId = Object.fromEntries(snap.modules.map(m => [m.moduleId, m]));
	assert.equal(byId['EDGE-02'].state, 'failed');
	// EDGE-03/05/06/10 all require EDGE-02 → blocked with recorded reason
	for (const id of ['EDGE-03', 'EDGE-05', 'EDGE-06', 'EDGE-10']) {
		assert.equal(byId[id].state, 'blocked', `${id} blocked`);
		assert.equal(byId[id].result.blockedBy, 'EDGE-02');
	}
	// EDGE-01 is independent of EDGE-02's failure → completed
	assert.equal(byId['EDGE-01'].state, 'completed');
	// blocked counts as terminal — drain finished
	assert.equal(snap.terminal, plan.length);
});

test('EDGE-SCHD-007 rerun of a failed module re-executes ONLY that module', async () => {
	const runs = [];
	const plan = ['EDGE-01', 'EDGE-02', 'EDGE-03'];
	let failEdge02 = true;
	const s = createEdgeScheduler({
		moduleIds: plan,
		runModule: async id => {
			runs.push(id);
			if (id === 'EDGE-02' && failEdge02) return { status: 'Failed', errors: ['first attempt failed'] };
			return { status: 'Passed' };
		},
		concurrency: 3,
	});
	await s.drain('hybrid');
	assert.deepEqual(runs, ['EDGE-01', 'EDGE-02']); // EDGE-03 was blocked, never ran
	failEdge02 = false;
	await s.rerunModule('EDGE-02');
	assert.equal(runs.filter(r => r === 'EDGE-02').length, 2, 'EDGE-02 re-executed');
	assert.equal(runs.filter(r => r === 'EDGE-01').length, 1, 'EDGE-01 NOT re-executed');
	// previously-blocked EDGE-03 ran after the successful rerun
	assert.ok(runs.includes('EDGE-03'), 'blocked dependent ran after rerun');
	const snap = s.snapshot();
	const byId = Object.fromEntries(snap.modules.map(m => [m.moduleId, m]));
	assert.equal(byId['EDGE-02'].state, 'completed');
	assert.equal(byId['EDGE-03'].state, 'completed');
});

test('EDGE-SCHD-008 rerun refuses a passing module (rerun failed only)', async () => {
	const s = createEdgeScheduler({
		moduleIds: ['EDGE-01'],
		runModule: async () => ({ status: 'Passed' }),
	});
	await s.drain('hybrid');
	await assert.rejects(() => s.rerunModule('EDGE-01'), err => err.code === 'NOT_RERUNNABLE');
});

test('EDGE-SCHD-009 rerun refuses modules not in the plan', async () => {
	const s = createEdgeScheduler({ moduleIds: ['EDGE-01'], runModule: async () => ({ status: 'Passed' }) });
	await s.drain('hybrid');
	await assert.rejects(() => s.rerunModule('EDGE-09'), err => err.code === 'NOT_IN_PLAN');
});

test('EDGE-SCHD-010 cancel: everything not terminal becomes cancelled; snapshot honest', async () => {
	const s = createEdgeScheduler({
		moduleIds: ['EDGE-01', 'EDGE-02', 'EDGE-03'],
		runModule: async id => { await sleep(30); return { status: 'Passed' }; },
		concurrency: 1,
	});
	const p = s.drain('hybrid');
	await sleep(5); // EDGE-01 in flight
	const snap = s.cancel();
	await p;
	const byId = Object.fromEntries(snap.modules.map(m => [m.moduleId, m]));
	assert.equal(byId['EDGE-01'].state, 'cancelled');
	assert.equal(byId['EDGE-02'].state, 'cancelled');
	assert.equal(byId['EDGE-03'].state, 'cancelled');
});

test('EDGE-SCHD-011 resumePending resumes non-terminal modules in-process with honest restart note', async () => {
	let pass = true;
	const s = createEdgeScheduler({
		moduleIds: ['EDGE-01', 'EDGE-02', 'EDGE-03'],
		runModule: async id => {
			if (id === 'EDGE-03' && pass) throw new Error('interrupted'); // drain keeps going; EDGE-03 ends failed
			return { status: 'Passed' };
		},
		concurrency: 2,
	});
	await s.drain('hybrid');
	pass = false;
	const res = await s.resumePending();
	// EDGE-03 failed → terminal; nothing pending → honest answer
	assert.equal(res.resumable, false);
	assert.match(res.reason, /nothing pending/);
	// Simulate interrupted (not cancelled) work: abort the drain while a module
	// is in flight — non-terminal modules stay resumable via resumePending.
	const s2 = createEdgeScheduler({
		moduleIds: ['EDGE-01', 'EDGE-02'],
		runModule: async () => { await sleep(25); return { status: 'Passed' }; },
		concurrency: 1,
	});
	const controller = new AbortController();
	const p = s2.drain('hybrid', { signal: controller.signal });
	await sleep(5); // EDGE-01 in flight
	controller.abort();
	await p;
	// EDGE-01 finished as cancelled, EDGE-02 never ran → pending
	const res2 = await s2.resumePending();
	assert.equal(res2.resumable, true);
	assert.match(res2.note, /NOT recoverable/);
	const byId = Object.fromEntries(res2.snapshot.modules.map(m => [m.moduleId, m]));
	assert.equal(byId['EDGE-01'].state, 'completed');
	assert.equal(byId['EDGE-02'].state, 'completed');
});

test('EDGE-SCHD-012 scheduler states vocabulary complete and used', async () => {
	const s = createEdgeScheduler({ moduleIds: ['EDGE-01'], runModule: async () => ({ status: 'Passed' }) });
	assert.ok(SCHEDULER_MODULE_STATES.includes('queued'));
	assert.ok(SCHEDULER_MODULE_STATES.includes('active'));
	const snap = await s.drain('hybrid');
	assert.ok(SCHEDULER_MODULE_STATES.includes(snap.modules[0].state));
});

test('EDGE-SCHD-013 unknown module id rejected at scheduler creation', () => {
	assert.throws(() => createEdgeScheduler({ moduleIds: ['EDGE-99'], runModule: async () => ({}) }), /unknown module/);
});
