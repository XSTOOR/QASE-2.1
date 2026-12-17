'use strict';
/**
 * PROMPT C · C4 (#25049) — F-01 regression tests.
 *
 * F-01 (C1 failure inventory, orchestration-contract-probe):
 * edgeOrchestrationService.drive() line 146 passes `modules` while
 * edgeExecutionController.create() destructured only `moduleIds` — the
 * silent field-name mismatch made user module selection fall back to
 * "plan ALL enabled modules". These tests pin the fixed contract:
 *   1. `modules` alone selects the requested subset (the F-01 path);
 *   2. `moduleIds` keeps working (backward compat);
 *   3. both equal → that selection;
 *   4. conflicting values → hard error (never a silent guess);
 *   5. invalid shapes → hard error;
 *   6. the planned execution honors the selection (plan.willExecute ⊆
 *      requested), proven through the REAL planner + registry.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createEdgeExecutionController, normalizeModuleSelection } from './edgeExecutionController.js';
import { buildEdgeModuleRegistry } from './edgeModuleRegistry.js';

const GATES_ON = {
	QASE_EDGE_ENABLED: 'true',
	QASE_EDGE_INTERACTION_ENABLED: 'true',
	QASE_NETWORK_RUNTIME_VALIDATION: 'true',
	QASE_BUG_DETECTION: 'true',
};

test('normalizeModuleSelection: both names accepted, conflicts rejected', () => {
	assert.deepEqual(normalizeModuleSelection(['EDGE-01'], ['EDGE-01']), ['EDGE-01']);
	assert.deepEqual(normalizeModuleSelection(['EDGE-02'], null), ['EDGE-02']);
	assert.deepEqual(normalizeModuleSelection(null, ['EDGE-03']), ['EDGE-03']);
	assert.equal(normalizeModuleSelection(null, null), null);
	assert.throws(() => { throw normalizeModuleSelection(['EDGE-01'], ['EDGE-02']); }, /conflicting module selections/);
	assert.throws(() => { throw normalizeModuleSelection('EDGE-01', null); }, /array of module ids/);
	assert.throws(() => { throw normalizeModuleSelection(null, ['']); }, /array of module ids/);
});

function stubSessionManager() {
	return {
		async acquire() { return { browser: { close: async () => {} }, facts: { version: 'test' } }; },
		async release() { return true; },
		activeExecutionFor() { return null; },
	};
}

test('F-01 regression: create({ modules }) now honors the selection in the plan', async () => {
	const controller = createEdgeExecutionController({
		sessionManager: stubSessionManager(),
		registryEnv: GATES_ON,
		moduleServices: {},
	});
	// The EXACT shape edgeOrchestrationService.drive() passes (line 146):
	const id = await controller.create({
		runId: 'run-f01-fix', targetUrl: 'http://127.0.0.1:9/f01',
		modules: ['EDGE-01'],
		mode: 'sequential',
	});
	const st = controller.getState(id);
	assert.ok(st.plan, 'plan exists');
	// The previously-broken behavior: all enabled modules got planned. The
	// fix: the plan is constrained to the requested subset (plus only the
	// dependencies the planner legitimately adds).
	const registry = buildEdgeModuleRegistry(GATES_ON);
	const allEnabled = registry.modules.filter(m => m.enabled !== false).map(m => m.id);
	assert.notDeepEqual([...st.plan.willExecute].sort(), [...allEnabled].sort(), 'must not silently plan ALL enabled modules');
	for (const planned of st.plan.willExecute) {
		assert.ok(['EDGE-01'].includes(planned) || st.plan.blocked.some(b => b.moduleId === planned), `planned module ${planned} must be requested or a legitimate dependency`);
	}
	assert.equal(st.state, 'Planning Execution', 'create() completes after planning; the browser run has not started');
});

test('F-01 regression: create({ moduleIds }) still works (backward compat)', async () => {
	const controller = createEdgeExecutionController({
		sessionManager: stubSessionManager(),
		registryEnv: GATES_ON,
		moduleServices: {},
	});
	const id = await controller.create({
		runId: 'run-f01-legacy', targetUrl: 'http://127.0.0.1:9/f01b',
		moduleIds: ['EDGE-01'],
	});
	const st = controller.getState(id);
	assert.ok(st.plan.willExecute.includes('EDGE-01'));
});

test('F-01 regression: conflicting moduleIds/modules is a loud failure, not a silent fallback', async () => {
	const controller = createEdgeExecutionController({
		sessionManager: stubSessionManager(),
		registryEnv: GATES_ON,
		moduleServices: {},
	});
	await assert.rejects(() => controller.create({
		runId: 'run-f01-conflict', targetUrl: 'http://127.0.0.1:9/f01c',
		moduleIds: ['EDGE-01'], modules: ['EDGE-02'],
	}), /conflicting module selections/);
});

test('F-01 regression: no selection → full plan (unchanged behavior for the default path)', async () => {
	const controller = createEdgeExecutionController({
		sessionManager: stubSessionManager(),
		registryEnv: GATES_ON,
		moduleServices: {},
	});
	const id = await controller.create({
		runId: 'run-f01-default', targetUrl: 'http://127.0.0.1:9/f01d',
	});
	const st = controller.getState(id);
	const registry = buildEdgeModuleRegistry(GATES_ON);
	const allEnabled = registry.modules.filter(m => m.enabled !== false).map(m => m.id);
	assert.deepEqual([...st.plan.willExecute].sort(), [...allEnabled].sort());
});
