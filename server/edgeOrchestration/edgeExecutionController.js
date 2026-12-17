/**
 * Edge central execution controller (PROMPT A §4, ticket #24972).
 *
 * The 19-responsibility controller wired to the O2 registry/planner and the
 * O3 shared session + page lock. Module execution flows through
 * buildModuleInput → adapter (real implementation) → validateModuleOutput;
 * a module result is only recorded after its contract validates.
 *
 * Execution states: Created → Validating → Initializing Browser →
 * Planning Execution → Running Modules → (Correlating → Consolidating →) →
 * Completed / Failed / Cancelled (partial results always preserved).
 */
import { newExecutionId } from './edgeSession.js';
import { planEdgeExecution, resolveFailureImpact } from './edgePlanner.js';
import { buildEdgeModuleRegistry } from './edgeModuleRegistry.js';
import { buildModuleInput, validateModuleOutput } from './edgeContracts.js';
import { createEdgeModuleAdapters, runWithLockPolicy } from './edgeModuleAdapters.js';

export const EDGE_CONTROLLER_VERSION = '1.0.0';

/**
 * F-01 (PROMPT C · C4) — normalize the module-selection contract.
 *
 * The HTTP API accepts `modules` (edgeOrchestrationRoutes §12, the O6
 * service drive()/rerunModule()/retryFailed() paths pass `modules`), while
 * this controller historically read only `moduleIds`. Accept BOTH names:
 *   - moduleIds === modules (same value)            → that selection
 *   - only one of the two present                    → that selection
 *   - both present but DIFFERENT non-null values     → hard error (never
 *     guess which caller meant — a silent mismatch is exactly the F-01
 *     failure mode this normalizes away)
 * Selections must be arrays of strings; anything else is rejected.
 */
export function normalizeModuleSelection(moduleIds, modules) {
	const hasIds = moduleIds !== null && moduleIds !== undefined;
	const hasMods = modules !== null && modules !== undefined;
	if (hasIds && hasMods) {
		if (!Array.isArray(moduleIds) || !Array.isArray(modules)) {
			return new Error('create: moduleIds and modules must both be arrays of module ids');
		}
		if (moduleIds.length !== modules.length || moduleIds.some((m, i) => m !== modules[i])) {
			return new Error(`create: conflicting module selections — moduleIds=[${moduleIds.join(',')}] vs modules=[${modules.join(',')}]`);
		}
		return moduleIds;
	}
	const value = hasIds ? moduleIds : hasMods ? modules : null;
	if (value === null) return null;
	if (!Array.isArray(value) || value.some(m => typeof m !== 'string' || !m)) {
		return new Error('create: module selection must be an array of module ids');
	}
	return value;
}

export const EXECUTION_STATES = Object.freeze([
	'Created', 'Validating', 'Initializing Browser', 'Planning Execution',
	'Running Modules', 'Correlating', 'Consolidating', 'Reporting',
	'Completed', 'Failed', 'Cancelled',
]);

