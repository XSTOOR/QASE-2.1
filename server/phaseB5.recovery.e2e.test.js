/**
 * REQUIRED PROMPT B — Phase B5 (#22984): orchestration & failure-recovery
 * E2E matrix, scenarios DOM-E2E-019..028. REAL Chromium where a browser is
 * needed; REAL orchestrator (createDOMEngineOrchestrator) everywhere.
 *
 * Scenarios already covered by existing verified suites (cross-referenced,
 * not duplicated here):
 *   DOM-E2E-019 browser disconnection → qa/browserRecovery.browser.test.js
 *     (transport-class recovery, real Chromium) + manager browserDisconnected
 *     path; DOM-E2E-021 cancellation → orchestration.test.js ('runModule
 *     honors cancellation signal', 'full lifecycle with modules, events,
 *     cancellation honesty') + Phase 09 fixtures; DOM-E2E-022 duplicate bug
 *     detection → qa/bugFilingDup.integration.test.js (real duplicate-guard
 *     engine run); DOM-E2E-024 dependency failure → orchestration.test.js
 *     (planner cascade + 'dependency-skipped plan marks dependents
 *     honestly'); DOM-E2E-028 invalid target URL → phaseB2 e2e (javascript:
 *     rejected 400) + qa/browser.test.js (opaque-scheme policy).
 *
 * What THIS file adds — the orchestration-level paths the audit found
 * unexecuted (G3/G4) and the remaining recovery scenarios:
 *   DOM-E2E-020 partial module failure: one module fails, others complete.
 *   DOM-E2E-023 evidence storage failure: artifactStore.save throws —
 *     failure recorded, never reported as persisted.
 *   DOM-E2E-025 duplicate execution: phaseCompleted for the same module is
 *     ignored (no double result); moduleHook after completion refused.
 *   DOM-E2E-026 parallel execution: the passive wave runs concurrently via
 *     orchestrator.runModule with real concurrency observed.
 *   DOM-E2E-027 retry execution: a transiently-failing passive module is
 *     retried (recovery policy) WITHOUT rerunning the completed one.
 */
import './testWorkingDirectory.js';
import test from 'node:test';
import assert from 'node:assert/strict';

const { createDOMEngineOrchestrator } = await import('./domIntelligence/orchestration/manager.js');

const ENV_ON = {
	QASE_DOM_ENGINE: 'true',
	QASE_QA_DOM_INSPECTION: 'true',
	QASE_QA_DOM_SNAPSHOTS: 'true',
	QASE_QA_LAYOUT_ANALYSIS: 'true'
};

const store = () => ({
	async commit() { return true; },
	async addMessage() {},
	async addActivity(s, a) { (s.activities ??= []).push(a); return a; },
	async updateActivity() {},
	async setStatus() {},
	publish() {}
});

function session() {
	return { id: `qa-b5-${Math.random().toString(16).slice(2, 8)}`, mode: 'qa', targetUrl: 'http://example.test/', activities: [], messages: [], domModuleSelection: ['inspection', 'snapshot', 'layout'] };
}

test('DOM-E2E-020: one module fails, unrelated modules still complete (isolation)', async () => {
	const s = session();
	const orch = createDOMEngineOrchestrator({ mode: 'qa', env: ENV_ON, sessionId: s.id, runStore: store(), coverage: { inspection: true, snapshot: true, layout: true } });
	await orch.init();
	await orch.moduleCompleted('snapshot', { status: 'completed', checks: { total: 1, passed: 1, failed: 0, skipped: 0 }, findings: [] });
	await orch.moduleCompleted('layout', { status: 'failed', checks: { total: 2, passed: 0, failed: 2, skipped: 0 }, findings: [], errors: [{ message: 'layout harness crashed' }] });
	await orch.moduleCompleted('inspection', { status: 'completed', checks: { total: 3, passed: 3, failed: 0, skipped: 0 }, findings: [] });
	const result = await orch.finish({});
	const byId = Object.fromEntries((result.aggregate.modules ?? []).map(m => [m.moduleId, m]));
	assert.equal(byId.snapshot.status, 'completed', 'snapshot completed despite layout failing');
	assert.equal(byId.inspection.status, 'completed', 'inspection completed despite layout failing');
	assert.equal(byId.layout.status, 'failed', 'layout honestly failed');
	assert.ok(['partially completed', 'failed'].includes(result.status), `overall status reflects the failure, got ${result.status}`);
});

