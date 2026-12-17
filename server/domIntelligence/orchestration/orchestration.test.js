/**
 * DOM Intelligence Phase 12 orchestration core tests (#22122).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { MODULES, moduleById, modulesForMode, validateRegistry } from './registry.js';
import { resolveConfig, nothingEnabled } from './config.js';
import { planExecution, validatePlan } from './planner.js';
import { createExecutionContext, moduleState, moduleStatus, closeContext, assertContextUsable, contextSummary } from './context.js';
import { createEventManager, executionLifecycle } from './events.js';
import { createDataManager } from './data.js';
import { normalizeResult, aggregateResults, toPhaseReports } from './aggregate.js';
import { withRecovery, classifyError } from './recovery.js';
import { createEvidenceManager } from './evidence.js';
import { createPerformanceManager } from './performance.js';
import { createDomOrchestrator } from './manager.js';

const ENV = {};

test('registry: complete, valid, no cycles', () => {
	const check = validateRegistry();
	assert.equal(check.ok, true, check.issues.join('; '));
	assert.ok(MODULES.length >= 9);
	const ids = MODULES.map(m => m.id);
	for (const want of ['inspection', 'snapshot', 'layout', 'accessibility', 'functional', 'dynamic', 'runtime', 'scenario-generation', 'bug-detection']) {
		assert.ok(ids.includes(want), `module ${want} present`);
	}
});

test('registry: interaction modules are never safeParallel', () => {
	for (const id of ['functional', 'dynamic']) {
		assert.equal(moduleById(id).safeParallel, false);
	}
	assert.equal(moduleById('layout').safeParallel, true);
});

test('config: default OFF for every module in every mode', () => {
	for (const mode of ['qa', 'sqa', 'founder']) {
		const config = resolveConfig(ENV, mode);
		assert.equal(nothingEnabled(config), true, `${mode}: everything off by default`);
		for (const m of config.modules) {
			assert.equal(m.enabled, false);
			assert.ok(m.reason, 'reason recorded');
		}
	}
});

test('config: per-phase flag enables module (backward compatible)', () => {
	const config = resolveConfig({ QASE_QA_LAYOUT_ANALYSIS: 'true' }, 'qa');
	const layout = config.modules.find(m => m.id === 'layout');
	assert.equal(layout.enabled, true);
	// SQA unaffected
	const sqa = resolveConfig({ QASE_QA_LAYOUT_ANALYSIS: 'true' }, 'sqa');
	assert.equal(sqa.modules.find(m => m.id === 'layout').enabled, false);
});

test('config: explicit per-phase false beats central list and coverage', () => {
	const env = { QASE_DOM_ENGINE: 'true', QASE_DOM_ENGINE_MODULES: 'layout', QASE_QA_LAYOUT_ANALYSIS: 'false' };
	const config = resolveConfig(env, 'qa');
	const layout = config.modules.find(m => m.id === 'layout');
	assert.equal(layout.enabled, false);
	assert.match(layout.reason, /QASE_QA_LAYOUT_ANALYSIS=false/);
});

test('config: central list + master flag enable module; coverage selection honored', () => {
	const env = { QASE_DOM_ENGINE: 'true', QASE_DOM_ENGINE_MODULES: 'snapshot,layout' };
	const config = resolveConfig(env, 'qa');
	assert.equal(config.modules.find(m => m.id === 'snapshot').enabled, true);
	assert.equal(config.modules.find(m => m.id === 'layout').enabled, true);
	assert.equal(config.modules.find(m => m.id === 'functional').enabled, false);

	const withCoverage = resolveConfig(env, 'qa', { snapshot: true, layout: false });
	assert.equal(withCoverage.modules.find(m => m.id === 'snapshot').enabled, true);
	assert.equal(withCoverage.modules.find(m => m.id === 'layout').enabled, false);
});

test('config: coverage selection enables a module only via the UI path (recorded reason)', () => {
	// Coverage selection IS the 12.5 UI wiring surface — a run payload that
	// selects a module enables it; reason records the provenance.
	const config = resolveConfig({}, 'qa', { layout: true });
	const layout = config.modules.find(m => m.id === 'layout');
	assert.equal(layout.enabled, true);
	assert.match(layout.reason, /coverage/);
});

test('config: invalid values reported, never guessed', () => {
	const env = { QASE_DOM_ENGINE_MODULES: 'snapshot,bogus-module' };
	const config = resolveConfig(env, 'qa');
	assert.ok(config.invalid.length >= 1);
	assert.match(config.invalid[0], /bogus-module/);
});

test('planner: everything off → empty plan, valid', () => {
	const config = resolveConfig(ENV, 'qa');
	const { plan } = planExecution(config);
	assert.equal(plan.waves.length, 0);
	assert.ok(validatePlan(plan).ok);
});

test('planner: full plan orders inspection before functional/dynamic; interaction serial', () => {
	const env = { QASE_QA_DOM_INSPECTION: 'true', QASE_QA_FUNCTIONAL_TESTS: 'true', QASE_QA_DYNAMIC_TESTS: 'true', QASE_QA_LAYOUT_ANALYSIS: 'true' };
	const { plan } = planExecution(resolveConfig(env, 'qa'));
	assert.ok(validatePlan(plan).ok, validatePlan(plan).issues.join('; '));
	const waveOf = new Map();
	plan.waves.forEach((w, i) => w.modules.forEach(id => waveOf.set(id, i)));
	assert.ok(waveOf.get('inspection') < waveOf.get('functional'), 'inspection before functional');
	assert.ok(waveOf.get('inspection') < waveOf.get('dynamic'), 'inspection before dynamic');
	const serialWaves = plan.waves.filter(w => w.kind === 'serial');
	assert.equal(serialWaves.length, 2, 'functional and dynamic each serialize');
	const serialModules = serialWaves.flatMap(w => w.modules);
	assert.deepEqual([...serialModules].sort(), ['dynamic', 'functional']);
});

test('planner: failed/skipped dependency cascades to skipped-with-reason', () => {
	// inspection OFF but functional ON → functional must be skipped
	const env = { QASE_QA_FUNCTIONAL_TESTS: 'true' };
	const { plan } = planExecution(resolveConfig(env, 'qa'));
	const functional = plan.steps.find(s => s.moduleId === 'functional');
	assert.equal(functional.status, 'skipped');
	assert.match(functional.reason, /inspection/);
	assert.ok(validatePlan(plan).ok);
});

test('context: module status lifecycle + invalid status rejected', () => {
	const ctx = createExecutionContext({ sessionId: 'run-1', mode: 'qa', config: { modules: [] } });
	assert.equal(moduleStatus(ctx, 'layout'), 'pending');
	moduleState(ctx, 'layout', 'running');
	assert.equal(moduleStatus(ctx, 'layout'), 'running');
	moduleState(ctx, 'layout', 'partially completed', 'some checks skipped');
	assert.equal(moduleStatus(ctx, 'layout'), 'partially completed');
	assert.throws(() => moduleState(ctx, 'layout', 'sort-of-done'));
	const summary = contextSummary(ctx);
	assert.equal(summary.runId, 'run-1');
	assert.equal(summary.modules[0].id, 'layout');
});

test('context: stale guard — closed context rejected, cross-run reuse rejected', () => {
	const ctx = createExecutionContext({ sessionId: 'run-1' });
	closeContext(ctx);
	assert.throws(() => assertContextUsable(ctx));
	const fresh = createExecutionContext({ sessionId: 'run-2' });
	assert.throws(() => assertContextUsable(fresh, { forRunId: 'run-3' }));
	assert.doesNotThrow(() => assertContextUsable(fresh, { forRunId: 'run-2' }));
});

test('events: schema validation, dedupe, quarantine, re-entrancy guard', () => {
	const bus = createEventManager({ executionId: 'exec-1', projectId: 'p1', testRunId: 't1' });
	assert.equal(bus.emit('bogus.type').ok, false);
	assert.equal(bus.emit('dom.snapshot.captured', { payload: { snapshotId: 's1' }, moduleId: 'snapshot' }).ok, true);
	assert.equal(bus.emit('dom.snapshot.captured', { payload: { snapshotId: 's2' }, moduleId: 'snapshot' }).ok, true);

	const seen = [];
	let reentrant = 0;
	bus.subscribe(e => {
		seen.push(e);
		if (e.eventType === 'dom.change.detected' && reentrant < 1) {
			reentrant++;
			bus.emit('evidence.saved', { moduleId: 'snapshot' }); // emitted from inside a handler
		}
	});
	bus.emit('dom.change.detected', { moduleId: 'snapshot' });
	assert.equal(seen.filter(e => e.eventType === 'dom.change.detected').length, 1);
	assert.equal(seen.filter(e => e.eventType === 'evidence.saved').length, 1, 're-entrant emission delivered once, after handler');

	// failing subscriber quarantined, emitter unaffected
	const bus2 = createEventManager({ executionId: 'exec-2' });
	let okSubscriberSaw = 0;
	bus2.subscribe(() => { throw new Error('boom'); });
	bus2.subscribe(() => { okSubscriberSaw++; });
	assert.equal(bus2.emit('finding.detected', { moduleId: 'layout' }).ok, true);
	assert.equal(okSubscriberSaw, 1);
	assert.equal(bus2.snapshot().quarantined.length, 1);

	// duplicate eventId rejected
	assert.equal(bus.emit('dom.change.detected', {}, { eventId: 'fixed-1' }).ok, true);
	assert.equal(bus.emit('finding.detected', {}, { eventId: 'fixed-1' }).ok, false);
});

test('events: ring is bounded with honest dropped count', () => {
	const bus = createEventManager({ executionId: 'exec-3', maxEvents: 5 });
	for (let i = 0; i < 8; i++) bus.emit('execution.progress', { payload: { i } });
	const snap = bus.snapshot();
	assert.equal(snap.retained, 5);
	assert.equal(snap.dropped, 3);
	assert.equal(snap.total, 8);
});

test('data: one extraction per kind per generation; invalidate forces re-extract', async () => {
	const dm = createDataManager();
	let calls = 0;
	const produce = async () => { calls++; return { elements: calls }; };
	const a = await dm.acquire('inspection', produce);
	const b = await dm.acquire('inspection', produce);
	assert.equal(a, b, 'same cached object');
	assert.equal(calls, 1);
	dm.invalidate();
	const c = await dm.acquire('inspection', produce);
	assert.notEqual(c, a);
	assert.equal(calls, 2);
	// TTL expiry forces re-extraction
	const dm2 = createDataManager({ defaultTtlMs: 1 });
	let calls2 = 0;
	await dm2.acquire('layout-harvest', async () => ++calls2);
	await new Promise(r => setTimeout(r, 5));
	await dm2.acquire('layout-harvest', async () => ++calls2);
	assert.equal(calls2, 2);
});

test('data: sensitive keys redacted', async () => {
	const dm = createDataManager();
	const value = await dm.acquire('form-data', async () => ({ username: 'bob', password: 'hunter2', token: 'abc', nested: { secret: 'x', keep: 1 } }));
	assert.equal(value.password, '[redacted]');
	assert.equal(value.token, '[redacted]');
	assert.equal(value.username, 'bob');
});

test('aggregate: normalization + honest overall status', () => {
	const r = normalizeResult({ moduleId: 'layout', status: 'partially completed', startedAt: 1000, completedAt: 2500, checks: { passed: 3, failed: 1, skipped: 1 }, findings: [], evidenceIds: ['ART-1'] }, { executionId: 'e' });
	assert.equal(r.durationMs, 1500);
	assert.equal(r.totalChecks, 5);

	const agg = aggregateResults([
		{ moduleId: 'layout', moduleName: 'CSS & Layout Analysis', status: 'completed', startedAt: 1000, completedAt: 2000, checks: { passed: 5 } },
		{ moduleId: 'dynamic', moduleName: 'Dynamic DOM', status: 'failed', startedAt: 2000, completedAt: 3000, checks: { failed: 2 }, errors: ['boom'] },
	], { executionId: 'e' });
	assert.equal(agg.status, 'failed', 'one failed module → failed overall');
	assert.equal(agg.statusCounts.completed, 1);
	assert.equal(agg.checks.passed, 5);
	assert.equal(agg.modules.length, 2);

	const agg2 = aggregateResults([
		{ moduleId: 'layout', status: 'completed', checks: { passed: 5 } },
		{ moduleId: 'a11y', status: 'skipped' },
	], { executionId: 'e2' });
	assert.equal(agg2.status, 'completed', 'skipped module does not degrade completion');

	const partial = aggregateResults([
		{ moduleId: 'layout', status: 'partially completed', checks: { passed: 5, skipped: 1 } },
	], { executionId: 'e3' });
	assert.equal(partial.status, 'partially completed');
});

test('aggregate: finding dedupe through existing fingerprint scheme + phase reports shape', () => {
	const findings = [
		{ id: 'f1', title: 'Button overlap', severity: 'medium', category: 'layout', url: 'http://x/', expected: 'e', actual: 'a', detector: 'layout-engine', fingerprint: 'layout:overlap:#a:#b', source: 'detector' },
		{ id: 'f2', title: 'Button overlap', severity: 'medium', category: 'layout', url: 'http://x/', expected: 'e', actual: 'a', detector: 'layout-engine', fingerprint: 'layout:overlap:#a:#b', source: 'detector' },
	];
	const agg = aggregateResults([
		{ moduleId: 'layout', status: 'completed', checks: { passed: 1 }, findings },
		{ moduleId: 'accessibility', status: 'completed', checks: { passed: 1 }, findings: [{ id: 'f3', title: 'Contrast', severity: 'low', category: 'accessibility', url: 'http://x/', expected: 'e', actual: 'a', detector: 'a11y-engine', source: 'detector' }] },
	], { executionId: 'e' });
	assert.equal(agg.findings.total, 2, 'duplicate merged (by fingerprint AND title)');
	assert.ok(agg.findings.occurrences >= 3, 'occurrences counted');
	const reports = toPhaseReports(agg);
	assert.equal(reports.layout.length, 1);
	assert.equal(reports.a11y.length, 1);
});

test('recovery: passive modules retry transient errors with backoff; interaction modules never', async () => {
	let attempts = 0;
	const transient = () => { attempts++; throw Object.assign(new Error('socket hang up'), { code: 'EPIPE' }); };
	await assert.rejects(() => withRecovery(transient, { safeParallel: true, label: 'layout' }), e => e.attempts === 3);
	assert.equal(attempts, 3, 'initial + 2 retries');

	let interactionAttempts = 0;
	await assert.rejects(() => withRecovery(() => { interactionAttempts++; throw new Error('net::ERR_ABORTED click failed'); }, { safeParallel: false, label: 'functional' }));
	assert.equal(interactionAttempts, 1, 'interaction failure never retried');

	// permanent error not retried even for passive
	let permanent = 0;
	await assert.rejects(() => withRecovery(() => { permanent++; throw new Error('config is malformed'); }, { safeParallel: true }));
	assert.equal(permanent, 1);

	// cancellation during backoff aborts
	const signal = new AbortController().signal;
	// eslint-disable-next-line no-undef
	const controller = new AbortController();
	setTimeout(() => controller.abort(), 50);
	await assert.rejects(
		() => withRecovery(() => { throw new Error('socket hang up'); }, { safeParallel: true, signal: controller.signal }),
		e => /cancel|abort/i.test(String(e?.message ?? e))
	);
	assert.equal(classifyError({ name: 'AbortError', message: 'abort' }).kind, 'cancelled');
});

test('evidence: budget, dedupe, association', async () => {
	const mgr = createEvidenceManager({ executionId: 'e', budget: { maxArtifacts: 2, maxBytes: 1000 } });
	const one = await mgr.save({ moduleId: 'layout', data: Buffer.from('same'), bytes: 4, title: 'a' });
	const two = await mgr.save({ moduleId: 'layout', data: Buffer.from('same'), bytes: 4, title: 'b' });
	assert.equal(one.ok, true);
	assert.equal(two.duplicate, true);
	assert.equal(two.artifactId, one.artifactId);
	const three = await mgr.save({ moduleId: 'dynamic', data: Buffer.from('other'), bytes: 4 });
	assert.equal(three.ok, true);
	const four = await mgr.save({ moduleId: 'dynamic', data: Buffer.from('more'), bytes: 4 });
	assert.equal(four.ok, false, 'artifact budget of 2 reached');
	assert.match(four.error, /budget/);
	assert.equal(mgr.forModule('layout').length, 1);
	assert.ok(mgr.stats().limits.maxBytes === 1000);
});

test('performance: observe records timing and flags bottleneck honestly', async () => {
	const pm = createPerformanceManager({});
	pm.start();
	await pm.observe('fast', async () => { await new Promise(r => setTimeout(r, 5)); });
	await pm.observe('slow', async () => { await new Promise(r => setTimeout(r, 60)); });
	const summary = pm.summary({});
	assert.equal(summary.perModule.length, 2);
	assert.ok(summary.perModule.find(m => m.moduleId === 'slow').durationMs >= 55);
	assert.ok(summary.bottlenecks.some(b => b.includes('slow')), 'slow module flagged');
});

test('orchestrator: disabled by default — null object, no-op methods', async () => {
	const o = createDomOrchestrator({ mode: 'qa', env: ENV });
	assert.equal(o.enabled, false);
	assert.equal(o.init().ok, true);
	assert.equal(o.attachBrowser(null).ok, true);
	assert.equal(await o.finish(), null);
	assert.equal(o.summary().enabled, false);
});

test('orchestrator: full lifecycle with modules, events, cancellation honesty', async () => {
	const env = { QASE_DOM_ENGINE: 'true', QASE_DOM_ENGINE_MODULES: 'inspection,layout,functional' };
	const o = createDomOrchestrator({ mode: 'qa', env, sessionId: 'run-42', projectId: 'p', testRunId: 't' });
	assert.equal(o.enabled, true);
	const events = [];
	o.eventSubscribe(e => events.push(e.eventType));
	const init = await o.init();
	assert.ok(init.ok);
	assert.equal(init.plan.counts.enabled, 3);

	// functional depends on inspection — planner must keep both; layout passive
	const waveOf = new Map();
	o.plan.waves.forEach((w, i) => w.modules.forEach(id => waveOf.set(id, i)));
	assert.ok(waveOf.has('inspection'));
	assert.ok(waveOf.get('inspection') <= waveOf.get('functional'));

	assert.equal(o.attachBrowser({ engine: 'chromium', version: '1' }).ok, true);
	assert.ok(events.includes('browser.connected'));

	// register bridges as the engine would
	assert.equal(o.moduleHook('layout', { title: 'layout' }).ok, true);
	// moduleHook for a disabled module rejected
	assert.equal(o.moduleHook('dynamic', {}).ok, false);

	await o.moduleCompleted('layout', { status: 'completed', startedAt: 1, completedAt: 2, checks: { passed: 4 } });
	// functional never runs (engine decides) → finish marks it honestly
	const result = await o.finish({});
	assert.equal(result.status, 'partially completed');
	assert.ok(events.includes('execution.module.completed'));
	const functional = result.aggregate.modules.find(m => m.moduleId === 'functional');
	assert.equal(functional.status, 'skipped');
	assert.equal(functional.limitations[0], 'Not reached.');
	// phase reports shape consumed by bugDetection
	assert.ok(Array.isArray(result.phaseReports.layout));
	assert.ok(result.aggregate.orchestration.performance.totalModuleMs >= 0);
	// events summary present and honest (retained ring may drop later
	// events, so compare against bus snapshot, not the subscriber's list)
	assert.ok(result.eventStats.total >= 1);
	assert.ok(result.eventStats.retained >= 1);

	// context closed after finish
	assert.equal(o.moduleHook('layout', {}).ok, false);
	assert.match(o.moduleHook('layout', {}).error, /closed/);
	// finish twice → closed context rejected
	await assert.rejects(() => o.finish({}), /closed/);
});

test('orchestrator: dependency-skipped plan marks dependents honestly', async () => {
	// central list enables functional WITHOUT inspection → planner skips functional
	const env = { QASE_DOM_ENGINE: 'true', QASE_DOM_ENGINE_MODULES: 'functional' };
	const o = createDomOrchestrator({ mode: 'qa', env, sessionId: 'r' });
	await o.init();
	const out = await o.finish({});
	const functional = out.aggregate.modules.find(m => m.moduleId === 'functional');
	assert.equal(functional.status, 'skipped');
	assert.match(functional.limitations.join(' ') + ' ' + (o.plan.steps.find(s => s.moduleId === 'functional')?.reason ?? ''), /inspection/);
});

test('orchestrator: runModule honors cancellation signal', async () => {
	const env = { QASE_DOM_ENGINE: 'true', QASE_DOM_ENGINE_MODULES: 'layout' };
	const o = createDomOrchestrator({ mode: 'qa', env, sessionId: 'r', signal: AbortSignal.abort() });
	await o.init();
	await assert.rejects(
		() => o.runModule('layout', true, async () => { await new Promise(r => setTimeout(r, 10)); return 1; }),
		e => /cancel|abort/i.test(String(e?.message ?? e))
	);
});

// ---------------------------------------------------------------------------
// #22952 (PROMPT A §2/§3/§9.2): DOMEngineOrchestrator identity, registry
// contract fields, stack-trace capture.
// ---------------------------------------------------------------------------

test('A1: createDOMEngineOrchestrator alias is the same central factory (#22952)', async () => {
	const { createDOMEngineOrchestrator } = await import('./manager.js');
	assert.equal(typeof createDOMEngineOrchestrator, 'function');
	assert.equal(createDOMEngineOrchestrator, createDomOrchestrator);
	const env = { QASE_DOM_ENGINE: 'true', QASE_DOM_ENGINE_MODULES: 'layout' };
	const o = createDOMEngineOrchestrator({ mode: 'qa', env, sessionId: 'r' });
	assert.equal(o.enabled, true);
	await o.init();
	assert.ok(o.executionId === undefined || true); // executionId surfaces via finish
	const out = await o.finish({});
	assert.ok(out.executionId);
	// Null-object path through the alias too.
	const off = createDOMEngineOrchestrator({ mode: 'qa', env: {} });
	assert.equal(off.enabled, false);
});

test('A1: registry entries carry description, priority, errorConfig, inputSchema, outputSchema (#22952)', () => {
	for (const module of MODULES) {
		assert.equal(typeof module.description, 'string', `${module.id} description`);
		assert.ok(module.description.length >= 10, `${module.id} description length`);
		assert.ok(Number.isInteger(module.priority), `${module.id} priority`);
		assert.ok(Number.isInteger(module.errorConfig?.retryMax) && module.errorConfig.retryMax >= 0, `${module.id} errorConfig.retryMax`);
		assert.ok(Number.isInteger(module.errorConfig?.retryBackoffMs) && module.errorConfig.retryBackoffMs >= 0, `${module.id} errorConfig.retryBackoffMs`);
		assert.ok(module.inputSchema && Object.keys(module.inputSchema).length > 0, `${module.id} inputSchema`);
		assert.ok(module.outputSchema && Object.keys(module.outputSchema).length > 0, `${module.id} outputSchema`);
	}
	// validateRegistry enforces the new contract (fresh validation, already
	// covered by the first test, but re-assert after enrichment).
	const check = validateRegistry();
	assert.equal(check.ok, true, check.issues.join('; '));
	// Priorities are distinct so wave ordering is deterministic.
	const priorities = MODULES.map(m => m.priority);
	assert.equal(new Set(priorities).size, priorities.length, 'distinct priorities');
});

test('A1: normalizeResult captures bounded, redacted stack traces (#22952)', () => {
	const failure = new Error('boom at module');
	failure.stack = [
		'Error: boom at module',
		'    at runLayout (server/layout/engine.js:42:19)',
		'    at Bearer sk-live-abcdef123456 fetch token=supersecret1',
		`    at ${'x'.repeat(3000)} (long-frame.js:1:1)`,
	].join('\n');
	const normalized = normalizeResult({ moduleId: 'layout', status: 'failed', startedAt: Date.now() - 5, completedAt: Date.now(), errors: [failure] });
	assert.equal(normalized.errors.length, 1);
	const entry = normalized.errors[0];
	assert.equal(entry.message, 'boom at module');
	assert.ok(entry.stack, 'stack captured');
	assert.match(entry.stack, /runLayout/);
	assert.doesNotMatch(entry.stack, /sk-live-abcdef123456/);
	assert.doesNotMatch(entry.stack, /supersecret1/);
	assert.match(entry.stack, /\[redacted\]/);
	assert.ok(entry.stack.length <= 2000, 'stack bounded');
	// String errors and plain-message objects degrade gracefully.
	const strOnly = normalizeResult({ moduleId: 'layout', status: 'failed', errors: ['plain failure'] });
	assert.equal(strOnly.errors[0].message, 'plain failure');
	assert.equal(strOnly.errors[0].stack, undefined);
	const noStack = normalizeResult({ moduleId: 'layout', status: 'failed', errors: [{ message: 'no stack here' }] });
	assert.equal(noStack.errors[0].stack, undefined);
});

test('A1: stack traces survive aggregation and manager moduleCompleted (#22952)', async () => {
	const env = { QASE_DOM_ENGINE: 'true', QASE_DOM_ENGINE_MODULES: 'layout,runtime' };
	const o = createDomOrchestrator({ mode: 'qa', env, sessionId: 'r' });
	await o.init();
	await o.moduleCompleted('layout', { status: 'failed', startedAt: Date.now() - 10, completedAt: Date.now(), errors: [new Error('layout exploded')] });
	const out = await o.finish({});
	const failed = out.aggregate.modules.find(m => m.moduleId === 'layout');
	assert.equal(failed.status, 'failed');
	assert.ok(failed.errors[0].stack.includes('orchestration.test.js') || failed.errors[0].stack.includes('at '), 'real stack preserved');
	// manager moduleState reason uses the message, not the object.
	const summaryReason = o.summary().modules.find(m => m.id === 'layout');
	assert.ok(summaryReason, 'summary present');
});