export function createEdgeExecutionController(options = {}) {
	const log = options.log ?? (() => {});
	const sessionManager = options.sessionManager; // createEdgeSessionManager(...)
	const registryEnv = options.registryEnv ?? process.env;
	const adapters = options.adapters ?? createEdgeModuleAdapters({ services: options.moduleServices ?? {}, env: registryEnv });
	const retryPolicy = options.retryPolicy ?? { maxRetries: 1, backoffMs: 50 };
	const clock = options.clock ?? Date.now;

	const executions = new Map(); // executionId -> execution record
	const activeByRun = new Map(); // runId -> executionId (controller-level duplicate guard)

	function setState(execution, state, note) {
		execution.state = state;
		execution.stateHistory.push({ state, at: new Date().toISOString(), note: note ?? null });
		execution.progress = realProgress(execution);
		log({ event: 'edge-execution-state', executionId: execution.id, runId: execution.runId, state, note: note ?? null });
	}

	/** Measurable progress only: completed module count vs planned — never an invented percentage. */
	function realProgress(execution) {
		const planned = execution.plan?.willExecute?.length ?? 0;
		const done = Object.values(execution.moduleResults).length;
		if (planned === 0) return { completedModules: 0, plannedModules: 0, note: 'no modules planned' };
		return { completedModules: done, plannedModules: planned };
	}

	async function runModuleWithRetry(execution, moduleId, input) {
		let attempt = 0;
		for (;;) {
			try {
				const raw = await runWithLockPolicy(moduleId, input, adapters.get(moduleId));
				const validated = validateModuleOutput(moduleId, {
					...raw,
					executionMode: raw.executionMode ?? input.executionMode ?? 'sequential',
				}, {
					executionId: execution.id,
					runId: execution.runId,
					evidence: input.sharedEvidenceRefs ?? [],
					dependencyStatuses: Object.fromEntries(
						Object.entries(execution.moduleResults).map(([k, v]) => [k, v.normalized?.status ?? v.status]),
					),
				});
				// Keep the validated contract AND the raw module output (the raw
				// fields feed the report's provenance digest; validated stays
				// the contract-enforced view).
				execution.moduleResults[moduleId] = Object.assign(Object.create(null), validated, { raw });
				return validated;
			} catch (error) {
				// Transient-only retry (§10): contract violations and thrown
				// adapters are retried up to policy, with backoff.
				if (attempt < retryPolicy.maxRetries) {
					attempt += 1;
					log({ event: 'edge-module-retry', executionId: execution.id, moduleId, attempt, error: String(error?.message ?? error) });
					await new Promise(r => setTimeout(r, retryPolicy.backoffMs * attempt));
					continue;
				}
				const failure = {
					valid: false,
					moduleId,
					status: 'Errored',
					normalized: {
						moduleId,
						status: 'Errored',
						startedAt: new Date().toISOString(),
						completedAt: new Date().toISOString(),
						errors: [String(error?.message ?? error)],
						summary: `module ${moduleId} failed after ${attempt + 1} attempts`,
					},
				};
				execution.moduleResults[moduleId] = failure;
				return failure;
			}
		}
	}

	return {
		version: EDGE_CONTROLLER_VERSION,

		/** 1–5: validate request, resolve modules, create plan. */
		async create(request) {
			const {
				runId, sessionId, projectId, targetUrl, moduleIds = null, modules = null,
				sessionConfig = {}, permissions = {}, env = registryEnv,
			} = request ?? {};
			if (!runId) throw new Error('create: runId required');
			if (!targetUrl) throw new Error('create: targetUrl required');
			// F-01 (PROMPT C · C4): callers pass `modules` (the HTTP API surface
			// documented in edgeOrchestrationRoutes and used by the O6 service
			// drive/rerun/retry paths) while this controller read only
			// `moduleIds`. A silent field-name mismatch made user module
			// selection fall back to "plan everything" — the first deviation
			// point probed live in the C1 failure inventory. Normalize BOTH
			// field names; reject conflicting values rather than guess.
			const selected = normalizeModuleSelection(moduleIds, modules);
			if (selected instanceof Error) throw selected;
			const id = newExecutionId();
			const execution = {
				id, runId, sessionId, projectId, targetUrl,
				requestedModuleIds: selected,
				permissions, sessionConfig,
				state: 'Created', stateHistory: [], moduleResults: {},
				plan: null, session: null, report: null, error: null,
				cancellation: { cancelled: false },
				createdAt: new Date().toISOString(),
			};
			executions.set(id, execution);
			setState(execution, 'Created', 'request received');

			try {
				setState(execution, 'Validating', 'browser/project/permissions');
				// Controller-level duplicate guard: an execution that has not
				// finished blocks a new one for the same run.
				const active = activeByRun.get(runId);
				if (active && active !== id) {
					const activeExec = executions.get(active);
					if (activeExec && !['Completed', 'Failed', 'Cancelled'].includes(activeExec.state)) {
						throw Object.assign(new Error(`an orchestrated Edge execution is already active for run ${runId} (execution ${active})`), { code: 'DUPLICATE_EXECUTION' });
					}
				}
				activeByRun.set(runId, id);
				if (sessionManager.activeExecutionFor?.(runId)) {
					const active = sessionManager.activeExecutionFor(runId);
					if (active && active !== id) {
						throw Object.assign(new Error(`an orchestrated Edge execution is already active for run ${runId} (execution ${active})`), { code: 'DUPLICATE_EXECUTION' });
					}
				}

				setState(execution, 'Planning Execution', 'dependency-aware plan');
				const registry = buildEdgeModuleRegistry(env);
				const isEnabled = (moduleId) => registry.modules.find(m => m.moduleId === moduleId)?.enabled !== false;
				execution.plan = planEdgeExecution({ selected: selected ?? undefined, isEnabled });
				execution.sessionConfig = sessionConfig;
				return id;
			} catch (error) {
				execution.error = String(error?.message ?? error);
				setState(execution, 'Failed', 'validation');
				throw error;
			}
		},

		getState(id) {
			const e = executions.get(id);
			if (!e) return null;
			return {
				executionId: e.id, runId: e.runId, state: e.state,
				stateHistory: e.stateHistory.slice(),
				progress: e.progress ?? null,
				plan: e.plan ? { willExecute: [...e.plan.willExecute], blocked: [...e.plan.blocked] } : null,
				moduleResults: Object.fromEntries(Object.entries(e.moduleResults).map(([k, v]) => [k, v.normalized?.status ?? v.status])),
				report: e.report,
				error: e.error,
			};
		},

		cancel(id) {
			const e = executions.get(id);
			if (!e) throw new Error(`cancel: unknown execution ${id}`);
			e.cancellation.cancelled = true;
			if (!['Completed', 'Failed', 'Cancelled'].includes(e.state)) setState(e, 'Cancelled', 'cancel requested');
			return { executionId: id, cancelled: true };
		},

		/** 6–17: run the planned waves on the shared session. */
		async run(id) {
			const e = executions.get(id);
			if (!e) throw new Error(`run: unknown execution ${id}`);
			if (e.session) throw new Error(`run: execution ${id} already ran`);

			try {
				setState(e, 'Initializing Browser', 'launching the single shared branded Edge');
				e.session = await sessionManager.launch(e.id, {
					runId: e.runId, sessionId: e.sessionId, projectId: e.projectId,
					targetUrl: e.targetUrl, ...e.sessionConfig,
				});
				if (e.cancellation.cancelled) throw Object.assign(new Error('cancelled before browser init completed'), { code: 'CANCELLED' });

				setState(e, 'Running Modules', `waves: ${e.plan.waves.length}`);
				const dependencyOutputs = {};
				/** §5.4 gate: modules whose required dep already failed are Blocked BEFORE running. */
				const preBlocked = new Map();
				function refreshPreBlocked() {
					for (const [id, v] of Object.entries(e.moduleResults)) {
						const st = v.normalized?.status ?? v.status;
						if (['Failed', 'Errored', 'Timed Out'].includes(st)) {
							const impact = resolveFailureImpact(id);
							for (const b of impact.blocked) {
								if (e.plan.willExecute.includes(b.moduleId) && !e.moduleResults[b.moduleId] && !preBlocked.has(b.moduleId)) {
									preBlocked.set(b.moduleId, b.reason);
								}
							}
						}
					}
				}
				for (const wave of e.plan.waves) {
					if (e.cancellation.cancelled) break;
					refreshPreBlocked();
					const runnable = wave.moduleIds.filter(mid => !preBlocked.has(mid));
					for (const mid of wave.moduleIds.filter(m => preBlocked.has(m))) {
						if (!e.moduleResults[mid]) {
							e.moduleResults[mid] = {
								moduleId: mid,
								normalized: {
									moduleId: mid, status: 'Blocked',
									startedAt: new Date().toISOString(), completedAt: new Date().toISOString(),
									blockedChecks: [preBlocked.get(mid)], summary: preBlocked.get(mid),
								},
							};
						}
					}
					if (!runnable.length) continue;
					if (wave.mode === 'concurrent') {
						const outs = await Promise.all(runnable.map(mid => (async () => {
							const input = buildModuleInput({
								executionId: e.id, runId: e.runId, projectId: e.projectId,
								targetUrl: e.targetUrl,
								browserSessionId: e.session.sessionId,
								sharedBrowser: e.session,
								browser: { engineId: 'edge', channel: e.session.channel, version: e.session.browserVersion },
								evidence: [],
								cancellation: e.cancellation,
								dependencyOutputs,
								moduleConfig: e.sessionConfig.moduleConfig,
							}, getEdgeModuleRowSafe(mid));
							return runModuleWithRetry(e, mid, { ...input, executionMode: 'safe-parallel' });
						})()));
						for (let i = 0; i < runnable.length; i++) dependencyOutputs[runnable[i]] = outs[i].normalized ?? outs[i];
					} else {
						for (const mid of runnable) {
							if (e.cancellation.cancelled) break;
							const input = buildModuleInput({
								executionId: e.id, runId: e.runId, projectId: e.projectId,
								targetUrl: e.targetUrl,
								browserSessionId: e.session.sessionId,
								sharedBrowser: e.session,
								browser: { engineId: 'edge', channel: e.session.channel, version: e.session.browserVersion },
								evidence: [],
								cancellation: e.cancellation,
								dependencyOutputs,
								moduleConfig: e.sessionConfig.moduleConfig,
							}, getEdgeModuleRowSafe(mid));
							const out = await runModuleWithRetry(e, mid, { ...input, executionMode: 'sequential' });
							dependencyOutputs[mid] = out.normalized ?? out;
						}
					}
				}

				setState(e, 'Consolidating', 'partial results preserved');
				const finalState = e.cancellation.cancelled ? 'Cancelled'
					: (Object.values(e.moduleResults).every(v => !v.normalized && !v.status) && !Object.keys(e.moduleResults).length ? 'Failed' : 'Completed');
				setState(e, 'Reporting', 'final report');
				e.state = finalState;
				e.stateHistory.push({ state: finalState, at: new Date().toISOString(), note: 'all planned work settled' });
			} catch (error) {
				e.error = String(error?.message ?? error);
				setState(e, error?.code === 'CANCELLED' ? 'Cancelled' : 'Failed', String(error?.message ?? error));
				// Fatal failures (engine unavailable, cancelled before init, internal
				// errors) REJECT honestly — the state and partial report remain
				// retrievable via getState(id). Module-level failures never land here.
				throw error;
			} finally {
				// 17: cleanup — single owner closes the shared session; failures recorded never silent.
				if (e.session) {
					const closeResult = await e.session.close(e.id).catch(err => ({ closed: false, error: String(err?.message ?? err) }));
					if (closeResult && closeResult.closed === false) {
						log({ event: 'edge-execution-cleanup-failed', executionId: e.id, runId: e.runId, error: closeResult.error });
						e.cleanupError = closeResult.error;
					}
				}
				// Report is (re)built AFTER cleanup so cleanupError is included.
				e.report = buildExecutionReport(e);
			}
			return e.report;
		},
	};
}

