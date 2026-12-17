/**
 * DOM Intelligence — Phase 12: engine wiring bridge (#22038).
 *
 * Adapts the EXISTING per-phase bridges (snapshot/functional/dynamic/
 * layout/a11y/runtime) to the central orchestrator (orchestration/manager).
 * Additive only: when no module is enabled the orchestrator is a no-op and
 * this returns null — engine behavior is byte-identical to today.
 *
 * What the bridge adds on top of the existing bridges:
 *  - orchestrator lifecycle: init → attachBrowser → moduleCompleted after
 *    each existing phase cycle → finish at run end
 *  - per-module statuses, timing, event bus, and the final aggregate
 *    stashed as session.domIntelligence for the report section
 *  - generationAdvanced() on navigation for shared-data invalidation
 */
import { createDomOrchestrator } from './orchestration/manager.js';
import { moduleIds as REGISTRY_MODULE_IDS } from './orchestration/registry.js';
const REGISTRY_IDS = REGISTRY_MODULE_IDS();

export const DOM_INTELLIGENCE_BRIDGE_VERSION = '1.0.0';

export function domIntelligenceEnabled(env = process.env, mode = 'qa') {
	// The orchestrator itself decides enablement from the SAME per-phase
	// flags the existing bridges read — one source of truth. This function
	// only tells the engine whether the orchestrator would be active.
	const orchestrator = createDomOrchestrator({ mode, env });
	return orchestrator.enabled;
}

/**
 * REQUIRED PROMPT A §11 (#22953): converts the session's whitelisted
 * per-module selection (session.domModuleSelection, normalized in
 * qaScopeCatalog against the registry ids) into the coverage object
 * config.js consumes ({ moduleId: true/false }).
 *
 * SEMANTICS (honest, flag-respecting):
 *   - undefined / empty selection → null (no narrowing: the per-phase flags
 *     and scope selection remain the only enablement surfaces).
 *   - A selected module gets `true` — the coverage reason can ENABLE a
 *     module that no flag set (same authority the existing coverage seam
 *     grants scopeSelection-derived choices).
 *   - A NON-selected module gets `false` — a module the launcher did not
 *     pick is never run, even when its per-phase flag is unset. An explicit
 *     per-phase flag=true still wins over a `false` choice (config.js keeps
 *     that precedence: explicit env opt-in beats coverage).
 */
export function domModuleCoverageFrom(session) {
	const selection = session?.domModuleSelection;
	if (!Array.isArray(selection) || selection.length === 0) return null;
	const coverage = {};
	for (const module of REGISTRY_IDS) {
		coverage[module] = selection.includes(module) === true;
	}
	return coverage;
}

/**
 * Normalizes a per-phase engine report into the canonical module outcome
 * the orchestrator's moduleCompleted() expects (status + checks +
 * findings). Every phase engine already uses the shared status vocabulary
 * ('completed' / 'partially completed' / 'failed' / 'skipped'), so mapping
 * is mechanical and never guesses.
 */
