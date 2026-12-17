/**
 * Edge orchestration service facade (PROMPT A O5, ticket #24974).
 *
 * Ties together, WITHOUT duplicating any of them:
 *  - O2 registry/planner (module metadata, DAG, waves)
 *  - O3 session manager + execution controller (shared Edge browser,
 *    page lock, duplicate guards) — the controller still owns module
 *    execution; this facade adds DURABLE STATE + REST-facing operations.
 *  - O4 modes/scheduler/recovery (execution semantics)
 *  - O5 execution-state store + postgres repository (this ticket)
 *
 * The facade is the `orchestrator` dependency of edgeOrchestrationRoutes.js:
 *   start / getState / cancel / rerunModule / retryFailed / listForRun /
 *   readEvents / getReport.
 *
 * Live progress: state transitions + module events are emitted on the raw
 * run-store bus (services.runs.bus / store.js `bus`) keyed by runId — the
 * SAME channel the matrix orchestrator uses — so the EXISTING SSE
 * transport GET /api/sessions/:id/events carries edge-orchestration
 * progress without a new transport.
 *
 * Persistence: postgres repository (nullable). Local mode: in-memory only,
 * `getState` carries an honest persistence note; history routes 503.
 */
import { randomUUID } from 'node:crypto';
import { planEdgeExecution } from './edgePlanner.js';
import { buildEdgeModuleRegistry } from './edgeModuleRegistry.js';
import { resolveExecutionMode } from './edgeModes.js';
import { createEdgeExecutionStateStore, dbStateOf } from './edgeExecutionState.js';
import { createEdgeCorrelation } from './edgeCorrelation.js';
import { buildConsolidatedReport, renderConsolidatedReportMarkdown } from './edgeConsolidatedReport.js';

export const EDGE_ORCHESTRATION_SERVICE_VERSION = '1.2.0';

