import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planEdgeExecution } from './edgePlanner.js';
import { executeByMode, resolveExecutionMode, EXECUTION_MODES, defaultConditionalRules } from './edgeModes.js';

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
const ALL_ON = { isEnabled: () => true };

function makeFakeLock() {
	// Mirrors the REAL edgePageLock semantics: FIFO queue, owner-only release.
	let owner = null;
	const waiters = [];
	return {
		withPageLock: async (moduleId, fn) => {
			while (owner) {
				await new Promise(resolve => waiters.push(resolve));
			}
			owner = moduleId;
			try { return await fn(); } finally {
				owner = null;
				const next = waiters.shift();
				if (next) next();
			}
		},
		overlapObserved: () => null,
	};
}

test('EDGE-MODE-001 mode resolution: default hybrid, env default, unknown throws', () => {
	assert.equal(resolveExecutionMode(null, {}), 'hybrid');
	assert.equal(resolveExecutionMode(undefined, undefined), 'hybrid');
	assert.equal(resolveExecutionMode('sequential', {}), 'sequential');
	assert.equal(resolveExecutionMode(null, { QASE_EDGE_ORCH_MODE: 'parallel' }), 'parallel');
	assert.throws(() => resolveExecutionMode('turbo', {}), /unknown execution mode/);
	assert.deepEqual([...EXECUTION_MODES], ['sequential', 'parallel', 'hybrid', 'selective', 'conditional']);
});

test('EDGE-MODE-002 hybrid: passive modules overlap; page-changing modules hold the page lock exclusively', async () => {
	const lock = makeFakeLock();
	const startTimes = {};
	const overlap = { passive: 0 };
	const plan = planEdgeExecution(ALL_ON);
	const out = await executeByMode({
		plan,
		mode: 'hybrid',
		env: { QASE_EDGE_ORCH_CONCURRENCY: '4' },
		runModule: async (id, { executionMode }) => {
			startTimes[id] = Date.now();
			const pageChanging = id === 'EDGE-04' || id === 'EDGE-07';
			if (pageChanging) {
				return lock.withPageLock(id, async () => {
					await sleep(25);
					return { status: 'Passed', moduleId: id, executionMode };
				});
			}
			overlap.passive += 1;
			await sleep(25);
			return { status: 'Passed', moduleId: id, executionMode };
		},
	});
	assert.equal(out.snapshot.completed, plan.willExecute.length);
	// The depth-2 passive wave (EDGE-02, EDGE-09) overlapped in time.
	assert.ok(Math.abs(startTimes['EDGE-02'] - startTimes['EDGE-09']) < 20, 'passive modules started within the same wave');
	// Page-changing modules never overlap (lock exclusivity held).
	const a = startTimes['EDGE-04'], b = startTimes['EDGE-07'];
	assert.ok(Math.abs(a - b) >= 25, 'EDGE-04 and EDGE-07 did not overlap (page lock)');
	// EDGE-10 started after EDGE-02 (required dep).
	assert.ok(startTimes['EDGE-10'] > startTimes['EDGE-02']);
	// EDGE-11 is last.
	const last = Object.entries(startTimes).sort((x, y) => y[1] - x[1])[0][0];
	assert.equal(last, 'EDGE-11');
});

test('EDGE-MODE-003 sequential: no two modules ever overlap regardless of type', async () => {
	let active = 0, maxActive = 0;
	const plan = planEdgeExecution(ALL_ON);
	const out = await executeByMode({
		plan,
		mode: 'sequential',
		env: { QASE_EDGE_ORCH_CONCURRENCY: '8' }, // sequential must ignore the budget
		runModule: async id => {
			active += 1; maxActive = Math.max(maxActive, active);
			await sleep(12);
			active -= 1;
			return { status: 'Passed', moduleId: id };
		},
	});
	assert.equal(maxActive, 1, `strictly one at a time (observed ${maxActive})`);
	assert.equal(out.mode, 'sequential');
	assert.equal(out.snapshot.completed, plan.willExecute.length);
});

test('EDGE-MODE-004 parallel: independent modules run concurrently, bounded by the limit', async () => {
	let active = 0, maxActive = 0;
	const plan = planEdgeExecution(ALL_ON);
	await executeByMode({
		plan,
		mode: 'parallel',
		env: { QASE_EDGE_ORCH_CONCURRENCY: '2' },
		runModule: async id => {
			active += 1; maxActive = Math.max(maxActive, active);
			await sleep(15);
			active -= 1;
			return { status: 'Passed', moduleId: id };
		},
	});
	assert.ok(maxActive > 1, 'parallel mode overlaps independent modules');
	assert.ok(maxActive <= 2, 'bounded by the concurrency limit');
});

