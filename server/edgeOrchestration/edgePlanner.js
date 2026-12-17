/**
 * Edge orchestration DAG dependency planner (PROMPT A §5, ticket #24971).
 *
 * Resolves required vs optional dependencies, produces a valid execution
 * order (dependencies FIRST), detects cycles (named cycle path), detects
 * unavailable/failed/disabled dependencies and blocks ONLY affected modules
 * (transitive dependents) with recorded reasons, lets independents continue,
 * and supports selective execution (auto-including required deps, reporting
 * additionally-executing modules) plus declarative conditional rules.
 *
 * Waves (§6.4): one concurrent wave of passive safeParallel modules, then
 * serial waves for every page-changing/serialized module.
 */
import { EDGE_MODULE_ROWS, getEdgeModuleRow } from './edgeModuleRegistry.js';

export const EDGE_PLANNER_VERSION = '1.0.0';

/**
 * Validate a dependency graph; throws on a cycle naming the cycle path, and
 * on a dependency that does not exist in the provided rows.
 */
export function validateDependencyGraph(rows = EDGE_MODULE_ROWS) {
	const byId = new Map(rows.map(m => [m.id, m]));
	const seen = new Map(); // id -> 'visiting' | 'done'
	const stack = [];
	function visit(id) {
		const state = seen.get(id);
		if (state === 'done') return;
		if (state === 'visiting') {
			const cycleStart = stack.indexOf(id);
			const cycle = [...stack.slice(cycleStart), id].join(' -> ');
			throw new Error(`dependency cycle detected: ${cycle}`);
		}
		const r = byId.get(id);
		if (!r) throw new Error(`unknown dependency '${id}'`);
		seen.set(id, 'visiting');
		stack.push(id);
		for (const dep of r.requiredDeps ?? []) visit(dep);
		stack.pop();
		seen.set(id, 'done');
	}
	for (const r of rows) visit(r.id);
	return { valid: true, moduleCount: rows.length };
}

/** Failed result statuses that block dependents (§5.4 required semantics). */
const BLOCKING_RESULT = new Set(['Failed', 'Errored', 'Timed Out', 'Not Supported', 'Invalid']);

/**
 * Plan an execution.
 * @param {object} options
 * @param {string[]} [options.selected] - explicit selection; EMPTY array = empty plan (nothing requested).
 * @param {Object<string, string>} [options.moduleStates] - result statuses of prior/other modules (e.g. {'EDGE-02':'Failed'})
 * @param {function} [options.isEnabled] - (id) => boolean; registry gate view
 * @param {Array<{moduleId, action: 'skip'|'not-supported', when: function, reason: string}>} [options.conditions]
 *   declarative conditional rules evaluated against the plan context
 * @param {object} [options.context] - evaluation context for conditions
 * @returns plan object with waves + excluded/blocked/disabled/inconclusiveEligible entries
 */
