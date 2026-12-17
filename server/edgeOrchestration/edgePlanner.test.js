import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planEdgeExecution, validateDependencyGraph, resolveFailureImpact, EDGE_PLANNER_VERSION } from './edgePlanner.js';
import { EDGE_MODULE_ROWS } from './edgeModuleRegistry.js';

const ALL_ON = () => true;

test('EDGE-PLAN-001 all-modules plan orders dependencies correctly', () => {
	const plan = planEdgeExecution({ isEnabled: ALL_ON });
	assert.equal(EDGE_PLANNER_VERSION, '1.0.0');
	assert.equal(plan.willExecute.length, 11);
	const idx = id => plan.willExecute.indexOf(id);
	assert.ok(idx('EDGE-02') < idx('EDGE-03'));
	for (const id of ['EDGE-03', 'EDGE-04', 'EDGE-05', 'EDGE-06', 'EDGE-07', 'EDGE-08']) {
		assert.ok(idx('EDGE-01') < idx(id) && idx('EDGE-02') < idx(id), `${id} after 01+02`);
	}
	assert.ok(idx('EDGE-01') < idx('EDGE-09'), 'EDGE-09 after connection');
	assert.ok(idx('EDGE-02') < idx('EDGE-10'), 'EDGE-10 after inspection');
	assert.ok(idx('EDGE-10') < idx('EDGE-11'), 'EDGE-11 last of the consumers');
	assert.equal(idx('EDGE-11'), plan.willExecute.length - 1, 'EDGE-11 is last');
	// EDGE-10 sits after ALL its input providers (required+optional present in plan).
	for (const dep of ['EDGE-03', 'EDGE-04', 'EDGE-05', 'EDGE-06', 'EDGE-07', 'EDGE-08', 'EDGE-09']) {
		assert.ok(idx(dep) < idx('EDGE-10'), `EDGE-10 after ${dep}`);
	}
});

test('EDGE-PLAN-002 selecting only EDGE-06 auto-includes EDGE-01 and EDGE-02 and reports them', () => {
	const plan = planEdgeExecution({ selected: ['EDGE-06'], isEnabled: ALL_ON });
	assert.deepEqual(plan.willExecute, ['EDGE-01', 'EDGE-02', 'EDGE-06']);
	assert.deepEqual(plan.additionallyExecuting, ['EDGE-01', 'EDGE-02']);
	assert.deepEqual(plan.requested, ['EDGE-06']);
	assert.equal(plan.excluded.length, 8);
});

test('EDGE-PLAN-003 cycles are detected with a named cycle path', () => {
	const cyclic = [
		{ id: 'A', requiredDeps: ['B'], optionalDeps: [], capabilities: [], priority: 1, timeoutMs: 1000 },
		{ id: 'B', requiredDeps: ['A'], optionalDeps: [], capabilities: [], priority: 1, timeoutMs: 1000 },
	];
	assert.throws(() => validateDependencyGraph(cyclic), /dependency cycle detected: A -> B -> A/);
	// Longer cycle names the full path
	const cyclic3 = [
		{ id: 'X', requiredDeps: ['Y'], optionalDeps: [], capabilities: [], priority: 1, timeoutMs: 1000 },
		{ id: 'Y', requiredDeps: ['Z'], optionalDeps: [], capabilities: [], priority: 1, timeoutMs: 1000 },
		{ id: 'Z', requiredDeps: ['X'], optionalDeps: [], capabilities: [], priority: 1, timeoutMs: 1000 },
	];
	assert.throws(() => validateDependencyGraph(cyclic3), /X -> Y -> Z -> X/);
});

test('EDGE-PLAN-004 failed dependency blocks only dependents with reason; independents continue', () => {
	const plan = planEdgeExecution({ isEnabled: ALL_ON, moduleStates: { 'EDGE-02': 'Failed' } });
	const blockedIds = plan.blocked.map(b => b.moduleId);
	for (const id of ['EDGE-03', 'EDGE-04', 'EDGE-05', 'EDGE-06', 'EDGE-07', 'EDGE-08', 'EDGE-10', 'EDGE-11']) {
		assert.ok(blockedIds.includes(id), `${id} blocked`);
	}
	assert.ok(!blockedIds.includes('EDGE-01'), 'connection not blocked');
	assert.ok(!blockedIds.includes('EDGE-09'), 'network (deps only on 01) continues');
	assert.ok(plan.willExecute.includes('EDGE-01') && plan.willExecute.includes('EDGE-09'));
	assert.ok(plan.blocked.every(b => /EDGE-02/.test(b.reason)), 'reasons name the failed dependency');
});

test('EDGE-PLAN-005 missing dependency (unregistered) is named in validation', () => {
	const bad = [{ ...EDGE_MODULE_ROWS[1], id: 'EDGE-02', requiredDeps: ['EDGE-99'] }];
	assert.throws(() => validateDependencyGraph(bad), /unknown dependency 'EDGE-99'/);
});

