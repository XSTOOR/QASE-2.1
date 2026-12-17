/**
 * DOM Intelligence — Phase 12: central orchestrator (#22122).
 *
 * THE CENTRAL DOM ENGINE ORCHESTRATOR (REQUIRED PROMPT A §2).
 * This module is the single entry point for executing and coordinating all
 * DOM Intelligence modules (Phases 02–12). Import it as:
 *
 *   import { createDOMEngineOrchestrator } from './orchestration/manager.js';
 *
 * `createDomOrchestrator` is the historical name (kept for the engines); the
 * `createDOMEngineOrchestrator` alias below is the same factory. The legacy
 * `server/qa/dom/orchestrator.js` (dom_engine executor path, snapshot +
 * css_layout only) is a separate legacy executor — not this service.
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
import { moduleById as moduleByIdRegistry } from './registry.js';
import { createEvidenceManager } from './evidence.js';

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
	const bridges = new Map(); // moduleId → { report: () => normalized outcome }
	const pendingSubscribers = [];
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
		// Prompt A O2 (#23622): the evidence manager is instantiated IN
		// PRODUCTION (previously test-only) — the per-execution evidence
		// budget/dedupe/association service lives on the context; bridges
		// can save evidence through it (orchestrator.evidence.save).
		context.evidence = createEvidenceManager({
			store: artifactStore,
			executionId: context.executionId,
			projectId,
			testRunId,
			runId: sessionId ?? testRunId,
			budget: { maxArtifacts: Number(env?.QASE_DOM_EVIDENCE_MAX_ARTIFACTS) > 0 ? Number(env.QASE_DOM_EVIDENCE_MAX_ARTIFACTS) : undefined, maxBytes: Number(env?.QASE_DOM_EVIDENCE_MAX_BYTES) > 0 ? Number(env.QASE_DOM_EVIDENCE_MAX_BYTES) : undefined },
		});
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

	/** Phase 02 (#22409): store the standardized connection result on the context. */
	function setConnectionInfo(info) {
		const c = ctx();
		assertContextUsable(c);
		c.connectionInfo = info ?? null;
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
		if (!context || context.closed) {
			return { ok: false, error: context?.closed ? 'execution context is closed' : 'orchestrator not initialized — call init() first' };
		}
		if (!plan.steps.some(s => s.moduleId === moduleId)) {
			return { ok: false, error: `module '${moduleId}' is not enabled in this execution` };
		}
		// Prompt B Phase B5 (DOM-E2E-025): a completed module cannot be
		// re-hooked (double execution guard) — checked after the closed-
		// context guard so post-finish callers surface the closed context.
		const own = plan.steps.find(s => s.moduleId === moduleId);
		if (own && own.status !== 'pending') {
			return { ok: false, error: `module '${moduleId}' already finalized (${own.status})` };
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
		const step = plan.steps.find(s => s.moduleId === moduleId);
		if (!step) {
			return { ok: false, error: `module '${moduleId}' is not part of this execution plan` };
		}
		// Prompt B Phase B5 (DOM-E2E-025): the manager is the central
		// authority — a module whose plan step is already terminal (completed
		// / failed / cancelled) must never record a SECOND result. The bridge
		// guards its own completed-set, but a second caller (retry logic, a
		// mis-wired engine) must not be able to double-count a module here.
		if (step.status !== 'pending' && step.status !== 'running') {
			return { ok: false, error: `module '${moduleId}' already finalized (${step.status}); duplicate result ignored` };
		}
		if (moduleStatus(c, moduleId) === 'skipped') return { ok: false, error: `module ${moduleId} was skipped` };
		const normalized = normalizeResult(outcome, { executionId: c.executionId, projectId, testRunId });
		normalized.moduleId = moduleId;
		normalized.moduleName = plan.steps.find(s => s.moduleId === moduleId)?.title ?? moduleId;
		moduleState(c, moduleId, normalized.status, normalized.errors?.[0] ? (normalized.errors[0].message ?? String(normalized.errors[0])) : null);
		// The plan step's status must track the module state so the
		// duplicate-guard above (step.status) sees terminal states.
		step.status = normalized.status;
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

	/**
	 * Runs a module task under the recovery policy + timing + RUNTIME TIMEOUT
	 * (Prompt A O2, #23622).
	 *
	 * The timeout is resolved from the registry module's budget.timeoutMs
	 * (overridable per call, never below 250ms). On timeout the module is
	 * marked failed with an honest recorded reason (module timeout after Xms)
	 * and a timedOut-tagged error is rethrown — the engine's existing
	 * fire-and-guarded catch handles it, and a late phaseCompleted() for the
	 * same module is rejected by the duplicate-result guard.
	 *
	 * On a non-timeout failure after retries, the module is ALSO marked
	 * failed here (best-effort, guarded) so the orchestrator's record stays
	 * authoritative even when the engine's catch path cannot produce a
	 * report.
	 */
	function resolveModuleTimeout(moduleId, overrideMs) {
		const registryModule = moduleByIdRegistry(moduleId);
		const budgetMs = Number(registryModule?.budget?.timeoutMs);
		const chosen = Number.isFinite(overrideMs) ? overrideMs : (Number.isFinite(budgetMs) && budgetMs > 0 ? budgetMs : null);
		if (chosen === null) return null;
		return Math.max(250, chosen);
	}

	async function runModule(moduleId, safeParallel, fn, { timeoutMs } = {}) {
		const limit = resolveModuleTimeout(moduleId, timeoutMs);
		const task = limit === null
			? withRecovery(fn, { safeParallel, signal, label: moduleId, onRetry: r => bus.emit('execution.progress', { moduleId, payload: r }) })
			: withRecovery(() => Promise.race([
				Promise.resolve().then(() => fn()),
				new Promise((_, reject) => {
					const timer = setTimeout(() => reject(Object.assign(new Error(`module timeout after ${limit}ms`), { timedOut: true, moduleTimeoutMs: limit })), limit);
					signal?.addEventListener('abort', () => clearTimeout(timer), { once: true });
				}),
			]), { safeParallel, signal, label: moduleId, onRetry: r => bus.emit('execution.progress', { moduleId, payload: r }) });
		return performance.observe(moduleId, () => task.catch(async error => {
			if (error?.name === 'AbortError' || error?.cancelled === true) throw error;
			// Record the honest failure ONCE (guarded — a module not in the
			// plan or already finalized is reported, not double-counted).
			await moduleCompleted(moduleId, {
				status: 'failed',
				moduleId,
				startedAt: null,
				completedAt: Date.now(),
				errors: [error],
				limitations: [error?.timedOut ? `Module execution exceeded its ${limit}ms timeout.` : 'Module execution failed under orchestration.'],
			}).catch(() => { /* reporting is best-effort; the throw below is the failure signal */ });
			throw error;
		}));
	}

	/** Freshness: shared data acquisition through the data manager. */
	function sharedData(kind, producer) {
		return ctx().data.acquire(kind, producer);
	}

	/**
	 * Prompt A O2 (#23622): WAVE EXECUTOR — the central controller's own
	 * dependency-based scheduling primitive. Executes the planned waves:
	 *   - a 'concurrent' wave runs its passive modules through
	 *     runModule(...) in PARALLEL (Promise.allSettled — one module's
	 *     failure never aborts its siblings; each failure is recorded
	 *     honestly through runModule's guarded moduleCompleted path)
	 *   - a 'serial' wave runs its single interaction module alone
	 *     (browser-state isolation: interaction modules never share the
	 *     live page with another module)
	 *
	 * The engine's own loop remains the DRIVER of when waves start (it
	 * still owns the browser and page lifecycle); executeWave gives the
	 * orchestrator authority over ORDER and CONCURRENCY within a wave.
	 * 'fn' receives (moduleId, waveIndex, wave) so the caller can dispatch
	 * the correct phase bridge per module.
	 *
	 * Returns honest per-module outcomes: { wave, kind, outcomes: [...] },
	 * where each outcome is { moduleId, status: 'completed'|'failed',
	 * error? } — a settled failure carries the error message.
	 */
	async function executeWave(waveIndex, fn) {
		const wave = plan.waves[waveIndex];
		if (!wave) return { ok: false, error: `no wave ${waveIndex} in this plan (${plan.waves.length} waves)` };
		const guard = ctx();
		const available = wave.modules.filter(id => moduleStatus(guard, id) === 'pending');
		if (wave.modules.some(id => moduleStatus(guard, id) !== 'pending' && moduleStatus(guard, id) !== 'skipped')) {
			// Re-execution of a partially finalized wave: run only the
			// still-pending modules, honest about the rest.
			// (available may be empty — handled below.)
		}
		if (!available.length) return { ok: true, wave: waveIndex, kind: wave.kind, outcomes: [], skipped: 'no pending modules in this wave' };
		const runOne = async moduleId => {
			moduleState(guard, moduleId, 'running', null);
			try {
				await runModule(moduleId, wave.kind === 'concurrent', () => fn(moduleId, waveIndex, wave));
				// Central-controller status authority (Prompt A O2): when
				// the dispatched task settles WITHOUT the engine producing a
				// moduleCompleted record (e.g. wave-driven dispatch), record
				// the completed status here. If the engine already reported
				// (finalized), the guarded moduleCompleted call is a no-op.
				await moduleCompleted(moduleId, { status: 'completed', startedAt: null, completedAt: Date.now(), findings: [], warnings: ['status recorded by wave executor (no engine report)'] }).catch(() => {});
				return { moduleId, status: 'completed' };
			} catch (error) {
				return { moduleId, status: 'failed', error: String(error?.message ?? error).slice(0, 300) };
			}
		};
		let outcomes;
		if (wave.kind === 'concurrent') {
			outcomes = await Promise.allSettled(available.map(runOne));
			outcomes = outcomes.map(r => r.status === 'fulfilled' ? r.value : { moduleId: 'unknown', status: 'failed', error: String(r.reason).slice(0, 300) });
		} else {
			outcomes = [];
			for (const moduleId of available) outcomes.push(await runOne(moduleId));
		}
		return { ok: true, wave: waveIndex, kind: wave.kind, outcomes };
	}

	/** Prompt A O2: execute the ENTIRE plan wave-by-wave (full execution). */
	async function executePlan(fn) {
		const executed = [];
		for (let i = 0; i < plan.waves.length; i++) {
			if (signal?.aborted) break;
			executed.push(await executeWave(i, fn));
		}
		return { ok: true, waves: executed };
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
			// reason: plan-skip reasons for skipped modules; for terminal
			// modules the LAST moduleState detail (e.g. the recorded timeout
			// or failure reason) takes precedence — honest per-module reasons.
			modules: plan.steps.map(s => {
				const state = context.moduleStates.get(s.moduleId);
				return { id: s.moduleId, status: moduleStatus(context, s.moduleId), reason: state?.detail ?? s.reason ?? null };
			}),
		};
	}

	return {
		version: ORCHESTRATOR_VERSION,
		enabled: true,
		config,
		plan,
		init, attachBrowser, setConnectionInfo, browserDisconnected, moduleHook, moduleCompleted,
		generationAdvanced, runModule, sharedData, eventEmit, eventSubscribe,
		executeWave, executePlan,
		finish, summary,
	};
}

/**
 * REQUIRED PROMPT A §2 — the central DOM Engine Orchestrator factory.
 * Identical to createDomOrchestrator (same object, two names): the engines
 * keep the historical import, new callers use the prompt-mandated name.
 */
export const createDOMEngineOrchestrator = createDomOrchestrator;