function getEdgeModuleRowSafe(id) {
	// Import cycle guard: registry import is static at top; this helper exists
	// so the controller code above reads linearly.
	return MODULE_ROWS_CACHE.find(m => m.id === id) ?? null;
}
import { EDGE_MODULE_ROWS as MODULE_ROWS_CACHE } from './edgeModuleRegistry.js';

/** Consolidated execution report (partial results always included). */
function buildExecutionReport(execution) {
	const results = Object.entries(execution.moduleResults).map(([id, v]) => ({
		moduleId: id,
		status: v.normalized?.status ?? v.status ?? 'Never Ran',
		summary: v.normalized?.summary ?? null,
		// PROMPT C · C4 (#25049): bounded provenance digest per module — the
		// report previously projected ONLY status+summary, which made it
		// impossible to verify real-Edge execution from the report surface
		// (the browser facts lived in the internal record only). This digest
		// carries the launch/provenance facts (bounded, serializable, honest)
		// so reports remain auditable. Diagnostics stay in the internal record.
		provenance: provenanceDigestOf(v),
		// O8 (#24977): the module's real (validated) output — the consolidated
		// report derives evidence refs, findings/generated counts and the
		// correlation inputs from it. Bounded by the contract validator; the
		// consolidated report bounds rows again per section.
		normalized: v.normalized ?? null,
		// O8: bounded real counts extracted from the module's raw output
		// (the contract's normalized view does not carry the embedded phase
		// reports; these numbers are what the consolidated report's metrics
		// read — counts only, never invented).
		counts: moduleCountsOf(v),
	}));
	const anyFailed = results.some(r => ['Failed', 'Errored', 'Timed Out'].includes(r.status));
	const anyHardFailure = execution.error && !execution.cancellation.cancelled;
	return Object.freeze({
		executionId: execution.id,
		runId: execution.runId,
		finalState: execution.state,
		startedAt: execution.createdAt,
		generatedAt: new Date().toISOString(),
		moduleResults: results,
		overall: execution.cancellation.cancelled ? 'Cancelled' : (anyHardFailure || (anyFailed && !results.length) ? 'Failed' : 'Completed'),
		error: execution.error,
		cleanupError: execution.cleanupError ?? null,
		stateHistory: execution.stateHistory.slice(),
	});
}