export function moduleOutcomeFromReport(moduleId, report) {
	if (!report || typeof report !== 'object') {
		return { status: 'skipped', checks: { total: 0, passed: 0, failed: 0, skipped: 0 }, findings: [], limitations: ['no report produced'] };
	}
	const findings = Array.isArray(report.findings) ? report.findings : [];
	const summary = report.summary ?? {};
	let checks = {};
	switch (moduleId) {
		// Prompt B Phase B2 (#22981): the Phase 03 inspection report carries
		// status as { inspectionStatus } (computeStatus's vocabulary: completed /
		// partially completed / failed / skipped / cancelled), NOT the bridge's
		// flat status string. Without this case the raw object falls through to
		// normalizeResult, which cannot match it to the terminal vocabulary —
		// every inspection landed 'pending' in the aggregate.
		case 'inspection': {
			const inspectionStatus = report.status?.inspectionStatus ?? report.status;
			return {
				status: typeof inspectionStatus === 'string' && inspectionStatus ? inspectionStatus : 'skipped',
				checks: {
					total: summary?.elementCount ?? (Array.isArray(report.elements) ? report.elements.length : null),
					passed: summary?.elementCount ?? (Array.isArray(report.elements) ? report.elements.length : null),
					failed: 0,
					skipped: Array.isArray(report.frames?.skipped) ? report.frames.skipped.length : 0,
				},
				findings,
				evidenceIds: Array.isArray(report.evidenceIds) ? report.evidenceIds : [],
				errors: Array.isArray(report.errors) ? report.errors : (report.criticalFailure ? [String(report.criticalFailure).slice(0, 200)] : []),
				limitations: Array.isArray(report.status?.reasons) ? report.status.reasons.slice(0, 10) : [],
			};
		}
		case 'interaction':
			// #25103 (Phase 2): unified DOM interaction runs. summary counts are
			// the run service's step taxonomy; refused/blocked/unavailable are
			// honest outcomes, not failures of the app under test.
			checks = {
				total: summary.stepsExecuted ?? summary.stepsTotal ?? 0,
				passed: summary.passed ?? 0,
				failed: summary.failed ?? 0,
				skipped: (summary.skipped ?? 0) + (summary.refused ?? 0) + (summary.blocked ?? 0),
				error: summary.error ?? 0,
				unavailable: summary.unavailable ?? 0
			};
			break;
		case 'functional':
			checks = { total: summary.total ?? 0, passed: summary.passed ?? 0, failed: summary.failed ?? 0, skipped: (summary.blocked ?? 0) + (summary.skipped ?? 0) + (summary.inconclusive ?? 0) };
			break;
		case 'dynamic':
			// Phase 09 D: checks carry the taxonomy and lifecycle breakdowns so
			// the report surface shows category counts (14 classes, 8 lifecycle
			// statuses) without a UI redesign.
			checks = {
				total: summary.events ?? 0,
				passed: summary.events ?? 0,
				failed: summary.findings ?? 0,
				skipped: 0,
				classCounts: summary.classCounts ?? {},
				findingLifecycleCounts: summary.findingLifecycleCounts ?? {},
			};
			break;
		case 'runtime':
			// Phase 10: checks carry the lifecycle/confidence/repeat vocabulary
			// breakdowns (additive keys; older reports without them stay valid).
			checks = {
				total: summary.diagnostics ?? 0,
				passed: (summary.diagnostics ?? 0) - (summary.findings ?? 0),
				failed: summary.findings ?? 0,
				skipped: 0,
				requestLifecycleCounts: summary.requestLifecycleCounts ?? {},
				confidenceCounts: {
					high: summary.correlationsHigh ?? 0,
					medium: summary.correlationsMedium ?? 0,
					low: summary.correlationsLow ?? 0,
					uncorrelated: summary.correlationsUncorrelated ?? 0,
				},
				repeats: (summary.repeatedFailures ?? 0) + (summary.repeatedSlow ?? 0),
				// Phase 10 (§15/§14): monitoring-session + repro-step evidence
				// surfaces so report renderers can cite them from real session data.
				monitoringSessionId: report?.monitoringSession?.monitoringSessionId ?? null,
				monitoringStatus: report?.monitoringSession?.status ?? null,
				reproSteps: report?.reproSteps?.length ?? 0,
				// Phase 10 Safari SFN5 (#23333): slow-API band counts, security
				// observation counts, and the Layer-1 monitor coverage — additive
				// keys; older reports without them stay valid.
				slowApiBands: summary?.slowApiBands ?? null,
				securityObservations: summary?.securityObservations ?? 0,
				securitySummary: report?.security?.summary ?? null,
				monitor: report?.monitor ? {
					attached: Boolean(report.monitor.attached),
					drained: Boolean(report.monitor.drained),
					cycles: report.monitor.cycles ?? 0,
					coverage: report.monitor.coverage ?? null,
					limitations: (report.monitor.limitations ?? []).slice(0, 10),
				} : null,
			};
			break;
		case 'layout':
			checks = { total: (summary.properties ?? 0) + (summary.elements ?? 0), passed: (summary.properties ?? 0) + (summary.elements ?? 0), failed: summary.findings ?? 0, skipped: 0 };
			break;
		case 'accessibility':
			checks = { total: (summary.violations ?? 0) + (summary.incomplete ?? 0) + (summary.passes ?? 0) + (summary.custom ?? 0), passed: (summary.passes ?? 0) + (summary.custom ?? 0), failed: (summary.violations ?? 0) + (summary.incomplete ?? 0), skipped: 0 };
			break;
		case 'snapshot':
			checks = { total: null, passed: null, failed: null, skipped: null };
			break;
		default:
			// Unknown module id: honest "not measurable" placeholder — never
			// invented counts. (Phase 13.2 contract.)
			checks = { total: null, passed: null, failed: null, skipped: null };
	}
	return {
		status: report.status ?? 'skipped',
		checks,
		findings,
		evidenceIds: Array.isArray(report.evidenceIds) ? report.evidenceIds : [],
		errors: Array.isArray(report.errors) ? report.errors : (report.error ? [String(report.error).slice(0, 200)] : []),
		limitations: Array.isArray(report.reasons) ? report.reasons.slice(0, 10) : (report.reason ? [String(report.reason).slice(0, 200)] : []),
	};
}