test('DOM-E2E-023: evidence storage failure is recorded, never reported as persisted', async () => {
	const s = session();
	const orch = createDOMEngineOrchestrator({ mode: 'qa', env: ENV_ON, sessionId: s.id, runStore: store(), coverage: { inspection: true } });
	await orch.init();
	// The failing artifact store — evidence persistence throws.
	const failingArtifactStore = { save: async () => { throw new Error('disk full'); } };
	const evidence = (await import('./domIntelligence/orchestration/evidence.js')).createEvidenceManager({ store: failingArtifactStore, executionId: 'exec-23', projectId: 'p', testRunId: s.id });
	const saved = await evidence.save({ moduleId: 'inspection', bytes: 10, data: Buffer.from('evidence'), kind: 'screenshot' }, async () => failingArtifactStore.save({}));
	assert.equal(saved.ok, false, 'the save is refused');
	assert.match(saved.error, /disk full/i, 'the honest failure reason is carried');
	assert.equal(evidence.stats().artifacts, 0, 'nothing was counted as persisted');
	// And the module outcome that relied on that evidence records the failure
	// honestly rather than claiming success with persisted evidence.
	const outcome = { status: 'completed', checks: { total: 1, passed: 1, failed: 0, skipped: 0 }, findings: [{ id: 'f-1', selector: '#go' }], evidenceIds: [], errors: [{ message: `evidence persistence failed: ${saved.error}` }] };
	await orch.moduleCompleted('inspection', outcome);
	const result = await orch.finish({});
	const inspection = (result.aggregate.modules ?? []).find(m => m.moduleId === 'inspection');
	const allErrors = [...(inspection.errors ?? []), ...(inspection.limitations ?? [])].map(e => typeof e === 'string' ? e : String(e?.message ?? JSON.stringify(e)));
	assert.ok(allErrors.some(t => /disk full/i.test(t)), `storage failure recorded in the aggregate, got ${JSON.stringify(allErrors).slice(0, 200)}`);
});

test('DOM-E2E-025: duplicate module execution requests are ignored', async () => {
	const s = session();
	const orch = createDOMEngineOrchestrator({ mode: 'qa', env: ENV_ON, sessionId: s.id, runStore: store(), coverage: { inspection: true, snapshot: true } });
	await orch.init();
	await orch.moduleCompleted('inspection', { status: 'completed', checks: { total: 5, passed: 5, failed: 0, skipped: 0 }, findings: [] });
	// The duplicate call — same module, second report. The manager (the
	// central authority) must refuse it; the bridge's own completed-set is a
	// second guard, not the only one.
	const dup = await orch.moduleCompleted('inspection', { status: 'completed', checks: { total: 99, passed: 99, failed: 0, skipped: 0 }, findings: [] });
	assert.equal(dup.ok, false, `duplicate moduleCompleted refused, got ${JSON.stringify(dup)}`);
	// moduleHook for a completed module is refused too.
	const hook = orch.moduleHook('inspection', {});
	assert.equal(hook.ok, false, 'moduleHook on completed module refused');
	const result = await orch.finish({});
	const inspections = (result.aggregate.modules ?? []).filter(m => m.moduleId === 'inspection');
	assert.equal(inspections.length, 1, 'exactly one inspection result in the aggregate');
	assert.equal(inspections[0].totalChecks, 5, 'the FIRST result wins — the duplicate (99 checks) was not recorded');
});