/**
 * Bounded provenance digest for one module result — only real facts the
 * module output actually carried (browser identity/version/strategy,
 * capability summary, session facts). Nothing is invented; absent fields
 * are omitted, never defaulted to a fabricated value. String values are
 * length-bounded so a hostile/verbose module output cannot bloat the report.
 */
/**
 * O8: bounded real counts from a module's raw output — findings from the
 * embedded phase reports, evidence refs, generated/executed test counts.
 * Counts only; absent fields stay undefined (never faked).
 */
function moduleCountsOf(v) {
	const raw = v?.raw ?? null;
	if (!raw || typeof raw !== 'object') return null;
	const findings = [
		raw.phase5?.layout?.findings?.length,
		raw.phase6?.layout?.findings?.length,
		raw.phase7?.findings?.length,
		raw.phase8?.summary?.findings,
		raw.inspection?.phase5?.layout?.findings?.length,
		raw.inspection?.phase6?.layout?.findings?.length,
		raw.inspection?.phase7?.findings?.length,
		raw.inspection?.phase8?.summary?.findings,
		raw.findingsCount,
	].filter(x => typeof x === 'number' && x > 0);
	const evidenceRefs = raw.evidenceIds ?? raw.evidenceRefs ?? raw.inspection?.evidenceIds ?? raw.inspection?.evidenceRefs ?? null;
	const generated = raw.generated ?? raw.staged ?? raw.inspection?.generated ?? raw.inspection?.staged ?? null;
	const executed = raw.executed ?? raw.inspection?.executed ?? null;
	const out = {};
	const inspected = raw.inspection?.counts?.inspected ?? raw.phase4?.hierarchy?.counts?.inspected ?? raw.counts?.inspected ?? null;
	if (typeof inspected === 'number' && inspected > 0) out.inspected = inspected;
	if (findings.length) out.findings = Math.max(...findings);
	if (Array.isArray(evidenceRefs) && evidenceRefs.length) out.evidence = evidenceRefs.length;
	if (typeof generated === 'number') out.generated = generated;
	if (typeof executed === 'number') out.executed = executed;
	return Object.keys(out).length ? Object.freeze(out) : null;
}