export function planEdgeExecution(options = {}) {
	const { selected, moduleStates = {}, isEnabled = () => true, conditions = [], context = {} } = options;

	// 1. Cycle check first — never plan a cyclic graph.
	validateDependencyGraph();

	// 2. Determine the requested set: null/undefined = all enabled; EMPTY array = nothing.
	const allIds = EDGE_MODULE_ROWS.map(m => m.id);
	const requestedAll = selected === undefined || selected === null;
	const requested = (requestedAll ? allIds : selected).map(id => {
		if (!getEdgeModuleRow(id)) throw new Error(`unknown module id '${id}'`);
		return id;
	});

	// 3. Auto-include required dependencies (transitively).
	const include = new Set();
	function addWithDeps(id) {
		if (include.has(id)) return;
		include.add(id);
		const r = getEdgeModuleRow(id);
		for (const dep of r.requiredDeps ?? []) addWithDeps(dep);
	}
	for (const id of requested) addWithDeps(id);
	const additionallyExecuting = [...include].filter(id => !requested.includes(id));

	// 4. Compute exclusion/blocked/disabled entries.
	const excluded = [];
	const blocked = [];
	const disabled = [];
	const inconclusiveEligible = [];

	function blockTransitive(blockedId, reason) {
		for (const r of EDGE_MODULE_ROWS) {
			if (!include.has(r.id)) continue;
			if ((r.requiredDeps ?? []).includes(blockedId) && !blocked.some(b => b.moduleId === r.id)) {
				blocked.push({ moduleId: r.id, reason: `required dependency ${blockedId} unavailable: ${reason}`, dependency: blockedId });
				blockTransitive(r.id, 'its own required dependency was blocked');
			}
		}
	}

	for (const id of allIds) {
		const r = getEdgeModuleRow(id);
		if (!include.has(id)) {
			if (requested.includes(id)) {
				// Requested but a required dep is disabled — blocked, never silently dropped.
				const disabledDep = (r.requiredDeps ?? []).find(dep => !isEnabled(dep));
				if (disabledDep) {
					const reason = `required dependency ${disabledDep} is disabled`;
					blocked.push({ moduleId: id, reason, dependency: disabledDep });
					blockTransitive(id, reason);
				} else {
					excluded.push({ moduleId: id, reason: 'not selected and no required-dependency path from the selection' });
				}
			} else {
				excluded.push({ moduleId: id, reason: 'not in the execution set' });
			}
			continue;
		}
		if (!isEnabled(id)) {
			disabled.push({ moduleId: id, reason: 'module disabled (gate/env)' });
			include.delete(id);
			blockTransitive(id, 'module disabled (gate/env)');
			continue;
		}
		// Failed prior dependency blocks dependents (§5.4 required).
		for (const dep of r.requiredDeps ?? []) {
			const st = moduleStates[dep];
			if (st && BLOCKING_RESULT.has(st)) {
				if (!blocked.some(b => b.moduleId === id)) {
					const reason = `required dependency ${dep} status is ${st}`;
					blocked.push({ moduleId: id, reason, dependency: dep });
					include.delete(id);
					blockTransitive(id, reason);
				}
			}
		}
	}

	// 4b. Optional dependency failed → module may continue, Inconclusive-eligible.
	for (const r of EDGE_MODULE_ROWS) {
		if (!include.has(r.id)) continue;
		for (const dep of r.optionalDeps ?? []) {
			const st = moduleStates[dep];
			if (st && (BLOCKING_RESULT.has(st) || st === 'Skipped' || st === 'Cancelled')) {
				if (!inconclusiveEligible.some(i => i.moduleId === r.id)) {
					inconclusiveEligible.push({
						moduleId: r.id,
						dependency: dep,
						dependencyStatus: st,
						reason: `optional dependency ${dep} status is ${st} — module may continue; result may be marked Partial/Inconclusive`,
					});
				}
			}
		}
	}

	// 5. Conditional rules (declarative, evaluated against the live context).
	const conditionals = [];
	for (const cond of conditions) {
		if (!getEdgeModuleRow(cond.moduleId)) continue;
		if (!include.has(cond.moduleId)) continue;
		let triggered = false;
		try {
			triggered = cond.when(context) === true;
		} catch {
			triggered = false;
		}
		if (triggered) {
			include.delete(cond.moduleId);
			const entry = {
				moduleId: cond.moduleId,
				action: cond.action ?? 'skip',
				reason: cond.reason ?? 'conditional rule triggered',
			};
			conditionals.push(entry);
			if (cond.action === 'skip') {
				excluded.push({ moduleId: cond.moduleId, reason: entry.reason, conditional: true });
			}
			blockTransitive(cond.moduleId, entry.reason);
		}
	}

	// 6. Order the surviving set: dependencies first (deepest deps first),
	// then priority. depDepth counts transitive REQUIRED deps in the plan.
	function depDepth(id, guard = new Set()) {
		if (guard.has(id)) return 0;
		guard.add(id);
		const r = getEdgeModuleRow(id);
		let depth = 0;
		for (const dep of r.requiredDeps ?? []) {
			if (include.has(dep)) depth = Math.max(depth, 1 + depDepth(dep, guard));
		}
		return depth;
	}
	const planned = [...include].map(id => getEdgeModuleRow(id));
	planned.sort((a, b) => depDepth(a.id) - depDepth(b.id) || b.priority - a.priority);

	// 7. Waves: dependency-aware grouping. Within a concurrent wave, NO module
	// may depend on another module in the same wave (required deps must sit in
	// an earlier wave) — otherwise a failed dep could not block its dependents.
	// Level walk: repeatedly take ALL modules whose required deps are already
	// scheduled; within a level, passive safeParallel modules run concurrently
	// and every page-changing/serialized module gets its own serial wave.
	const waves = [];
	const scheduled = new Set();
	function depsScheduled(m) {
		return (m.requiredDeps ?? []).every(d => !include.has(d) || scheduled.has(d));
	}
	while (scheduled.size < planned.length) {
		const ready = planned.filter(m => !scheduled.has(m.id) && depsScheduled(m));
		if (!ready.length) break; // defensive — the cycle check guarantees progress
		const passive = ready.filter(m => m.safeParallel && !m.pageChanging);
		const serial = ready.filter(m => !m.safeParallel || m.pageChanging);
		if (passive.length) {
			waves.push({ wave: waves.length + 1, mode: 'concurrent', moduleIds: passive.map(m => m.id) });
			for (const m of passive) scheduled.add(m.id);
		}
		for (const m of serial) {
			waves.push({ wave: waves.length + 1, mode: 'serial', moduleIds: [m.id] });
			scheduled.add(m.id);
		}
	}
	const order = waves.flatMap(w => w.moduleIds);

	return Object.freeze({
		plannerVersion: EDGE_PLANNER_VERSION,
		requested: Object.freeze([...requested]),
		willExecute: Object.freeze(order),
		additionallyExecuting: Object.freeze(additionallyExecuting),
		waves: Object.freeze(waves.map(w => Object.freeze({ ...w, moduleIds: Object.freeze([...w.moduleIds]) }))),
		blocked: Object.freeze(blocked.map(b => Object.freeze({ ...b }))),
		disabled: Object.freeze(disabled.map(d => Object.freeze({ ...d }))),
		inconclusiveEligible: Object.freeze(inconclusiveEligible.map(i => Object.freeze({ ...i }))),
		excluded: Object.freeze(excluded.map(e => Object.freeze({ ...e }))),
		conditionals: Object.freeze(conditionals.map(c => Object.freeze({ ...c }))),
	});
}

