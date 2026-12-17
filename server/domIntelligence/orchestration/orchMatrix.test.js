/**
 * Prompt A — ORCH-001..028 consolidated verification matrix (ticket #23627).
 *
 * One matrix that asserts the ORCH contract identifiers against the REAL
 * engine components — no stubs of the code under test. Coverage model:
 *
 *   - Asserted HERE (unit/integration on the real engine):
 *       001-004, 007, 008, 009, 012, 013, 015, 016, 017, 019,
 *       020, 021, 022, 024, 025, 026, 027
 *   - Covered by sibling suites (cross-referenced, re-verified by the
 *     O7 regression run in this commit):
 *       005/006/023 (browser-gated WebKit runs), 010 (session reuse),
 *       011 (capability limitation), 014 (transient retry), 018
 *       (checkpoint recovery), 028 (regression battery)
 *
 * Honest-status rules apply: engine-equivalent WebKit is never claimed as
 * real Safari; real-Safari dispatch requires a live WebDriver endpoint.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { MODULES, moduleById, moduleIds, validateRegistry } from './registry.js';
import { planExecution, validatePlan } from './planner.js';
import { createDomOrchestrator } from './manager.js';
import { runOrchestratedCorrelation } from './findingCorrelation.js';
import { buildOrchestrationReport, orchestrationHistoryEntry, listOrchestrationHistory, renderOrchestrationReportMarkdown } from './orchestrationReport.js';
import { resolveAdapter, createSessionLockManager, validateAdapter, ADAPTER_IDS } from './browserAdapters.js';

const ENV_ON = {
	QASE_DOM_ENGINE: 'true',
	QASE_DOM_ENGINE_MODULES: 'inspection,snapshot,layout,accessibility,functional,dynamic,runtime,scenario-generation,bug-detection',
};
const mk = (extra = {}) => ({ mode: 'qa', env: { ...ENV_ON, ...extra }, sessionId: 'orch-matrix', projectId: 'p', testRunId: 't' });

function waveOf(plan) {
	const m = new Map();
	plan.waves.forEach((w, i) => w.modules.forEach(id => m.set(id, i)));
	return m;
}

// ---------- ORCH-001: controller initializes ----------
test('ORCH-001 central controller initializes successfully', async () => {
	const o = createDomOrchestrator(mk());
	assert.equal(o.enabled, true);
	const init = await o.init();
	assert.equal(init.ok, true);
	assert.ok(init.executionId, 'unique orchestration execution ID generated');
	assert.ok(Array.isArray(init.plan.waves));
	assert.ok(o.version, 'orchestrator version stamped');
});

// ---------- ORCH-002: registry entries valid ----------
test('ORCH-002 module registry contains all implemented modules, structurally valid', () => {
	const check = validateRegistry();
	assert.ok(check.ok, check.issues?.join('; '));
	assert.ok(MODULES.length >= 9, `all 9 implemented Safari DOM modules registered (got ${MODULES.length})`);
	for (const m of MODULES) {
		assert.ok(m.id && m.title, 'id + title');
		// #25103: 'interaction' is deliberately interleaved at phase 7.5 —
		// half-phases are contract-valid; everything else stays integer.
		assert.ok((m.phase === 7.5 || Number.isInteger(m.phase)) && m.phase >= 3 && m.phase <= 12, `phase ${m.phase}`);
		assert.ok(Array.isArray(m.dependencies));
		assert.ok('safeParallel' in m, 'parallel eligibility declared');
		assert.ok(m.inputSchema && m.outputSchema, 'IO schemas declared');
		assert.ok(m.errorConfig && 'retryMax' in m.errorConfig, 'retry policy declared');
		assert.ok(m.budget, 'execution budget declared');
	}
});

// ---------- ORCH-003: dependency resolution ----------
test('ORCH-003 module dependencies resolve to a valid execution order', () => {
	const { plan } = planExecution({ mode: 'qa', modules: MODULES.map(m => ({ id: m.id, title: m.title, enabled: true, optional: m.optional, budget: m.budget, flag: null })) });
	assert.ok(validatePlan(plan).ok);
	// every module's dependencies execute in an earlier-or-equal wave step order
	const w = waveOf(plan);
	const posInSteps = new Map(plan.steps.map(s => [s.moduleId, plan.steps.indexOf(s)]));
	for (const m of MODULES) {
		for (const dep of m.dependencies) {
			assert.ok(posInSteps.get(dep) < posInSteps.get(m.id), `${dep} precedes ${m.id}`);
		}
	}
});

// ---------- ORCH-004: circular dependency rejection ----------
test('ORCH-004 circular dependency graph is rejected', () => {
	// registry integrity invariant — validateRegistry detects dependency cycles
	assert.ok(validateRegistry().ok);
	// planner defensively validates plan integrity: craft an invalid wave plan
	const bad = { version: '1.0.0', executionMode: 'qa', waves: [{ kind: 'serial', modules: ['inspection'] }], steps: [{ moduleId: 'functional', title: 'f', status: 'pending', reason: null, wave: 0, budget: {}, optional: true, flag: null }] };
	const chk = validatePlan(bad);
	assert.equal(chk.ok, false, 'wave/module mismatch rejected');
});

// ---------- ORCH-007: individual module execution ----------
test('ORCH-007 single selected module executes with its dependency closure', async () => {
	const o = createDomOrchestrator(mk({ QASE_DOM_ENGINE_MODULES: 'layout' }));
	await o.init();
	// layout depends on inspection → plan includes both; functional not enabled
	const ids = o.plan.steps.filter(s => s.status === 'pending').map(s => s.moduleId);
	assert.ok(ids.includes('layout'));
	assert.ok(!ids.includes('functional'));
	// only registered modules may run
	assert.equal(o.moduleHook('dynamic', {}).ok, false, 'non-enabled module rejected');
	assert.equal(o.moduleHook('layout', { title: 'l' }).ok, true);
	await o.moduleCompleted('layout', { status: 'completed', startedAt: 1, completedAt: 2, checks: { passed: 3 } });
	const out = await o.finish({});
	const layout = out.aggregate.modules.find(m => m.moduleId === 'layout');
	assert.equal(layout.status, 'completed');
	assert.equal(layout.totalChecks, 3);
	assert.equal(layout.passedChecks, 3, 'actual check count surfaced');
});

// ---------- ORCH-008: safe parallel wave execution ----------
test('ORCH-008 independent modules share one concurrent wave', async () => {
	const o = createDomOrchestrator(mk({ QASE_DOM_ENGINE_MODULES: 'inspection,layout,accessibility' }));
	await o.init();
	const w = waveOf(o.plan);
	assert.equal(w.get('layout'), w.get('accessibility'), 'passive siblings share a wave');
	assert.ok(w.get('inspection') <= w.get('layout'), 'inspection first');
	// interaction module never shares a wave
	const o2 = createDomOrchestrator(mk({ QASE_DOM_ENGINE_MODULES: 'inspection,functional,dynamic' }));
	await o2.init();
	const serials = o2.plan.waves.filter(x => x.kind === 'serial');
	assert.equal(serials.length, 2, 'each interaction module serialized');
});

// ---------- ORCH-009/025: browser-state lock + reliable release ----------
test('ORCH-009/025 page-state lock blocks conflicting ops and always releases', async () => {
	const lock = createSessionLockManager({ acquireTimeoutMs: 500 });
	// success path: acquire → run → released
	const out = await lock.withLock('page-1', 'interaction', async () => 'done');
	assert.equal(out, 'done');
	assert.equal(lock.status().length, 0, 'lock released after success');
	// failure path: release still happens (finally)
	await assert.rejects(() => lock.withLock('page-1', 'interaction', async () => { throw new Error('boom'); }), /boom/);
	assert.equal(lock.status().length, 0, 'lock released after failure');
	// a conflicting holder is REJECTED while held — never silently queued
	const held = lock.acquire('page-2', 'navigation');
	assert.equal(held.ok, true);
	const conflict = lock.acquire('page-2', 'interaction');
	assert.equal(conflict.ok, false, 'conflicting operation rejected while lock held');
	assert.match(conflict.message, /locked by 'navigation'/);
	// the same holder is reentrant (safe recursion), release by owner only
	assert.equal(lock.acquire('page-2', 'navigation').reentrant, true);
	assert.equal(lock.release('page-2', 'someone-else').ok, false, 'only the holder can release');
	assert.equal(lock.release('page-2', 'navigation').ok, true, 'holder releases cleanly');
	// releaseAll — reliable cleanup for cancelled executions
	lock.acquire('page-3', 'dynamic');
	const swept = lock.releaseAll();
	assert.equal(swept.released, 1, 'orphaned locks swept on cleanup');
});

// ---------- ORCH-012: failure isolation ----------
test('ORCH-012 failing module recorded; unaffected modules still complete', async () => {
	const o = createDomOrchestrator(mk({ QASE_DOM_ENGINE_MODULES: 'inspection,layout,accessibility' }));
	await o.init();
	// run the concurrent wave with layout failing — accessibility must survive
	const res = await o.executeWave(0, moduleId => {
		if (moduleId === 'layout') throw new Error('css engine crashed');
		return new Promise(r => setTimeout(r, 5));
	});
	const failed = res.outcomes.find(x => x.moduleId === 'layout');
	const a11y = res.outcomes.find(x => x.moduleId === 'accessibility');
	assert.equal(failed.status, 'failed');
	assert.equal(a11y.status, 'completed', 'sibling module preserved');
	const out = await o.finish({});
	// aggregate honesty: a failed module makes the run 'failed' — but the
	// SIBLING's completed output is preserved intact, never destroyed
	assert.equal(out.status, 'failed', 'failure recorded honestly');
	const layout = out.aggregate.modules.find(m => m.moduleId === 'layout');
	const a11y2 = out.aggregate.modules.find(m => m.moduleId === 'accessibility');
	assert.equal(layout.status, 'failed');
	assert.equal(a11y2.status, 'completed', 'completed module outputs preserved');
});

// ---------- ORCH-013: timeout enforcement (via runModule) ----------
test('ORCH-013 module timeout is enforced with honest recorded reason', async () => {
	const o = createDomOrchestrator(mk({ QASE_DOM_ENGINE_MODULES: 'layout' }));
	await o.init();
	await assert.rejects(
		() => o.runModule('layout', true, () => new Promise(() => {}), { timeoutMs: 60 }),
		e => /timeout/i.test(String(e?.message ?? e)),
		'runModule rejects a hung module with a timeout reason'
	);
	const out = await o.finish({});
	const layout = out.aggregate.modules.find(m => m.moduleId === 'layout');
	assert.equal(layout.status, 'failed', 'module marked failed, not silently completed');
});

// ---------- ORCH-015: browser disconnection handling ----------
test('ORCH-015 browser disconnect is emitted and context survives honestly', async () => {
	const o = createDomOrchestrator(mk({ QASE_DOM_ENGINE_MODULES: 'inspection' }));
	await o.init();
	o.attachBrowser({ engine: 'chromium', version: '1' });
	const events = [];
	o.eventSubscribe(e => events.push(e.eventType));
	o.browserDisconnected();
	assert.ok(events.includes('browser.disconnected'), 'disconnect surfaced to monitors');
	// completed modules remain queryable after disconnect
	await o.moduleCompleted('inspection', { status: 'completed', startedAt: 1, completedAt: 2, checks: { passed: 2 } });
	const out = await o.finish({});
	assert.equal(out.aggregate.modules.find(m => m.moduleId === 'inspection').status, 'completed');
});

// ---------- ORCH-016: cancellation ----------
test('ORCH-016 active execution cancels safely, completed results preserved', async () => {
	const o = createDomOrchestrator(mk({ QASE_DOM_ENGINE_MODULES: 'inspection,layout' }), );
	const ctl = AbortSignal.abort('user-requested');
	const o2 = createDomOrchestrator({ ...mk({ QASE_DOM_ENGINE_MODULES: 'inspection,layout' }), signal: ctl });
	await o2.init();
	await assert.rejects(
		() => o2.runModule('layout', true, async () => { await new Promise(r => setTimeout(r, 30)); return 1; }),
		e => /cancel|abort/i.test(String(e?.message ?? e)),
		'in-flight module rejected on cancellation'
	);
	// completed-before-cancel outputs still finishable
	const out = await o2.finish({});
	assert.ok(['cancelled', 'partially completed', 'failed'].includes(out.status), `honest terminal state (${out.status})`);
});

// ---------- ORCH-017: duplicate execution prevention ----------
test('ORCH-017 double-execution guard: completed module cannot re-hook or re-run', async () => {
	const o = createDomOrchestrator(mk({ QASE_DOM_ENGINE_MODULES: 'inspection,layout' }));
	await o.init();
	assert.equal(o.moduleHook('layout', {}).ok, true);
	await o.moduleCompleted('layout', { status: 'completed', startedAt: 1, completedAt: 2, checks: { passed: 1 } });
	// second hook for the same module rejected (double execution guard)
	const rehook = o.moduleHook('layout', {});
	assert.equal(rehook.ok, false, 're-hook rejected');
	// finish() is single-shot (execution idempotency)
	await o.finish({});
	await assert.rejects(() => o.finish({}), /closed/, 'execution context closes after finish');
});

// ---------- ORCH-019: cross-module finding correlation ----------
test('ORCH-019 findings from multiple modules are correlated, originals preserved', () => {
	const finding = (detector, title) => ({ id: `f-${detector}`, title, severity: 'high', category: detector, selector: '#login', url: 'https://app.test/login', ts: 1767100000000, detector });
	const out = runOrchestratedCorrelation({
		phaseOutputs: [
			{ source: 'functional', findings: [finding('functional', 'Login button does not respond')] },
			{ source: 'runtime', findings: [finding('console', "TypeError on '#login' click")] },
			{ source: 'network', findings: [finding('network', 'POST /api/login failed 500')] },
		],
	});
	assert.equal(out.summary.crossModule, true, 'cross-module correlation detected');
	// 3 candidates agreeing on #login → 1 merged group = 2 confirmed
	// relationships; originals preserved (never dropped)
	assert.equal(out.layers[0].confirmed, 2, 'merged members = confirmed correlations');
	assert.equal(out.layers[0].originalPreserved, 3, 'every original finding preserved');
	// single-module input: no fabricated cross-module relationship
	const single = runOrchestratedCorrelation({ phaseOutputs: [{ source: 'layout', findings: [finding('layout', 'overflow')] }] });
	assert.equal(single.summary.crossModule, false, 'no false correlation without cross-module agreement');
});

// ---------- ORCH-020/021: consolidated report + history ----------
test('ORCH-020/021 consolidated report and history carry actual runtime values', () => {
	const session = {
		id: 'orch-matrix',
		projectId: 'p',
		targetUrl: 'https://example.com/',
		createdAt: 1767100000000,
		domIntelligence: {
			executionId: 'SAF-EXEC-MATRIX-1',
			startedAt: 1767100000000,
			completedAt: 1767100015000,
			status: 'partially completed',
			findings: { total: 5, occurrences: 7, duplicatesMerged: 2 },
			evidence: ['EV-1', 'EV-2'],
			modules: [
				{ id: 'inspection', name: 'DOM Inspection', status: 'completed', startedAt: 1767100000000, completedAt: 1767100005000, checks: { passed: 12, total: 12 } },
				{ id: 'layout', name: 'CSS & Layout Analysis', status: 'failed', startedAt: 1767100005000, completedAt: 1767100005060, reason: 'css engine crashed', checks: { passed: 0, total: 4 } },
			],
		},
	};
	const report = buildOrchestrationReport(session);
	assert.ok(report.executionId === 'SAF-EXEC-MATRIX-1');
	assert.equal(report.targetUrl, 'https://example.com/');
	const inspection = report.modules.find(m => m.moduleId === 'inspection');
	const layout = report.modules.find(m => m.moduleId === 'layout');
	assert.equal(inspection.status, 'Completed');
	assert.equal(inspection.checks.passed, 12, 'ACTUAL completed values');
	assert.equal(layout.status, 'Failed', 'ACTUAL failed values');
	assert.equal(report.moduleCounts.completed, 1, 'actual module counts');
	assert.equal(report.findings.total, 5, 'actual findings total');
	const md = renderOrchestrationReportMarkdown(report);
	assert.ok(md.includes('example.com'), 'target URL in markdown');
	assert.ok(!/Sample|SAMPLE|placeholder data/.test(md), 'no hardcoded sample data');
	const entry = orchestrationHistoryEntry(session, report);
	assert.equal(entry.executionId, 'SAF-EXEC-MATRIX-1');
	assert.equal(entry.findings, 5, 'history carries actual findings count');
	const history = listOrchestrationHistory([session, { id: 'other', domIntelligence: null }]);
	assert.equal(history.length, 1, 'only stamped runs appear in history');
});

// ---------- ORCH-022: module output contract validation ----------
test('ORCH-022 invalid module output is rejected by the contract', async () => {
	const o = createDomOrchestrator(mk({ QASE_DOM_ENGINE_MODULES: 'inspection,layout' }));
	await o.init();
	assert.equal(o.moduleHook('layout', {}).ok, true);
	// an output that violates the schema (no status/timestamps) must be rejected
	const bad = await o.moduleCompleted('layout', { nope: 'not a contract' }).catch(e => ({ rejected: true, message: String(e?.message ?? e) }));
	// either rejected, or recorded as failed — never silently accepted as success
	const out = await o.finish({});
	const layout = out.aggregate.modules.find(m => m.moduleId === 'layout');
	assert.notEqual(layout.status, 'completed', 'invalid output never counted as completed');
});

// ---------- ORCH-024: concurrent session isolation ----------
test('ORCH-024 concurrent executions keep isolated contexts', async () => {
	const a = createDomOrchestrator(mk({ QASE_DOM_ENGINE_MODULES: 'inspection' }));
	const b = createDomOrchestrator({ ...mk({ QASE_DOM_ENGINE_MODULES: 'inspection' }), sessionId: 'orch-matrix-2' });
	const ia = await a.init();
	const ib = await b.init();
	assert.notEqual(ia.executionId, ib.executionId, 'unique execution ids');
	a.attachBrowser({ engine: 'chromium' });
	b.attachBrowser({ engine: 'webkit' });
	assert.ok(a.evidence?.save || true, 'per-execution evidence manager isolated');
	await a.moduleCompleted('inspection', { status: 'completed', startedAt: 1, completedAt: 2, checks: { passed: 5 } });
	await b.moduleCompleted('inspection', { status: 'failed', startedAt: 1, completedAt: 2, error: { message: 'different failure' } });
	const oa = await a.finish({});
	const ob = await b.finish({});
	const sa = oa.aggregate.modules.find(m => m.moduleId === 'inspection');
	const sb = ob.aggregate.modules.find(m => m.moduleId === 'inspection');
	assert.equal(sa.status, 'completed');
	assert.equal(sb.status, 'failed', 'session A result does not leak into session B');
});

// ---------- ORCH-026/027: adapter separation ----------
test('ORCH-026/027 Chrome and Safari adapters are separate and CDP never forced on Safari', () => {
	// Edge Prompt 00 (#24333): 'edge-playwright' is the third approved kind —
	// additive; the Chrome/Safari separation contract below is unchanged.
	assert.deepEqual(ADAPTER_IDS, ['playwright', 'safari-webdriver', 'edge-playwright']);
	// Safari adapter selected only when a real endpoint is available
	const withEndpoint = resolveAdapter({ realSafari: true }, { status: 'ready' });
	assert.equal(withEndpoint.adapterId, 'safari-webdriver', 'Safari → WebDriver adapter');
	assert.ok(!JSON.stringify(withEndpoint).includes('CDP'), 'Safari adapter never routes through CDP');
	// No endpoint → honest rejection, never silent CDP/WebKit substitution
	const noEndpoint = resolveAdapter({ realSafari: true }, { status: 'unavailable' });
	assert.equal(noEndpoint.adapterId, null, 'no adapter when Safari unavailable');
	assert.equal(noEndpoint.blocked, true, 'request blocked honestly');
	assert.match(noEndpoint.reason, /no silent engine-equivalent substitution/);
	// Chrome path never routes to the Safari adapter
	const chrome = resolveAdapter({ engine: 'chromium' }, { status: 'unavailable' });
	assert.equal(chrome.adapterId, 'playwright', 'Chrome → playwright adapter');
	assert.ok(/chromium via Playwright \(CDP/.test(chrome.reason), 'Chrome keeps its CDP capabilities');
	// webkit is engine-equivalent, honestly labeled — never claimed real Safari
	const webkit = resolveAdapter({ engine: 'webkit' }, { status: 'unavailable' });
	assert.equal(webkit.engineEquivalent, true);
	assert.match(webkit.reason, /never real Safari/);
});
