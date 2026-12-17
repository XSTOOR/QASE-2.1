/**
 * Edge orchestration scheduler (PROMPT A §8, ticket #24973).
 *
 * Schedules modules from the O2 planner output by dependency readiness
 * (a module is ready when all its required deps have TERMINAL results),
 * with a configurable concurrency limit (env QASE_EDGE_ORCH_CONCURRENCY,
 * default 3, floor 1 — concurrency 1 degenerates to sequential), priority
 * ordering, in-flight duplicate prevention, queued/active/terminal state
 * tracking, per-module rerun and failed-module retry re-scheduling, and
 * interrupted-job recovery (pending modules resumable via resumePending in
 * the SAME process; a process restart is honestly 'not recoverable here —
 * persisted state rides O5').
 *
 * The scheduler is mode-agnostic: it drives module futures; the execution
 * modes (edgeModes.js) choose what to submit and in which shape.
 */
import { EDGE_MODULE_ROWS, getEdgeModuleRow } from './edgeModuleRegistry.js';

export const EDGE_SCHEDULER_VERSION = '1.0.0';

export const SCHEDULER_MODULE_STATES = Object.freeze([
	'queued', 'active', 'completed', 'failed', 'timed-out', 'skipped', 'blocked', 'cancelled', 'rerun-queued',
]);

const DEFAULT_CONCURRENCY = 3;
const CONCURRENCY_FLOOR = 1;
const CONCURRENCY_CEIL = 11; // there are exactly 11 modules — more is meaningless

export function resolveConcurrency(env = process.env) {
	const raw = env?.QASE_EDGE_ORCH_CONCURRENCY;
	if (raw === undefined || raw === null || String(raw).trim() === '') return DEFAULT_CONCURRENCY;
	const n = Number(raw);
	if (!Number.isFinite(n) || n <= 0) return DEFAULT_CONCURRENCY;
	return Math.min(Math.max(Math.floor(n), CONCURRENCY_FLOOR), CONCURRENCY_CEIL);
}

/**
 * Create a scheduler over a module set.
 *
 * @param {object} opts
 * @param {string[]} opts.moduleIds - the planned modules (execution order hint)
 * @param {function} opts.runModule - async (moduleId, { executionMode }) => result
 * @param {number} [opts.concurrency] - override (default: resolveConcurrency(env))
 * @param {object} [opts.env]
 * @param {function} [opts.log]
 */
