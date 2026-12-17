/**
 * Phase 12 · Unified DOM Engine orchestration layer.
 *
 * LEGACY EXECUTOR (REQUIRED PROMPT A §2): this is the older `dom_engine`
 * executor path (coverage-derived, snapshot + css_layout modules only).
 * The CENTRAL orchestrator for all DOM Intelligence phases 02–12 is
 * `server/domIntelligence/orchestration/manager.js` (createDOMEngineOrchestrator
 * / createDomOrchestrator). This module is kept as the legacy executor for
 * the dom_engine test-case path — not deleted, unchanged behavior.
 *
 * ONE place that coordinates every DOM module of Phases 2–11 so they share
 * the QA run's single browser/session, reuse one inspection result, isolate
 * each other's failures, and speak one honest status vocabulary:
 *
 *   pending → initializing → running → completed | partially-completed
 *                                  ↘ failed | skipped | cancelled
 *
 * A module is:
 *   { id, requires: [module ids], optional = true, run(ctx) }
 *
 * run(ctx) resolves to:
 *   { status, candidates?, artifacts?, metrics?, reason? }
 * where status ∈ { completed, partially-completed, failed } — a module NEVER
 * decides skip/cancel itself; the orchestrator does, from dependency and
 * cancellation state. Throwing is equivalent to { status: 'failed', reason }.
 *
 * The shared context (DomRunContext) carries the run's browser/page, deadline,
 * cancellation signal, and a `shared` bag: results computed once (the DOM
 * inventory, the page signature, artifact ids) that later modules consume
 * instead of re-extracting the same DOM data. Modules declare what they
 * require; the orchestrator runs them in dependency order and SKIPS (never
 * runs half-fed) any module whose requirements are not completed.
 *
 * Failure isolation: a failed OPTIONAL module is recorded and the run
 * continues; a module whose requirements failed is skipped with a reason —
 * never failed a second time. A failed REQUIRED dependency cascades as skips
 * (no duplicate failure reporting), and the run itself may still complete.
 *
 * Cancellation: when the signal aborts, in-flight modules finish their own
 * teardown and every remaining module is marked cancelled with a reason;
 * nothing is marked completed after the abort. The run result is `cancelled`,
 * never `completed`.
 */

/** The honest status vocabulary — everything a module or run can be. */
export const DOM_MODULE_STATUSES = Object.freeze([
	'pending', 'initializing', 'running', 'completed', 'partially-completed', 'failed', 'skipped', 'cancelled'
]);

const TERMINAL_MODULE_STATUSES = new Set(['completed', 'partially-completed', 'failed', 'skipped', 'cancelled']);

/**
 * Resolves the execution order for the given module ids: dependencies before
 * dependents, insertion order preserved among independents. Cycles make the
 * involved modules unrunnable (reported honestly, not silently ordered).
 * @returns {{ order: string[], unrunnable: [{ id: string, reason: string }] }}
 */
export function resolveOrder(modules) {
	const byId = new Map(modules.map(m => [m.id, m]));
	const order = [];
	const state = new Map(); // id → 'visiting' | 'done'
	const unrunnable = [];
	const flagged = new Set();
	const flag = (id, reason) => { // deduped: a cycle member is reported once, not per edge
		if (flagged.has(id)) return;
		flagged.add(id);
		unrunnable.push({ id, reason });
	};
	const visit = id => {
		const module = byId.get(id);
		if (!module) { flag(id, `unknown module: ${id}`); return; }
		const current = state.get(id);
		if (current === 'done') return;
		if (current === 'visiting') { flag(id, `dependency cycle at ${id}`); state.set(id, 'done'); return; }
		state.set(id, 'visiting');
		const before = unrunnable.length;
		for (const dep of module.requires ?? []) visit(dep);
		// If any dependency was flagged unrunnable (cycle/unknown), this module
		// cannot safely run either — flag it too so BOTH cycle members are out.
		if (unrunnable.length > before) {
			flag(id, `unresolvable dependency: ${module.requires.join(', ')}`);
			state.set(id, 'done');
			return;
		}
		state.set(id, 'done');
		order.push(id);
	};
	for (const module of modules) visit(module.id);
	return { order, unrunnable };
}