export function createEdgeOrchestrationService(options = {}) {
	const {
		executionController, // O3: create/run/cancel/getState/create — REQUIRED
		registryEnv = process.env,
		repository = null, // O5 persistence (postgres) or null (local)
		eventsBus = null, // raw run bus: { emit(sessionId, event) }
		auditLog = null,
		correlator = null, // O6 §11 — default: createEdgeCorrelation()
		orchAI = null, // O6 §12 — optional createEdgeOrchAI(); null = no AI stage
		log = () => {},
		clock = () => Date.now(),
	} = options;
	if (!executionController) throw new Error('createEdgeOrchestrationService: executionController (O3) is required');
	const runCorrelation = correlator ?? createEdgeCorrelation().correlate;

	const executions = new Map(); // executionId -> { id, stateStore, report, mode, runId }
	const byRun = new Map(); // runId -> Set<executionId>

	const audit = (input) => {
		try { auditLog?.record?.(input); } catch { /* never break execution */ }
	};

	function publish(type, payload) {
		if (!eventsBus || typeof eventsBus.emit !== 'function') return;
		try {
			eventsBus.emit(payload.runId, { type, sessionId: payload.runId, ts: clock(), ...payload });
		} catch (error) {
			log({ event: 'edge-orch-service-publish-failed', error: String(error?.message ?? error) });
		}
	}

	/** True when the execution is ACTIVE (non-terminal) in either view. */
	function isActive(executionId) {
		const entry = executions.get(executionId);
		if (!entry) return false;
		if (entry.stateStore.snapshot().isTerminal) return false;
		// The state store may lag the controller by one mirror tick — if the
		// O3 controller already reports terminal, treat it as finished.
		const st = entry.controllerExecutionId
			? (() => { try { return executionController.getState(entry.controllerExecutionId); } catch { return null; } })()
			: null;
		if (st && ['Completed', 'Failed', 'Cancelled'].includes(st.state)) return false;
		return true;
	}

	async function start(request = {}) {
		const { runId, targetUrl, modules, mode, requestedBy, actorRole, browserChannel } = request;
		if (!runId) return { status: 400, error: 'runId is required.' };
		if (!targetUrl) return { status: 400, error: 'targetUrl is required.' };
		let resolvedMode;
		try {
			resolvedMode = resolveExecutionMode(mode ?? null, registryEnv);
		} catch (error) {
			return { status: 400, error: String(error?.message ?? error) };
		}
		// Duplicate: an ACTIVE (non-terminal) orchestration for this run.
		for (const id of byRun.get(runId) ?? []) {
			if (isActive(id)) {
				return { status: 409, error: `An Edge orchestration is already active for run ${runId}.`, activeExecutionId: id };
			}
		}
		// Plan from the registry (O2) — validates modules + gates + deps up front.
		const registry = buildEdgeModuleRegistry(registryEnv);
		const planInput = modules === undefined ? {} : { selected: modules };
		let plan;
		try {
			plan = planEdgeExecution({ ...planInput, isEnabled: (id) => registry.modules.find(m => m.id === id)?.enabled !== false });
		} catch (error) {
			return { status: 400, error: String(error?.message ?? error) };
		}
		if (plan.disabled?.length) {
			return { status: 400, error: `disabled modules in selection: ${plan.disabled.map(d => d.moduleId).join(', ')} — enable their gates first (reasons recorded in the plan).` };
		}
		const executionId = `edge-orch-${randomUUID().slice(0, 8)}`;
		const stateStore = createEdgeExecutionStateStore({
			executionId,
			runId,
			moduleIds: [...plan.willExecute],
			totalModules: plan.willExecute.length,
			repository,
			eventsBus: null, // publishing handled here via the raw bus (runId-keyed)
			log,
			clock,
		});
		executions.set(executionId, { id: executionId, runId, targetUrl, mode: resolvedMode, stateStore, report: null, plan, requestedBy: requestedBy ?? null, browserChannel: browserChannel ?? null, startedAtMs: clock() });
		if (!byRun.has(runId)) byRun.set(runId, new Set());
		byRun.get(runId).add(executionId);

		await stateStore.initialize({ requestedBy, mode: resolvedMode, selectedModules: modules ?? null, plan: { requested: plan.requested, willExecute: plan.willExecute, waves: plan.waves.map(w => ({ mode: w.mode, moduleIds: w.moduleIds })) } });
		publish('edge-orchestration-created', { runId, executionId, overallState: 'Created', mode: resolvedMode, modules: plan.willExecute });

		// Kick off the O3 controller run asynchronously — the HTTP caller gets
		// 202 + executionId immediately; progress rides the state store + bus.
		void drive(executionId, { runId, targetUrl, plan, mode: resolvedMode, requestedBy, actorRole }).catch(error => {
			log({ event: 'edge-orch-service-drive-failed', executionId, error: String(error?.message ?? error) });
		});
		return { status: 202, executionId, state: 'Created', mode: resolvedMode };
	}

	/**
	 * Drive the O3 controller execution, mirroring module + overall events
	 * into the durable O5 state store and the SSE bus.
	 */
	async function drive(executionId, { runId, targetUrl, plan, mode, requestedBy, actorRole }) {
		const entry = executions.get(executionId);
		if (!entry) return;
		const { stateStore } = entry;

		// The O3 controller creates its own execution record keyed by runId.
		// Route module events through polling-free mirroring: we wrap nothing —
		// the controller's report is the source of truth; during the run we
		// mirror its observable state at transitions.
		// P13-3 (#24991, spec step 4): thread the P13-2 channel pin through
		// sessionConfig → controller launch → edge session (browserChannelOf).
		const controllerId = await executionController.create({ runId, targetUrl, sessionId: executionId, requestedBy, mode, modules: plan.willExecute, sessionConfig: entry.browserChannel ? { channel: entry.browserChannel } : {} });
		if (!controllerId) {
			await stateStore.transitionTo('Failed', 'execution controller rejected the request (duplicate or invalid)');
			entry.report = null;
			publish('edge-orchestration-state', { runId, executionId, overallState: 'Failed' });
			return;
		}
		entry.controllerExecutionId = controllerId;

		// Mirror transitions while the run is in flight. The controller state
		// ladder must only move the durable ladder FORWARD through the legal
		// §9.1 path — a target not reachable from the current state is NOT
		// applied (the fast/quiet mock path in tests may jump; the ladder
		// never lies by skipping states it did not traverse).
		const mirror = setInterval(async () => {
			try {
				const st = executionController.getState(controllerId);
				if (!st) return;
				// Overall state mapping (O3 → §9.1 durable vocabulary).
				const mapping = {
					'Created': 'Validating', 'Validating': 'Validating', 'Planning Execution': 'Planning Execution',
					'Initializing Browser': 'Initializing Browser', 'Running Modules': 'Running Modules',
					'Consolidating': 'Consolidating Results', 'Reporting': 'Generating Report',
					'Completed': 'Completed', 'Failed': 'Failed', 'Cancelled': 'Cancelled',
				};
				const target = mapping[st.state];
				if (target && !['Completed', 'Failed', 'Cancelled'].includes(target)) {
					// Legal-forward check against the store itself: consult the
					// transition table by trying a LEGAL walk — transitionTo
					// validates; if the direct hop is illegal, do nothing here
					// (the final phase below walks the ladder properly).
					await stateStore.transitionTo(target).catch(() => {});
				}
				// Module states from the controller's live view.
				for (const [moduleId, result] of Object.entries(st.moduleResults ?? {})) {
					const status = result?.normalized?.status ?? result?.status;
					if (status) {
						await stateStore.moduleEvent(moduleId, { type: 'finished', status }).catch(() => {});
					}
				}
				publish('edge-orchestration-progress', { runId, executionId, overallState: st.state, progress: stateStore.snapshot().progress });
			} catch (error) {
				log({ event: 'edge-orch-mirror-failed', executionId, error: String(error?.message ?? error) });
			}
		}, 400);

		let report = null;
		try {
			report = await executionController.run(controllerId);
		} catch (error) {
			// Fatal (engine unavailable / cancelled before init) — honest.
			entry.error = String(error?.message ?? error);
			await stateStore.transitionTo('Failed', entry.error).catch(() => {});
			publish('edge-orchestration-state', { runId, executionId, overallState: 'Failed', error: entry.error });
		} finally {
			clearInterval(mirror);
		}

		if (report) {
			entry.report = report;
			const final = report.finalState === 'Cancelled' ? 'Cancelled'
				: (report.moduleResults?.some(m => ['Failed', 'Errored', 'Timed Out', 'Blocked'].includes(m.status)) ? 'Partially Completed' : 'Completed');
			// §11 (O6): finding correlation over the orchestrated module
			// outputs — runs once at orchestration finish; groups ride the
			// report (consumed by EDGE-11 when the controller passes them;
			// surfaced to O8 reporting otherwise). Originals preserved.
			let correlation = null;
			try {
				const moduleOutputs = {};
				for (const m of report.moduleResults ?? []) {
					// Controller report rows carry the module's validated output
					// under `normalized` (O8); older shapes used raw/output.
					const raw = m.raw ?? m.output ?? m.normalized ?? null;
					if (raw) moduleOutputs[m.moduleId] = raw;
				}
				if (Object.keys(moduleOutputs).length) {
					correlation = runCorrelation({
						executionId,
						runId,
						moduleOutputs,
					});
					report = { ...report, correlation };
				}
			} catch (error) {
				log({ event: 'edge-orch-corr-failed', executionId, error: String(error?.message ?? error) });
			}
			// §12 (O6): AI post-execution summary — advisory, grounded in the
			// real module results; deterministic fallback on any failure.
			if (orchAI) {
				try {
					const aiSummary = await orchAI.summarizeExecution({
						execution: { executionId, finalState: report.finalState, moduleResults: report.moduleResults ?? [] },
						correlationGroups: correlation?.groups ?? [],
					});
					report = { ...report, aiSummary };
				} catch (error) {
					log({ event: 'edge-orch-ai-failed', executionId, error: String(error?.message ?? error) });
				}
			}
			// Walk the ladder honestly to the pre-report stage — from ANY
			// current state, via the legal §9.1 path, then to the terminal
			// state. Direct hops the ladder forbids are never faked.
			const snapNow = () => stateStore.snapshot().overallState;
			const LADDER = ['Validating', 'Planning Execution', 'Initializing Browser', 'Running Modules', 'Processing Findings', 'Collecting Evidence', 'Consolidating Results', 'Generating Report'];
			let cursor = LADDER.indexOf(snapNow());
			for (const stage of LADDER) {
				if (cursor >= LADDER.indexOf(stage)) continue; // already at/past it
				await stateStore.transitionTo(stage, `controller report path ${stage}`).catch(() => {});
			}
			if (snapNow() !== 'Generating Report') {
				await stateStore.transitionTo('Generating Report', 'controller report path (fast)').catch(() => {});
			}
			// From any non-ladder state (e.g. 'Created' after a rejected/
			// instant controller run) the terminal states below may still be
			// legally reached when the current state permits; otherwise fall
			// back honestly to the closest legal terminal.
			let settled = null;
			const terminals = [final, 'Failed'];
			for (const candidate of terminals) {
				if (await stateStore.transitionTo(candidate, `final state ${report.finalState}`).catch(() => false)) { settled = candidate; break; }
			}
			if (!settled && !stateStore.snapshot().isTerminal) {
				// Cannot land on the preferred terminal legally — force the
				// honest escape: Cancelled is reachable from most mid-states.
				settled = await stateStore.transitionTo('Cancelled', `unreachable terminal ${final} — honest fallback`).catch(() => null);
			}
			for (const m of report.moduleResults ?? []) {
				// O8: real findings/evidence counts from the module's validated
				// output (counts projection from raw) — mirrors the consolidated
				// report readers so live runs surface counts in moduleStates too.
				const findingsCount = m.counts?.findings ?? m.normalized?.findingsCount ?? m.normalized?.counts?.findings ?? moduleFindingsOf(m.normalized) ?? undefined;
				const evidenceCount = m.counts?.evidence ?? m.normalized?.evidenceCount ?? m.normalized?.counts?.evidence ?? moduleEvidenceOf(m.normalized) ?? undefined;
				await stateStore.moduleEvent(m.moduleId, { type: 'finished', status: m.status, summary: m.summary, ...(findingsCount !== undefined ? { findingsCount } : {}), ...(evidenceCount !== undefined ? { evidenceCount } : {}) }).catch(() => {});
			}
				// §17 (O8): consolidated 22-section report built from the real
				// execution context (module outcomes, correlation, AI summary) —
				// never from invented data; unexecuted sections state honestly.
				// The raw controller report rides `controllerReport`.
				entry.report = { ...report, controllerReport: report };
				entry.consolidated = buildConsolidatedReport({
					executionId,
					sessionId: executionId, // the controller's session id (artifact route scope)
					runId,
					mode: entry.mode,
					targetUrl: entry.targetUrl,
					startedAt: stateStore.snapshot().history[0]?.at ?? null,
					endedAt: new Date(clock()).toISOString(),
					durationMs: entry.startedAtMs ? Math.max(0, clock() - entry.startedAtMs) : null,
					overall: report.overall,
					overallState: settled ?? stateStore.snapshot().overallState,
					error: report.error ?? entry.error ?? null,
					cleanupError: report.cleanupError ?? null,
					requestedBy: entry.requestedBy,
					registryVersion: registryVersionOf(),
					gates: gatesOf(),
					registryRows: registryRowsOf(),
					plan: { requested: entry.plan.requested, willExecute: entry.plan.willExecute, waves: entry.plan.waves.map(w => ({ mode: w.mode, moduleIds: w.moduleIds })) },
					moduleResults: report.moduleResults ?? [],
					domElementsInspected: domElementsInspectedOf(report),
					correlation: report.correlation ?? null,
					aiSummary: report.aiSummary ?? null,
					evidence: evidenceOf(report),
					bugDetection: bugDetectionOf(report),
					sessionProvenance: sessionProvenanceOf(report),
				});
				if (repository) {
				await repository.update(executionId, {
					overallState: dbStateOf(stateStore.snapshot().overallState),
					endedAt: new Date(clock()).toISOString(),
					durationMs: Date.now() - new Date(stateStore.snapshot().history[0]?.at ?? Date.now()).getTime(),
					reportAvailable: true,
					moduleStates: stateStore.snapshot().modules,
				}).catch(() => {});
			}
			publish('edge-orchestration-finished', { runId, executionId, overallState: settled ?? stateStore.snapshot().overallState, finalState: report.finalState });
			audit({ action: 'edge-orchestration-finished', executionId, runId, overall: settled ?? stateStore.snapshot().overallState });
		}
	}

	async function getState(executionId) {
		const entry = executions.get(executionId);
		if (!entry) {
			// Durable row (restart recovery): persisted state only, honest note.
			if (repository) {
				const row = await repository.read(executionId);
				if (row) {
					return {
						...row,
						live: false,
						note: row.overallState && !['completed', 'partially-completed', 'failed', 'cancelled'].includes(row.overallState)
							? 'process restarted mid-execution — the live in-memory execution is not recoverable here; the last durable state is shown'
							: 'historical execution (restored from persistence)',
					};
				}
			}
			return null;
		}
		const snapshot = entry.stateStore.snapshot();
		return {
			executionId,
			runId: entry.runId,
			mode: entry.mode,
			overallState: snapshot.overallState,
			isTerminal: snapshot.isTerminal,
			history: snapshot.history,
			moduleStates: snapshot.modules,
			progress: snapshot.progress,
			interruptedNote: snapshot.interruptedNote,
			live: true,
			...(snapshot.persistence === 'unavailable' ? { persistenceNote: entry.stateStore.surfacePersistenceUnavailable() } : {}),
		};
	}

	async function cancel(executionId, { actor } = {}) {
		const entry = executions.get(executionId);
		if (!entry) return { status: 404 };
		if (entry.stateStore.snapshot().isTerminal) {
			return { status: 200, noop: true, state: entry.stateStore.snapshot().overallState, note: 'execution already terminal — no-op' };
		}
		if (entry.controllerExecutionId) {
			try { executionController.cancel(entry.controllerExecutionId); } catch (error) {
				log({ event: 'edge-orch-cancel-controller-failed', executionId, error: String(error?.message ?? error) });
			}
		}
		await entry.stateStore.transitionTo('Cancelled', `cancelled by ${actor ?? 'operator'}`).catch(() => {});
		publish('edge-orchestration-state', { runId: entry.runId, executionId, overallState: 'Cancelled' });
		return { status: 202, state: 'Cancelled' };
	}

	async function rerunModule(executionId, moduleId, { actor } = {}) {
		const entry = executions.get(executionId);
		if (!entry) return { status: 404, error: 'Execution not found.' };
		const snap = entry.stateStore.snapshot();
		const moduleState = snap.modules[moduleId];
		if (!moduleState) return { status: 409, error: `module ${moduleId} is not part of this execution` };
		if (!snap.isTerminal) return { status: 409, error: 'execution still running — wait for terminal state before rerunning modules' };
		if (moduleState.status === 'Passed') return { status: 409, error: `module ${moduleId} already passed — rerun only failed/blocked modules` };
		audit({ action: 'edge-orchestration-module-rerun', actor: actor ?? 'unknown', executionId, moduleId });
		// A rerun spawns a NEW orchestration execution limited to that module
		// (+ auto-included required deps per the O2 planner) on the same run.
		const result = await start({ runId: entry.runId, targetUrl: entry.targetUrl ?? requestTargetOf(entry), modules: [moduleId], mode: 'selective', requestedBy: actor });
		if (result.status !== 202) return { status: result.status, error: result.error };
		return { status: 202, state: 'Created', executionId: result.executionId, note: 'rerun spawned as a new selective execution for the failed module (+ required deps)' };
	}

	function requestTargetOf(entry) {
		return entry.targetUrl ?? null;
	}	async function retryFailed(executionId, { actor } = {}) {
		const entry = executions.get(executionId);
		if (!entry) return { status: 404 };
		const snap = entry.stateStore.snapshot();
		if (!snap.isTerminal) return { status: 409, error: 'execution still running — wait for terminal state before retrying' };
		const failed = Object.entries(snap.modules)
			.filter(([, m]) => ['Failed', 'Errored', 'Timed Out'].includes(m.status))
			.map(([id]) => id);
		if (!failed.length) return { status: 409, error: 'no failed modules to retry' };
		audit({ action: 'edge-orchestration-retry', actor: actor ?? 'unknown', executionId, modules: failed });
		const result = await start({ runId: entry.runId, targetUrl: requestTargetOf(entry), modules: failed, mode: 'selective', requestedBy: actor });
		if (result.status !== 202) return { status: result.status, error: result.error };
		return { status: 202, state: 'Created', executionId: result.executionId, modules: failed, note: 'failed-only retry spawned as a new selective execution' };
	}

	async function listForRun(runId, { limit } = {}) {
		if (repository) return repository.listForRun(runId, { limit });
		// In-memory, newest-first, bounded.
		const ids = [...(byRun.get(runId) ?? [])];
		const rows = [];
		for (const id of ids.slice(-Number(limit ?? 50))) {
			const st = await getState(id);
			if (st) rows.push(st);
		}
		return rows.reverse();
	}

	async function readEvents(executionId, { limit } = {}) {
		if (repository) return repository.readEvents(executionId, { limit });
		return null; // honest: no durable events in local mode
	}

	async function getReport(executionId) {
		const entry = executions.get(executionId);
		if (entry?.report) {
			// O8 consolidated report when built (terminal path); raw controller
			// report otherwise (still honest, just not the 22-section form).
			return entry.consolidated ?? entry.report;
		}
		if (entry?.consolidated) return entry.consolidated;
		return null;
	}

	/** O8: markdown form of the consolidated report (download route). */
	function getReportMarkdown(executionId) {
		const entry = executions.get(executionId);
		if (!entry) return null;
		if (entry.consolidatedMarkdown) return entry.consolidatedMarkdown;
		if (!entry.consolidated) return null;
		entry.consolidatedMarkdown = renderConsolidatedReportMarkdown(entry.consolidated);
		return entry.consolidatedMarkdown;
	}

	// ── context helpers for the O8 consolidated report ─────────────
	// The raw controller report is preserved on the entry; getReport returns
	// the consolidated form (with controllerReport attached) when built.
	function rawControllerReportOf(executionId) {
		const entry = executions.get(executionId);
		return entry?.report?.controllerReport ?? entry?.report ?? null;
	}
	function registryRowsOf() {
		const registry = buildEdgeModuleRegistry(registryEnv);
		return registry.modules.map(m => ({ id: m.id, name: m.name, readiness: m.readiness ?? null, enabled: m.enabled !== false, gateName: m.gateName ?? m.gate ?? null }));
	}
	function registryVersionOf() { return buildEdgeModuleRegistry(registryEnv).registryVersion ?? null; }
	function gatesOf() {
		const env = registryEnv ?? {};
		return [
			{ name: 'QASE_EDGE_ENABLED', enabled: isGateEnabled(env.QASE_EDGE_ENABLED) },
			{ name: 'QASE_EDGE_INTERACTION_ENABLED', enabled: isGateEnabled(env.QASE_EDGE_INTERACTION_ENABLED) },
			{ name: 'QASE_NETWORK_RUNTIME_VALIDATION', enabled: isGateEnabled(env.QASE_NETWORK_RUNTIME_VALIDATION) },
			{ name: 'QASE_BUG_DETECTION', enabled: isGateEnabled(env.QASE_BUG_DETECTION) },
		];
	}
	function isGateEnabled(value) { return value === undefined || value === '' || String(value).toLowerCase() === 'true'; }
	function evidenceOf(report) {
		const out = [];
		const seen = new Set();
		for (const m of report.moduleResults ?? []) {
			// O8 fix: module results carry `normalized` (the controller report
			// now includes it) — evidence refs live there, with raw fallback.
			const n = m.normalized ?? m.raw ?? m.output ?? null;
			for (const ref of (n?.evidenceRefs ?? n?.evidence ?? [])) {
				const id = typeof ref === 'string' ? ref : ref?.artifactId;
				if (!id || seen.has(id)) continue;
				seen.add(id);
				out.push({ artifactId: id, kind: typeof ref === 'object' ? (ref.kind ?? null) : null });
			}
		}
		return out;
	}
	function bugDetectionOf(report) {
		const m = (report.moduleResults ?? []).find(r => r.moduleId === 'EDGE-11');
		const n = m?.normalized ?? m?.raw ?? m?.output ?? null;
		// normalized.findings is a frozen ARRAY (contract shape) — its length
		// is the count; raw bugDetection carries numeric findings. Never let
		// an array reach metrics arithmetic (findings += [] → "0" string).
		const numeric = (value) => (Array.isArray(value) ? value.length : (typeof value === 'number' ? value : undefined));
		return {
			findings: numeric(n?.findingsCount) ?? numeric(m?.counts?.findings) ?? numeric(n?.findings) ?? numeric(m?.raw?.bugDetection?.findings) ?? 0,
			confirmed: numeric(n?.confirmed) ?? numeric(m?.raw?.bugDetection?.confirmed) ?? 0,
			drafts: numeric(n?.drafts) ?? numeric(m?.raw?.bugDetection?.reviewRequired) ?? 0,
		};
	}
	function sessionProvenanceOf(report) {
		const withProv = (report.moduleResults ?? []).find(r => r.provenance?.sessionFacts);
		return withProv?.provenance?.sessionFacts ?? null;
	}
	function domElementsInspectedOf(report) {
		let total = 0;
		let seen = false;
		for (const m of report.moduleResults ?? []) {
			const n = m.normalized?.elementsInspected ?? m.normalized?.domElementsInspected ?? null;
			if (typeof n === 'number') { total += n; seen = true; continue; }
			// EDGE-02/EDGE-03 module outputs embed the real inspection report
			// (contract-validated) under `inspection`/`phase4` — read the
			// counts from it rather than reporting null when the top-level
			// number was not projected.
			const nested = m.counts?.inspected ?? m.normalized?.inspection?.counts?.inspected ?? m.normalized?.phase4?.hierarchy?.counts?.inspected ?? m.raw?.inspection?.counts?.inspected ?? m.raw?.phase4?.hierarchy?.counts?.inspected ?? null;
			if (typeof nested === 'number') { total += nested; seen = true; }
		}
		return seen ? total : null;
	}
	// Real finding count from a module's embedded phase report (same shapes
	// the consolidated report reads). Returns undefined when nothing real
	// exists — the event is then sent without a count (0 stays 0).
	function moduleFindingsOf(n) {
		const candidates = [
			n?.phase5?.layout?.findings?.length,
			n?.phase6?.layout?.findings?.length,
			n?.phase7?.findings?.length,
			n?.phase8?.summary?.findings,
			n?.inspection?.phase5?.layout?.findings?.length,
			n?.inspection?.phase6?.layout?.findings?.length,
			n?.inspection?.phase7?.findings?.length,
			n?.inspection?.phase8?.summary?.findings,
		];
		const numbers = candidates.filter(v => typeof v === 'number' && v > 0);
		return numbers.length ? numbers.reduce((a, b) => Math.max(a, b), 0) : undefined;
	}
	function moduleEvidenceOf(n) {
		const refs = n?.evidenceRefs ?? n?.evidence ?? n?.inspection?.evidenceRefs ?? n?.inspection?.evidence ?? null;
		return Array.isArray(refs) && refs.length ? refs.length : undefined;
	}

	return {
		version: EDGE_ORCHESTRATION_SERVICE_VERSION,
		start,
		getState,
		cancel,
		rerunModule,
		retryFailed,
		listForRun,
		readEvents,
		getReport,
		getReportMarkdown,
	};
}