test('EDGE-MODE-005 selective: only the requested module + auto-included required deps execute', async () => {
	const ran = [];
	const plan = planEdgeExecution({ selected: ['EDGE-06'], ...ALL_ON });
	assert.deepEqual([...plan.willExecute], ['EDGE-01', 'EDGE-02', 'EDGE-06']);
	await executeByMode({
		plan,
		mode: 'selective',
		runModule: async id => { ran.push(id); return { status: 'Passed', moduleId: id }; },
	});
	assert.deepEqual(ran, ['EDGE-01', 'EDGE-02', 'EDGE-06']);
});

test('EDGE-MODE-006 conditional: zero shadow roots → EDGE-03 skipped honestly with recorded reason', async () => {
	const ran = [];
	const plan = planEdgeExecution(ALL_ON);
	const out = await executeByMode({
		plan,
		mode: 'conditional',
		context: { dependencyOutputs: { 'EDGE-02': { shadowRootCount: 0 } } },
		runModule: async id => { ran.push(id); return { status: 'Passed', moduleId: id }; },
	});
	assert.ok(!ran.includes('EDGE-03'), 'EDGE-03 not executed');
	const cond = out.plan.conditionals.find(c => c.moduleId === 'EDGE-03');
	assert.ok(cond, 'conditional skip recorded');
	assert.match(cond.reason, /zero shadow roots/);
	// dependents of the skipped module that require it are excluded/blocked, not silently dropped
	const blockedOrExcluded = [...out.plan.blocked, ...out.plan.excluded].map(e => e.moduleId);
	assert.ok(blockedOrExcluded.includes('EDGE-03'));
});

test('EDGE-MODE-007 conditional: no CDP → EDGE-09 Not Supported, honest', async () => {
	const plan = planEdgeExecution(ALL_ON);
	const out = await executeByMode({
		plan,
		mode: 'conditional',
		context: { cdpAvailable: false },
		runModule: async id => ({ status: 'Passed', moduleId: id }),
	});
	const cond = out.plan.conditionals.find(c => c.moduleId === 'EDGE-09');
	assert.ok(cond);
	assert.equal(cond.action, 'not-supported');
	assert.match(cond.reason, /CDP/);
});

test('EDGE-MODE-008 empty plan: honest empty result, nothing executed', async () => {
	const plan = planEdgeExecution({ selected: [], ...ALL_ON });
	let ran = 0;
	const out = await executeByMode({ plan, mode: 'hybrid', runModule: async () => { ran += 1; return { status: 'Passed' }; } });
	assert.equal(ran, 0);
	assert.equal(out.snapshot, null);
	assert.match(out.note, /nothing to execute/);
});

test('EDGE-MODE-009 module failure mid-mode: dependents blocked, execution finishes with partials', async () => {
	const plan = planEdgeExecution(ALL_ON);
	const out = await executeByMode({
		plan,
		mode: 'hybrid',
		env: { 'QASE_EDGE_TIMEOUT_EDGE-02': '10000' },
		runModule: async id => {
			if (id === 'EDGE-02') return { status: 'Failed', moduleId: id, errors: ['DOM unreadable'] };
			return { status: 'Passed', moduleId: id };
		},
	});
	const byId = Object.fromEntries(out.snapshot.modules.map(m => [m.moduleId, m]));
	assert.equal(byId['EDGE-02'].state, 'failed');
	for (const id of ['EDGE-03', 'EDGE-05', 'EDGE-06', 'EDGE-08', 'EDGE-10', 'EDGE-11']) {
		assert.equal(byId[id].state, 'blocked', `${id} blocked`);
	}
	assert.equal(byId['EDGE-01'].state, 'completed');
	assert.equal(byId['EDGE-09'].state, 'completed');
	assert.equal(out.snapshot.terminal, plan.willExecute.length);
});

test('EDGE-MODE-010 default conditional rules ship with the shadow-DOM and CDP rules', () => {
	const rules = defaultConditionalRules();
	const ids = rules.map(r => r.moduleId);
	assert.deepEqual(ids, ['EDGE-03', 'EDGE-09']);
	assert.equal(typeof rules[0].when, 'function');
});