/**
 * Creates the orchestrator. deps (testable seams):
 *   now(): ms — clock;  log(entry): event sink (optional);  activity(name):
 *   progress sink (optional) — real execution events only, never synthetic.
 */
export function createDomEngineOrchestrator(deps = {}) {
	const now = deps.now ?? Date.now;
	const log = deps.log ?? (() => {});
	const activity = deps.activity ?? null;

	const emit = event => log({ at: now(), ...event });

	return {
		/**
		 * Runs the registered modules in dependency order against one shared
		 * context. Modules are provided per run (the registry is data, not
		 * hardcoded state) so each QA run selects its own subset.
		 * @param {Array} modules module descriptors
		 * @param {object} context the DomRunContext shared by every module
		 * @returns {Promise<{ status, modules: Object, candidates: Array,
		 *   artifacts: Array, metrics: Object, reason?: string }>}
		 */
		async run(modules, context) {
			const byIdRun = new Map(modules.map(m => [m.id, m]));
			const statuses = new Map(modules.map(m => [m.id, 'pending']));
			const candidates = [];
			const artifacts = [];
			const metrics = {};
			const reasons = {};
			const { order, unrunnable } = resolveOrder(modules);

			for (const { id, reason } of unrunnable) {
				statuses.set(id, 'skipped');
				reasons[id] = reason;
				emit({ type: 'dom.module.skipped', module: id, reason });
				activity?.(`dom:${id}:skipped`, { reason });
			}

			const requiredPresent = id => statuses.get(id) === 'completed' || statuses.get(id) === 'partially-completed';

			for (const id of order) {
				if (statuses.get(id) !== 'pending') continue; // unrunnable-marked
				const module = modules.find(m => m.id === id);
				if (context.signal?.aborted) {
					statuses.set(id, 'cancelled');
					reasons[id] = 'run cancelled before this module started';
					emit({ type: 'dom.module.cancelled', module: id });
					activity?.(`dom:${id}:cancelled`, { reason: reasons[id] });
					continue;
				}
				const unsatisfied = (module.requires ?? []).filter(dep => !requiredPresent(dep));
				if (unsatisfied.length) {
					const cause = unsatisfied.map(dep => `${dep} is ${statuses.get(dep) ?? 'absent'}`).join('; ');
					statuses.set(id, 'skipped');
					reasons[id] = `required module(s) not completed: ${cause}`;
					emit({ type: 'dom.module.skipped', module: id, reason: reasons[id] });
					activity?.(`dom:${id}:skipped`, { reason: reasons[id] });
					continue;
				}
				// Time budget: a module that would start past the deadline is
				// skipped honestly, the run keeps whatever came before.
				if (context.deadline !== undefined && now() >= context.deadline) {
					statuses.set(id, 'skipped');
					reasons[id] = 'time budget exhausted before this module started';
					emit({ type: 'dom.module.skipped', module: id, reason: reasons[id] });
					activity?.(`dom:${id}:skipped`, { reason: reasons[id] });
					continue;
				}

				statuses.set(id, 'initializing');
				activity?.(`dom:${id}:initializing`);
				statuses.set(id, 'running');
				activity?.(`dom:${id}:running`);
				emit({ type: 'dom.module.running', module: id });
				const started = now();
				try {
					// T7: the context may inject a runModule wrapper (per-module
					// soft timeout). Otherwise the raw module runs.
					const result = typeof context.runModule === 'function'
						? await context.runModule(module)
						: await module.run(context);
					// T7 timeout sentinel: the engine-side runModule wrapper is
					// trusted (unlike module self-reports) — its skipped/cancelled
					// verdicts are honored verbatim.
					const engineWrapped = typeof context.runModule === 'function';
					const status = engineWrapped && (result?.status === 'skipped' || result?.status === 'cancelled')
						? result.status
						: TERMINAL_MODULE_STATUSES.has(result?.status) && result.status !== 'skipped' && result.status !== 'cancelled'
							? result.status
							: 'completed';
					if (context.signal?.aborted && status === 'completed') {
						// A module that reports success after the abort did not
						// observe it; its result is not trustworthy as completed.
						statuses.set(id, 'cancelled');
						reasons[id] = 'module finished after cancellation';
						emit({ type: 'dom.module.cancelled', module: id });
						activity?.(`dom:${id}:cancelled`, { reason: reasons[id] });
					} else {
						statuses.set(id, status);
						if (result?.reason) reasons[id] = String(result.reason);
						candidates.push(...(result?.candidates ?? []));
						artifacts.push(...(result?.artifacts ?? []));
						if (result?.metrics) metrics[id] = result.metrics;
						emit({ type: `dom.module.${status}`, module: id, ms: now() - started });
						activity?.(`dom:${id}:${status}`, { reason: reasons[id] });
					}
				} catch (error) {
					// Throwing is a failed module, never a failed run: optional
					// modules must not terminate unrelated checks.
					statuses.set(id, 'failed');
					reasons[id] = String(error?.message ?? error);
					emit({ type: 'dom.module.failed', module: id, reason: reasons[id], ms: now() - started });
					activity?.(`dom:${id}:failed`, { reason: reasons[id] });
				}
			}

			const moduleStatuses = Object.fromEntries([...statuses.entries()].filter(([id]) => byIdRun.has(id)));
			const values = Object.values(moduleStatuses);
			const failed = values.includes('failed');
			const partial = values.includes('partially-completed');
			const skipped = values.includes('skipped');
			const completed = values.includes('completed') || partial;
			// Aggregation precedence (pinned): a run where nothing ran because
			// modules were SKIPPED (budget/dependency) is partially-completed —
			// real modules existed but did not complete. `skipped` is reserved
			// for the empty run: no modules selected at all.
			let status = 'completed';
			if (context.signal?.aborted && (values.includes('cancelled') || !completed)) status = 'cancelled';
			else if (failed) status = 'partially-completed';
			else if (partial) status = 'partially-completed';
			else if (skipped) status = 'partially-completed';
			else if (!completed) status = 'skipped';
			return {
				status,
				modules: moduleStatuses,
				candidates,
				artifacts,
				metrics,
				...(Object.keys(reasons).length ? { reasons } : {})
			};
		}
	};
}

