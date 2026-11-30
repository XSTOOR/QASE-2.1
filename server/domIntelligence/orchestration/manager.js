/**
 * DOM Intelligence — Phase 12: central orchestrator (#22122).
 *
 * Pure additive: the engines (qa/sqa/founder) call createDomOrchestrator()
 * and drive it through the run lifecycle. When NO module is enabled the
 * orchestrator is a no-op (null-object) — behavior is byte-identical to
 * today's default.
 *
 * Pipeline (driven by the engine, not a second browser):
 *   1. init() — resolve config, plan, create context/event bus/data manager
 *   2. attachBrowser() — record the ENGINE's browser (no second browser,
 *      auth/cookies preserved) and emit browser.connected
 *   3. moduleHook(moduleId, bridgeFactory) — engines register the EXISTING
 *      per-phase bridges; the orchestrator only coordinates statuses,
 *      events, shared data, aggregation — the bridges keep their behavior
 *   4. generationAdvanced() — bumps the shared data manager on navigation
 *   5. finish() — aggregate normalized results, produce domIntelPhaseReports,
 *      perf summary, event summary; teardown of context
 *
 * Cancellation: the engine's AbortSignal is honored at every step; modules
 * mid-flight are marked 'cancelled', not 'completed'.
 */
import { resolveConfig, nothingEnabled } from './config.js';
import { planExecution, validatePlan } from './planner.js';
import { createExecutionContext, moduleState, moduleStatus, closeContext, assertContextUsable } from './context.js';
import { createEventManager, executionLifecycle } from './events.js';
import { createDataManager } from './data.js';
import { aggregateResults, normalizeResult, toPhaseReports } from './aggregate.js';
import { withRecovery } from './recovery.js';
import { createPerformanceManager } from './performance.js';

export const ORCHESTRATOR_VERSION = '1.0.0';