function provenanceDigestOf(v) {
	const raw = v?.raw ?? v;
	const clipDigest = (value, max = 160) => (typeof value === 'string' ? value.slice(0, max) : (value ?? null));
	const browser = raw?.browser && typeof raw.browser === 'object'
		? { name: clipDigest(raw.browser.name), version: clipDigest(raw.browser.version, 40), strategy: clipDigest(raw.browser.strategy, 60), executablePath: clipDigest(raw.browser.executablePath) }
		: null;
	const capabilityDetection = raw?.capabilityDetection && typeof raw.capabilityDetection === 'object'
		? { overallStatus: clipDigest(raw.capabilityDetection.overallStatus, 40), summary: clipDigest(raw.capabilityDetection.summary) }
		: null;
	const sessionFacts = raw?.sessionFacts && typeof raw.sessionFacts === 'object'
		? { browserName: clipDigest(raw.sessionFacts.browserName), browserVersion: clipDigest(raw.sessionFacts.browserVersion, 40), engineId: clipDigest(raw.sessionFacts.engineId, 40), channel: clipDigest(raw.sessionFacts.channel, 40), health: clipDigest(raw.sessionFacts.health, 40) }
		: null;
	const digest = { browser, capabilityDetection, sessionFacts };
	return (browser || capabilityDetection || sessionFacts) ? digest : null;
}