/**
 * The shared-results bag constructor. Providers registered here are invoked
 * AT MOST ONCE per run: the first module to ask receives the value, every
 * later module gets the same object — the no-duplicate-processing guarantee
 * (e.g. both cssLayout and changeDetection consume one DOM inventory).
 * A compute that REJECTS rejects every provide() for that name with the
 * same error (no retry): the first failure is the truth for the run.
 *
 * latest(name, value?) — a MUTABLE slot beside the once-only cache: modules
 * that recompute per scan (the snapshot module's latest capture) write the
 * current value and read the previous one atomically. latest() returns the
 * previous value BEFORE the write (or undefined on first use).
 */
export function createSharedResults() {
	const values = new Map();
	const latestValues = new Map();
	return {
		provide(name, compute) {
			if (!values.has(name)) {
				values.set(name, { promise: null, value: undefined, computing: false });
			}
			const slot = values.get(name);
			if (slot.computing || slot.promise) {
				if (slot.promise) return slot.promise.then(() => slot.value);
				return Promise.resolve(slot.value);
			}
			slot.computing = true;
			const computed = Promise.resolve().then(() => compute());
			slot.promise = computed;
			return computed.then(value => {
				slot.value = value;
				slot.computing = false;
				return value;
			});
		},
		latest(name, value) {
			const previous = latestValues.get(name);
			if (value !== undefined) latestValues.set(name, value);
			return previous;
		}
	};
}