export function createDomOrchestrator({ mode, env, projectId, testRunId, sessionId, runStore, artifactStore, signal, coverage } = {}) {
	const config = resolveConfig(env ?? {}, mode, coverage);
	if (nothingEnabled(config)) {
		// Null-object orchestrator: every method is a safe no-op so engines
		// can call it unconditionally.
		const noop = () => ({ ok: true, noOp: true });
		return { version: ORCHESTRATOR_VERSION, enabled: false, config, init: noop, attachBrowser: noop, moduleHook: noop, generationAdvanced: noop, moduleCompleted: noop, finish: async () => null, summary: () => ({ enabled: false, modules: [] }) };
	}

	const { plan, counts } = planExecution(config);
	const planCheck = validatePlan(plan);
	if (!planCheck.ok) {
		throw new Error(`DOM orchestration plan invalid: ${planCheck.issues.join('; ')}`);
	}

	let context = null;
	let bus = null;
	let performance = createPerformanceManager({});
	const pendingSubscribers = [];
	const bridges = new Map(); // moduleId → { report: () => normalized outcome }
	const results = [];

	function ctx() {
		if (!context) throw new Error('orchestrator not initialized — call init() first');
		return context;
	}

	async function init() {
		context = createExecutionContext({ projectId, testRunId, sessionId, mode, config, runStore, artifactStore, signal, coverage, env });
		bus = createEventManager({ executionId: context.executionId, projectId, testRunId });
		while (pendingSubscribers.length) bus.subscribe(pendingSubscribers.shift());
		context.data = createDataManager();
		context.status = 'running';
		performance.start();
		executionLifecycle(bus, 'started', context);
		for (const step of plan.steps) {
			moduleState(context, step.moduleId, step.status === 'skipped' ? 'skipped' : 'pending', step.reason);
			if (step.status === 'skipped') {
				bus.emit('execution.module.skipped', { moduleId: step.moduleId, payload: { reason: step.reason } });
			}
		}
		return { ok: true, executionId: context.executionId, plan: { waves: plan.waves, counts } };
	}

	function attachBrowser(browser) {
		const c = ctx();
		assertContextUsable(c);
		c.browser = browser;
		c.browserConnectedAt = Date.now();
		c.url = null;
		bus.emit('browser.connected', { payload: { engine: browser?.engine ?? null, version: browser?.version ?? null } });
		return { ok: true };
	}

	function browserDisconnected() {
		bus.emit('browser.disconnected', {});
	}

	/**
	 * Engines register the EXISTING phase bridges here. The orchestrator
	 * delegates execution to the engine's own loop (which already knows
	 * when to capture) and only tracks status + collects normalized
	 * outcomes via moduleCompleted().
	 */
	function moduleHook(moduleId, bridge) {
		if (!plan.steps.some(s => s.moduleId === moduleId && s.status === 'pending')) {
			return { ok: false, error: `module '${moduleId}' is not enabled in this execution` };
		}
		if (!context || context.closed) {
			return { ok: false, error: context?.closed ? 'execution context is closed' : 'orchestrator not initialized — call init() first' };
		}
		bridges.set(moduleId, bridge);
		moduleState(ctx(), moduleId, 'running');
		bus.emit('execution.module.started', { moduleId });
		return { ok: true };
	}

	/** Engine reports a module's outcome; orchestrator normalizes + emits. */
	async function moduleCompleted(moduleId, outcome) {
		const c = ctx();
		if (moduleStatus(c, moduleId) === 'skipped') return { ok: false, error: `module ${moduleId} was skipped` };
		const normalized = normalizeResult(outcome, { executionId: c.executionId, projectId, testRunId });
		normalized.moduleId = moduleId;
		normalized.moduleName = plan.steps.find(s => s.moduleId === moduleId)?.title ?? moduleId;
		moduleState(c, moduleId, normalized.status, normalized.errors?.[0] ?? null);
		results.push(normalized);
		const emitType = normalized.status === 'failed' ? 'execution.module.failed'
			: normalized.status === 'skipped' ? 'execution.module.skipped'
			: 'execution.module.completed';
		bus.emit(emitType, { moduleId, status: normalized.status, payload: { checks: { total: normalized.totalChecks, passed: normalized.passedChecks, failed: normalized.failedChecks, skipped: normalized.skippedChecks }, findings: normalized.findings?.length ?? 0 } });
		return { ok: true };
	}

	function generationAdvanced() {
		ctx().data?.invalidate();
		return { ok: true };
	}

	function eventEmit(type, fields) {
		return bus.emit(type, fields);
	}

	function eventSubscribe(handler) {
		// Pre-init subscription is allowed: engines may wire the SSE feed
		// before the first run starts. Events are buffered by the bus once
		// created; early subscribers are attached at init time.
		if (!bus) {
			pendingSubscribers.push(handler);
			return () => {
				const i = pendingSubscribers.indexOf(handler);
				if (i >= 0) pendingSubscribers.splice(i, 1);
			};
		}
		return bus.subscribe(handler);
	}

	/** Runs a module task under the recovery policy + timing. */
	async function runModule(moduleId, safeParallel, fn) {
		return performance.observe(moduleId, () => withRecovery(fn, { safeParallel, signal, label: moduleId, onRetry: r => bus.emit('execution.progress', { moduleId, payload: r }) }));
	}

	/** Freshness: shared data acquisition through the data manager. */
	function sharedData(kind, producer) {
		return ctx().data.acquire(kind, producer);
	}

	async function finish({ cancelled = false } = {}) {
		const c = ctx();
		if (!c) return null;
		if (c.closed) throw new Error('This DOM execution context is closed; start a new execution.');
		// Modules still pending/running at finish → honest terminal state.
		for (const step of plan.steps) {
			const status = moduleStatus(c, step.moduleId);
			if (['pending', 'running', 'waiting', 'initializing'].includes(status)) {
				const final = cancelled ? 'cancelled' : 'skipped';
				moduleState(c, step.moduleId, final, cancelled ? 'execution ended before this module finished' : 'not reached');
				const normalized = normalizeResult({ moduleId: step.moduleId, moduleName: step.title, status: final, startedAt: null, completedAt: Date.now(), errors: [], limitations: [cancelled ? 'Cancelled before completion.' : 'Not reached.'], notReached: true }, { executionId: c.executionId, projectId, testRunId });
				results.push(normalized);
			} else if (status === 'skipped' && !results.some(r => r.moduleId === step.moduleId)) {
				// Planner-skipped modules appear in the aggregate (disabled
				// by flag/coverage/dependency) with their reason.
				const normalized = normalizeResult({ moduleId: step.moduleId, moduleName: step.title, status: 'skipped', limitations: [step.reason ?? 'disabled'] }, { executionId: c.executionId, projectId, testRunId });
				results.push(normalized);
			}
		}
		const aggregate = aggregateResults(results, { executionId: c.executionId });
		const eventStats = bus.snapshot();
		const perf = performance.summary({ eventStats });
		aggregate.orchestration = {
			version: ORCHESTRATOR_VERSION,
			executionId: c.executionId,
			contextId: c.contextId,
			configInvalid: config.invalid,
			notes: config.notes,
			events: eventStats,
			performance: perf,
			plan,
		};
		const overall = cancelled ? 'cancelled' : aggregate.status;
		executionLifecycle(bus, overall === 'failed' ? 'failed' : overall === 'cancelled' ? 'cancelled' : 'completed', c);
		closeContext(c);
		return {
			executionId: c.executionId,
			status: overall,
			aggregate,
			phaseReports: toPhaseReports(aggregate), // existing bugDetection input shape
			eventStats,
			performance: perf,
		};
	}

	function summary() {
		if (!context) return { enabled: true, initialized: false, modules: plan.steps.map(s => ({ id: s.moduleId, status: 'pending' })) };
		return {
			enabled: true,
			initialized: true,
			executionId: context.executionId,
			status: context.status,
			modules: plan.steps.map(s => ({ id: s.moduleId, status: moduleStatus(context, s.moduleId), reason: s.reason })),
		};
	}

	return {
		version: ORCHESTRATOR_VERSION,
		enabled: true,
		config,
		plan,
		init, attachBrowser, browserDisconnected, moduleHook, moduleCompleted,
		generationAdvanced, runModule, sharedData, eventEmit, eventSubscribe,
		finish, summary,
	};
}