/**
 * Documented §5.4 failure semantics after a module fails: required failure →
 * dependents Blocked with reason, unrelated continue, results preserved;
 * optional failure → dependents may continue, marked Inconclusive-eligible.
 */
export function resolveFailureImpact(failedModuleId, moduleStates = {}) {
	const failed = getEdgeModuleRow(failedModuleId);
	if (!failed) throw new Error(`unknown module id '${failedModuleId}'`);
	const impact = { blocked: [], inconclusiveEligible: [], unaffected: [] };
	for (const r of EDGE_MODULE_ROWS) {
		if (r.id === failedModuleId) continue;
		const isRequiredDep = (r.requiredDeps ?? []).includes(failedModuleId);
		const isOptionalDep = (r.optionalDeps ?? []).includes(failedModuleId);
		if (isRequiredDep) {
			impact.blocked.push({ moduleId: r.id, reason: `required dependency ${failedModuleId} failed` });
		} else if (isOptionalDep) {
			impact.inconclusiveEligible.push({ moduleId: r.id, note: `optional dependency ${failedModuleId} failed — may continue, result may be marked Partial/Inconclusive` });
		} else {
			impact.unaffected.push(r.id);
		}
	}
	return Object.freeze({
		failedModuleId,
		blocked: Object.freeze(impact.blocked),
		inconclusiveEligible: Object.freeze(impact.inconclusiveEligible),
		unaffected: Object.freeze(impact.unaffected),
	});
}