export function createEdgeScheduler(opts = {}) {
	const moduleIds = (opts.moduleIds ?? []).map(id => {
		if (!getEdgeModuleRow(id)) throw Object.assign(new Error(`unknown module id '${id}'`), { code: 'UNKNOWN_MODULE' });
		return id;
	});
	const runModule = opts.runModule;
	if (typeof runModule !== 'function') throw new Error('createEdgeScheduler: runModule function required');
	const concurrency = opts.concurrency ?? resolveConcurrency(opts.env);
	const log = opts.log ?? (() => {});

	const state = new Map(); // moduleId -> SCHEDULER_MODULE_STATES
	for (const id of moduleIds) state.set(id, 'queued');
	const inFlight = new Set();
	const results = new Map(); // moduleId -> { status, result?, error?, history }
	const retries = new Map(); // moduleId -> count
	const listeners = new Set();

	const TERMINAL = new Set(['completed', 'failed', 'timed-out', 'skipped', 'blocked', 'cancelled']);

	function notify(event) { for (const l of listeners) { try { l(event); } catch { /* listener errors never break scheduling */ } } }
	function requiredDeps(id) { return getEdgeModuleRow(id).requiredDeps ?? []; }

	function dependencyResultsOf(id) {
		const out = {};
		for (const dep of requiredDeps(id)) {
			if (!moduleIds.includes(dep)) continue; // dep not in this plan — the O2 planner owns exclusion/blocking of such modules
			const r = results.get(dep);
			out[dep] = r?.status ?? (TERMINAL.has(state.get(dep)) ? state.get(dep) : null);
		}
		return out;
	}

	function depsSatisfied(id) {
		const depStatuses = dependencyResultsOf(id);
		return Object.entries(depStatuses).every(([, st]) => st !== null && !['Failed', 'Errored', 'Timed Out', 'Blocked', 'Not Supported', 'Invalid'].includes(st));
	}

	function depsBlocked(id) {
		const depStatuses = dependencyResultsOf(id);
		return Object.entries(depStatuses).some(([dep, st]) => st !== null && ['Failed', 'Errored', 'Timed Out', 'Blocked', 'Not Supported', 'Invalid'].includes(st));
	}

	/** Priority order: registry priority desc, then plan order. */
	function priorityOf(id) {
		return getEdgeModuleRow(id).priority ?? 0;
	}
	const planOrder = new Map(moduleIds.map((id, i) => [id, i]));

	/** Modules whose deps failed are Blocked BEFORE being scheduled. */
	function markBlockedByDeps() {
		for (const id of moduleIds) {
			if (state.get(id) !== 'queued' && state.get(id) !== 'rerun-queued') continue;
			if (depsBlocked(id)) {
				const dep = Object.entries(dependencyResultsOf(id)).find(([, st]) => ['Failed', 'Errored', 'Timed Out', 'Blocked', 'Not Supported', 'Invalid'].includes(st));
				state.set(id, 'blocked');
				results.set(id, { status: 'Blocked', blockedBy: dep?.[0], reason: `required dependency ${dep?.[0]} finished with ${dep?.[1]}` });
				log({ event: 'edge-sched-blocked', moduleId: id, dependency: dep?.[0], dependencyStatus: dep?.[1] });
				notify({ type: 'module-blocked', moduleId: id, dependency: dep?.[0] });
			}
		}
	}

	function readyQueue() {
		return moduleIds
			.filter(id => (state.get(id) === 'queued' || state.get(id) === 'rerun-queued') && !inFlight.has(id) && depsSatisfied(id))
			.sort((a, b) => priorityOf(b) - priorityOf(a) || planOrder.get(a) - planOrder.get(b));
	}

	async function dispatch(id, executionMode, isRerun = false) {
		inFlight.add(id);
		state.set(id, 'active');
		notify({ type: 'module-started', moduleId: id, isRerun });
		log({ event: 'edge-sched-start', moduleId: id, isRerun, executionMode });
		let outcome;
		try {
			outcome = await runModule(id, { executionMode, isRerun });
		} catch (error) {
			outcome = { thrown: error };
		}
		inFlight.delete(id);
		const ok = outcome && !outcome.thrown && !['Failed', 'Errored', 'Timed Out', 'Blocked', 'Cancelled', 'Not Supported', 'Invalid'].includes(outcome.status);
		const finalState = outcome?.status === 'Timed Out' ? 'timed-out' : (ok ? 'completed' : (outcome?.status === 'Cancelled' ? 'cancelled' : 'failed'));
		state.set(id, finalState);
		results.set(id, { status: outcome?.status ?? (outcome?.thrown ? 'Errored' : 'Failed'), result: outcome?.result ?? (outcome && !outcome.thrown ? outcome : null), error: outcome?.thrown ? String(outcome.thrown?.message ?? outcome.thrown) : (outcome?.errors?.[0] ?? null), history: outcome?.retryHistory ?? [] });
		notify({ type: 'module-finished', moduleId: id, status: results.get(id).status });
		log({ event: 'edge-sched-finish', moduleId: id, status: results.get(id).status });
	}

	/**
	 * Run the whole plan to terminal state. Returns when every module is
	 * terminal (completed/failed/timed-out/skipped/blocked/cancelled).
	 * Blocks only affected dependents; independents keep going.
	 */
	async function drain(executionMode = 'hybrid', { signal = null } = {}) {
		const running = new Set();
		for (;;) {
			if (signal?.aborted) {
				// Interruption (≠ cancel()): in-flight work is abandoned (cancelled);
				// never-started modules stay queued — resumable via resumePending.
				for (const id of [...inFlight]) state.set(id, 'cancelled');
				notify({ type: 'execution-interrupted' });
				return snapshot();
			}
			markBlockedByDeps();
			const ready = readyQueue();
			const slots = concurrency - inFlight.size;
			const batch = ready.slice(0, Math.max(0, slots));
			for (const id of batch) {
				const mode = getEdgeModuleRow(id).pageChanging ? 'sequential' : executionMode;
				const p = dispatch(id, mode).finally(() => running.delete(p));
				running.add(p);
			}
			if (!batch.length) {
				if (!running.size) break;
				// something is in flight; wait for at least one to settle
				await Promise.race([...running]);
			} else {
				// let the batch start overlapping
				await Promise.resolve();
				if (inFlight.size >= concurrency || !readyQueue().length) {
					await Promise.race([...running, new Promise(r => setTimeout(r, 0))]);
				}
			}
		}
		await Promise.allSettled([...running]);
		markBlockedByDeps();
		return snapshot();
	}

	/**
	 * Rerun ONE module against the preserved context (§10.4): everything else
	 * keeps its recorded result; only this module re-executes. Its dependents
	 * that were previously Blocked by it are re-queued (rerun-queued) and
	 * re-drained when their deps are again satisfied.
	 */
	async function rerunModule(moduleId, { executionMode = 'sequential', signal = null } = {}) {
		if (!moduleIds.includes(moduleId)) throw Object.assign(new Error(`rerun: module ${moduleId} is not part of this execution`), { code: 'NOT_IN_PLAN' });
		if (inFlight.has(moduleId)) throw Object.assign(new Error(`rerun: module ${moduleId} is currently in flight`), { code: 'IN_FLIGHT' });
		const prevStatus = results.get(moduleId)?.status ?? state.get(moduleId);
		if (['Passed'].includes(prevStatus)) {
			throw Object.assign(new Error(`rerun: module ${moduleId} already passed (${prevStatus}) — rerun only failed/blocked modules`), { code: 'NOT_RERUNNABLE' });
		}
		state.set(moduleId, 'rerun-queued');
		results.delete(moduleId);
		// Dependents previously blocked BY this module may run after the rerun.
		for (const id of moduleIds) {
			if (state.get(id) === 'blocked' && results.get(id)?.blockedBy === moduleId) {
				state.set(id, 'rerun-queued');
				results.delete(id);
			}
		}
		await dispatch(moduleId, executionMode, true);
		// Drain re-eligible dependents with remaining slots.
		if (readyQueue().length) await drain(executionMode, { signal });
		return snapshot();
	}

	/** Interrupted-job recovery (same process): pending modules resume; honest note about restarts. */
	async function resumePending({ executionMode = 'hybrid', signal = null } = {}) {
		const pending = moduleIds.filter(id => !TERMINAL.has(state.get(id)));
		if (!pending.length) return { resumable: false, reason: 'nothing pending — all modules already terminal', snapshot: snapshot() };
		if (inFlight.size) throw Object.assign(new Error('resumePending: modules still in flight — wait or cancel first'), { code: 'IN_FLIGHT' });
		for (const id of pending) { state.set(id, 'queued'); results.delete(id); }
		const snap = await drain(executionMode, { signal });
		return {
			resumable: true,
			resumed: pending,
			note: 'pending modules resumed in-process; after a process restart the in-memory scheduler is honestly NOT recoverable — persisted execution state arrives with O5 (persistence ticket)',
			snapshot: snap,
		};
	}

	function snapshot() {
		return Object.freeze({
			schedulerVersion: EDGE_SCHEDULER_VERSION,
			concurrency,
			modules: Object.freeze(moduleIds.map(id => Object.freeze({
				moduleId: id,
				state: state.get(id),
				inFlight: inFlight.has(id),
				attemptCount: 1 + (retries.get(id) ?? 0),
				result: results.get(id) ? Object.freeze({ ...results.get(id) }) : null,
			}))),
			completed: moduleIds.filter(id => state.get(id) === 'completed').length,
			terminal: moduleIds.filter(id => TERMINAL.has(state.get(id))).length,
			total: moduleIds.length,
		});
	}

	return {
		version: EDGE_SCHEDULER_VERSION,
		concurrency,
		moduleIds: [...moduleIds],
		subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
		snapshot,
		drain,
		rerunModule,
		resumePending,
		cancel() {
			for (const id of moduleIds) if (!TERMINAL.has(state.get(id))) { state.set(id, 'cancelled'); }
			notify({ type: 'execution-cancelled' });
			return snapshot();
		},
	};
}