export function attachDomIntelligenceMonitor({ mode, session, runStore, browser, env = process.env, artifactStore = null, signal = null, options = {} } = {}) {
	const completed = new Set(); // module ids already finalized

	const orchestrator = createDomOrchestrator({
		mode,
		env,
		sessionId: session?.id,
		runStore,
		artifactStore,
		signal,
		// REQUIRED PROMPT A §11 (#22953): the user's per-module selection from
		// the launcher (session.domModuleSelection, normalized server-side
		// against the registry ids in qaScopeCatalog.js) reaches the central
		// orchestrator as coverage — unselected modules are never enabled by
		// the selection alone (flags remain authoritative for opt-in).
		coverage: options.domModuleCoverage ?? null,
	});

	if (!orchestrator.enabled) return null;

	const state = { initialized: false, finished: false };

	async function init() {
		if (state.initialized) return;
		await orchestrator.init();
		orchestrator.attachBrowser(browser);
		// Phase 02 (#22409): surface the standardized connection result (engine,
		// method, status, capabilities) into the orchestrator's context summary
		// so every module sees the same honest connection facts.
		try {
			if (typeof browser?.connectionInfo === 'function') {
				orchestrator.setConnectionInfo?.(browser.connectionInfo());
			}
		} catch { /* connection info is diagnostic; never fatal */ }
		state.initialized = true;
	}

	/** The engine registers an existing phase bridge (snapshot) for tracking. */
	function moduleHook(moduleId, bridge) {
		if (!state.initialized) return { ok: false, error: 'not initialized' };
		return orchestrator.moduleHook(moduleId, bridge);
	}

	/**
	 * Called by the engine after any existing phase cycle produced a report.
	 * Translates the phase report into the canonical module outcome.
	 */
	async function phaseCompleted(moduleId, report) {
		if (!state.initialized || state.finished || completed.has(moduleId)) return null;
		if (!orchestrator.config.modules.some(m => m.id === moduleId && m.enabled)) return null;
		completed.add(moduleId);
		const result = await orchestrator.moduleCompleted(moduleId, moduleOutcomeFromReport(moduleId, report));
		// Phase 13.2: every module terminal state streams immediately — the
		// per-module status summary rides the EXISTING runStore.commit
		// channel (same 'hybrid.state' event the engine checkpoints use),
		// so the live SSE workspace renders module progress without waiting
		// for a stage checkpoint. The committed projection is the module
		// summary itself (publicQaState may return undefined for a session
		// whose hybrid state version does not match — never a blocker for
		// live status). Best-effort: never blocks the run, never throws.
		try {
			if (session && typeof runStore?.commit === 'function') {
				const summary = orchestrator.summary?.() ?? null;
				if (summary?.initialized) {
					session.domIntelligence = session.domIntelligence ?? {};
					session.domIntelligence.modules = (summary.modules ?? []).map(m => ({
						id: m.id,
						status: m.status,
						reason: m.reason ?? null
					}));
					session.domIntelligence.liveModulesAt = Date.now();
					await runStore.commit(session, 'hybrid.state', {
						domIntelligence: session.domIntelligence
					}).catch(() => {});
				}
			}
		} catch { /* live module status is best-effort only */ }
		return result;
	}

	function generationAdvanced() {
		if (!state.initialized) return;
		orchestrator.generationAdvanced();
	}

	function eventSubscribe(handler) {
		return orchestrator.eventSubscribe(handler);
	}

	function summary() {
		return orchestrator.summary();
	}

	/** Stashes the aggregate on the session for the report section + bugDetection. */
	async function finish({ cancelled = false } = {}) {
		if (!state.initialized || state.finished) return null;
		state.finished = true;
		try {
			const result = await orchestrator.finish({ cancelled });
			if (result?.aggregate) {
				session.domIntelligence = {
					version: DOM_INTELLIGENCE_BRIDGE_VERSION,
					status: result.status,
					executionId: result.executionId,
					modules: (result.aggregate.modules ?? []).map(m => ({
						id: m.moduleId,
						status: m.status,
						checks: (m.totalChecks || m.passedChecks || m.failedChecks)
							? {
								total: m.totalChecks, passed: m.passedChecks, failed: m.failedChecks, skipped: m.skippedChecks,
								// Phase 10: pass the additive vocabulary counts
								// (confidenceCounts, requestLifecycleCounts,
								// repeats, classCounts, lifecycleCounts, …)
								// through to report renderers.
								...(m.vocabulary ?? {}),
							}
							: null,
						findings: (m.findings ?? []).length,
						reason: m.limitations?.[0] ?? (m.errors?.[0] ? (m.errors[0].message ?? String(m.errors[0])) : null),
					})),
					findings: result.aggregate.findings
						? { total: result.aggregate.findings.total ?? 0, occurrences: result.aggregate.findings.occurrences, duplicatesMerged: result.aggregate.findings.duplicatesMerged, bySeverity: result.aggregate.findings.bySeverity }
						: { total: 0 },
					evidence: (result.aggregate.evidenceIds ?? []).slice(0, 60),
					performance: result.performance ?? null,
					capabilities: null,
				};
			}
			return result;
		} catch (error) {
			// Never break the run: honest failure recorded on the session.
			session.domIntelligence = {
				version: DOM_INTELLIGENCE_BRIDGE_VERSION,
				status: 'failed',
				modules: [],
				findings: { total: 0 },
				evidence: [],
				performance: null,
				error: String(error?.message ?? error).slice(0, 200),
			};
			return null;
		}
	}

	return {
		version: DOM_INTELLIGENCE_BRIDGE_VERSION,
		enabled: true,
		orchestrator,
		init,
		moduleHook,
		phaseCompleted,
		generationAdvanced,
		eventSubscribe,
		summary,
		finish,
		/**
		 * Prompt A O2 (#23622): the engine-facing WAVE DISPATCHER.
		 *
		 * Engines call dispatchWave(waveIndex, fn) to execute a planned
		 * wave through the central controller — the orchestrator owns
		 * ORDER, CONCURRENCY, timeouts and status recording; the engine's
		 * fn(moduleId) runs the phase bridge work. This is the production
		 * caller for executeWave that was missing (audit finding).
		 * Returns null when the orchestrator is disabled (no-op honesty).
		 */
		dispatchWave(waveIndex, fn) {
			if (!state.initialized || state.finished || !orchestrator.enabled) return Promise.resolve(null);
			return orchestrator.executeWave(waveIndex, fn);
		},
		/**
		 * Prompt A O2: shared-data passthrough — one DOM extraction per
		 * kind per generation, shared across modules (engines/bridges
		 * produce, consumers acquire).
		 */
		sharedData(kind, producer) {
			if (!state.initialized || !orchestrator.enabled) return Promise.resolve().then(() => producer());
			return orchestrator.sharedData(kind, producer);
		},
	};
}