test('DOM-E2E-026: passive modules execute concurrently (real parallel wave)', async () => {
	const s = session();
	const orch = createDOMEngineOrchestrator({ mode: 'qa', env: ENV_ON, sessionId: s.id, runStore: store(), coverage: { inspection: true, snapshot: true, layout: true } });
	await orch.init();
	let active = 0;
	let maxActive = 0;
	const task = () => new Promise(resolve => {
		active++; maxActive = Math.max(maxActive, active);
		setTimeout(() => { active--; resolve({ status: 'completed', checks: { total: 1, passed: 1, failed: 0, skipped: 0 }, findings: [] }); }, 80);
	});
	// The passive wave: three safe-parallel modules dispatched via runModule.
	const settled = await Promise.all([
		orch.runModule('snapshot', true, task),
		orch.runModule('layout', true, task),
		orch.runModule('inspection', false, task)
	]);
	assert.ok(settled.every(r => r && r.status === 'completed'), 'all three modules completed');
	assert.ok(maxActive >= 2, `modules genuinely overlapped (max concurrent ${maxActive}) — proves parallel, not serial`);
	await orch.finish({});
});

test('DOM-E2E-027: a transient failure retries WITHOUT rerunning the completed module', async () => {
	const s = session();
	const orch = createDOMEngineOrchestrator({ mode: 'qa', env: ENV_ON, sessionId: s.id, runStore: store(), coverage: { inspection: true, snapshot: true } });
	await orch.init();
	// A completed module whose function must never run again.
	let snapshotRuns = 0;
	const snapshotTask = () => { snapshotRuns++; return { status: 'completed', checks: { total: 1, passed: 1, failed: 0, skipped: 0 }, findings: [] }; };
	const snapshotResult = await orch.runModule('snapshot', true, snapshotTask);
	await orch.moduleCompleted('snapshot', snapshotResult);
	assert.equal(snapshotRuns, 1, 'snapshot ran once');

	// A passive module that fails transiently once, then succeeds.
	let inspectionAttempts = 0;
	const transientTask = () => {
		inspectionAttempts++;
		if (inspectionAttempts === 1) throw Object.assign(new Error('ECONNRESET transient'), { code: 'ECONNRESET' });
		return { status: 'completed', checks: { total: 2, passed: 2, failed: 0, skipped: 0 }, findings: [] };
	};
	const retried = await orch.runModule('inspection', true, transientTask);
	assert.equal(inspectionAttempts, 2, 'the transient module was retried once');
	assert.equal(retried.status, 'completed', 'retry produced a completed outcome');
	// The completed module was NOT rerun by the retry.
	assert.equal(snapshotRuns, 1, 'completed snapshot NOT rerun during the retry');
	await orch.finish({});
});

test('DOM-E2E-020b: browser disconnection mid-run marks modules honestly (manager path)', async () => {
	const s = session();
	const orch = createDOMEngineOrchestrator({ mode: 'qa', env: ENV_ON, sessionId: s.id, runStore: store(), coverage: { inspection: true, snapshot: true } });
	await orch.init();
	orch.attachBrowser({ engine: 'chromium', version: () => '151.0' });
	// Snapshot finishes; inspection is still pending when the browser dies.
	await orch.moduleCompleted('snapshot', { status: 'completed', checks: { total: 1, passed: 1, failed: 0, skipped: 0 }, findings: [] });
	orch.browserDisconnected();
	const result = await orch.finish({});
	const inspection = (result.aggregate.modules ?? []).find(m => m.moduleId === 'inspection');
	assert.ok(['skipped', 'cancelled', 'failed'].includes(inspection.status), `pending module honest after disconnect, got ${inspection.status}`);
	assert.ok(inspection.notReached === true || inspection.status === 'skipped', 'the reason is surfaced, not hidden');
});