test('EDGE-PLAN-006 disabled dependency blocks only the affected requested module (with both reasons)', () => {
	const plan = planEdgeExecution({
		selected: ['EDGE-07'],
		isEnabled: id => id !== 'EDGE-02', // inspection disabled
	});
	const blocked = plan.blocked.find(b => b.moduleId === 'EDGE-07');
	assert.ok(blocked, 'EDGE-07 blocked because its required dep is disabled');
	assert.match(blocked.reason, /EDGE-02.*disabled|disabled.*EDGE-02/);
	const disabledEntry = plan.disabled.find(d => d.moduleId === 'EDGE-02');
	assert.ok(disabledEntry, 'the disabled module itself recorded');
});

test('EDGE-PLAN-007 optional dependency failure does not block; module is Inconclusive-eligible', () => {
	const impact = resolveFailureImpact('EDGE-09');
	assert.deepEqual(impact.blocked, [], 'no module requires EDGE-09');
	assert.ok(impact.inconclusiveEligible.length > 0, 'some module may continue with EDGE-09 output missing');
	assert.ok(impact.inconclusiveEligible.some(i => i.moduleId === 'EDGE-10'), 'EDGE-10 may continue with EDGE-09 output missing');
	const impact2 = resolveFailureImpact('EDGE-02');
	const blockedIds = impact2.blocked.map(b => b.moduleId);
	assert.ok(blockedIds.includes('EDGE-03'));
	assert.ok(impact2.unaffected.includes('EDGE-09'));
});

test('EDGE-PLAN-008 conditional rules skip honestly (zero shadow roots → EDGE-03 skipped)', () => {
	const plan = planEdgeExecution({
		isEnabled: ALL_ON,
		context: { shadowRoots: 0, frames: 0, cdpAvailable: true },
		conditions: [
			{ moduleId: 'EDGE-03', action: 'skip', when: c => c.shadowRoots === 0 && c.frames === 0, reason: 'DOM inspection recorded no shadow roots or frames' },
			{ moduleId: 'EDGE-09', action: 'not-supported', when: c => !c.cdpAvailable, reason: 'no CDP session could be attached to the shared page' },
		],
	});
	assert.ok(!plan.willExecute.includes('EDGE-03'), 'EDGE-03 skipped');
	assert.equal(plan.conditionals.length, 1);
	assert.equal(plan.conditionals[0].action, 'skip');
	const excluded = plan.excluded.find(e => e.moduleId === 'EDGE-03');
	assert.ok(excluded.conditional, 'conditional exclusion recorded');
	assert.ok(plan.willExecute.includes('EDGE-09'), 'CDP available → network runs');
});

test('EDGE-PLAN-009 waves: concurrent passive wave + serial page-changing modules', () => {
	const plan = planEdgeExecution({ isEnabled: ALL_ON });
	// Wave 1 is serial: EDGE-01 (browser connection) is not safe-parallel and
	// everything depends on it.
	const wave1 = plan.waves[0];
	assert.equal(wave1.mode, 'serial');
	assert.deepEqual(wave1.moduleIds, ['EDGE-01']);
	// The passive modules run together in one concurrent wave.
	const wave2 = plan.waves[1];
	assert.equal(wave2.mode, 'concurrent');
	for (const id of wave2.moduleIds) {
		const r = EDGE_MODULE_ROWS.find(m => m.id === id);
		assert.equal(r.safeParallel, true, `${id} in the concurrent wave`);
		assert.equal(r.pageChanging, false, `${id} not page-changing`);
	}
	// Every later wave is either a concurrent wave of safe-parallel passive
	// modules or a serial wave with exactly one module.
	for (const w of plan.waves.slice(2)) {
		if (w.mode === 'concurrent') {
			for (const id of w.moduleIds) {
				const r = EDGE_MODULE_ROWS.find(m => m.id === id);
				assert.equal(r.safeParallel, true, `${id} in a concurrent wave`);
				assert.equal(r.pageChanging, false, `${id} not page-changing`);
			}
		} else {
			assert.equal(w.mode, 'serial');
			assert.equal(w.moduleIds.length, 1, 'serial waves carry one module at a time');
		}
	}
	// EDGE-11 is in the final serial wave
	const lastWave = plan.waves[plan.waves.length - 1];
	assert.deepEqual(lastWave.moduleIds, ['EDGE-11']);
});

test('EDGE-PLAN-010 empty selection produces an honest empty plan', () => {
	const plan = planEdgeExecution({ selected: [], isEnabled: ALL_ON });
	assert.deepEqual(plan.willExecute, []);
	assert.deepEqual(plan.waves, []);
	assert.deepEqual(plan.additionallyExecuting, []);
	assert.equal(plan.excluded.length, 11);
});

test('EDGE-PLAN-011 unknown module id in selection throws', () => {
	assert.throws(() => planEdgeExecution({ selected: ['EDGE-42'], isEnabled: ALL_ON }), /unknown module id 'EDGE-42'/);
});
