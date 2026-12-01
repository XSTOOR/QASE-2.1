/**
 * DOM Intelligence — Phase 12: execution planner (#22122).
 *
 * Resolves registry + effective config → an ordered plan:
 *   - modules not enabled → skipped (reason recorded)
 *   - dependency validation: a module whose required dependency is
 *     skipped/failed → skipped with reason; optional dependents follow
 *     their optional semantics (skipped-with-reason, never a failure)
 *   - staged into waves: wave 1 = passive observation modules that may run
 *     concurrently (safeParallel); interaction modules (functional,
 *     dynamic) always serialize into their own sequential waves
 *   - every wave entry carries its budget + flag provenance
 *
 * The planner is PURE: it never touches a browser or store; it produces a
 * plan object the orchestrator executes.
 */
import { moduleById, MODULES } from './registry.js';

export const PLANNER_VERSION = '1.0.0';

const STATUS_ORDER = ['pending', 'initializing', 'running', 'waiting', 'completed', 'partially completed', 'failed', 'skipped', 'cancelled'];

function dependencySkipReason(module, decided) {
	for (const dep of module.dependencies) {
		const depDecision = decided.get(dep);
		if (!depDecision) continue;
		if (depDecision.status === 'skipped' || depDecision.status === 'failed') {
			return `dependency '${dep}' ${depDecision.status === 'skipped' ? 'was skipped' : 'failed'} (${depDecision.reason ?? 'no reason recorded'})`;
		}
		if (depDecision.status === 'cancelled') return `dependency '${dep}' was cancelled`;
	}
	return null;
}

/**
 * @param {object} config  resolved config from config.js (modules[] with
 *        enabled/reason/budget/dependencies/safeParallel)
 */
export function planExecution(config) {
	const decided = new Map(); // moduleId → { status, reason }
	const steps = [];

	// First pass — enablement from config.
	for (const entry of config.modules) {
		if (entry.enabled) {
			decided.set(entry.id, { status: 'pending', reason: entry.reason });
		} else {
			decided.set(entry.id, { status: 'skipped', reason: entry.reason ?? 'disabled' });
		}
	}

	// Second pass — dependency cascade. Registry order is dependency-safe
	// (dependencies always appear earlier); we iterate twice for safety
	// against future edits.
	for (let pass = 0; pass < 2; pass++) {
		for (const entry of config.modules) {
			const current = decided.get(entry.id);
			if (current.status !== 'pending') continue;
			const module = moduleById(entry.id);
			const skip = dependencySkipReason(module, decided);
			if (skip) {
				decided.set(entry.id, { status: 'skipped', reason: skip });
			}
		}
	}

	// Waves: passive observation first (concurrent), then each interaction
	// module in its own serial wave. Inspection runs before its dependents
	// by registry order; snapshot before analysis.
	const enabled = config.modules.filter(m => decided.get(m.id)?.status === 'pending');
	const passive = enabled.filter(m => m.safeParallel);
	const interactive = enabled.filter(m => !m.safeParallel);

	const waves = [];
	if (passive.length) waves.push({ kind: 'concurrent', modules: passive.map(m => m.id) });
	// Interaction modules run strictly one at a time; each gets its own wave
	// so partial failure cannot starve the others.
	for (const m of interactive) waves.push({ kind: 'serial', modules: [m.id] });

	const plan = {
		version: PLANNER_VERSION,
		executionMode: config.mode,
		waves,
		steps: config.modules.map(entry => ({
			moduleId: entry.id,
			title: entry.title,
			status: decided.get(entry.id).status,
			reason: decided.get(entry.id).reason,
			wave: null, // filled below
			budget: entry.budget,
			optional: entry.optional,
			flag: entry.flag,
		})),
	};
	const waveOf = new Map();
	waves.forEach((w, i) => w.modules.forEach(id => waveOf.set(id, i)));
	for (const step of plan.steps) step.wave = waveOf.get(step.moduleId) ?? null;

	const counts = {
		enabled: plan.steps.filter(s => s.status === 'pending').length,
		skipped: plan.steps.filter(s => s.status === 'skipped').length,
	};
	return { plan, counts };
}

/** Plan-integrity check used by tests and diagnostics. */
export function validatePlan(plan) {
	const issues = [];
	const ids = plan.steps.map(s => s.moduleId);
	if (new Set(ids).size !== ids.length) issues.push('duplicate module ids in plan');
	const stepById = new Map(plan.steps.map(s => [s.moduleId, s]));
	for (const step of plan.steps) {
		const module = moduleById(step.moduleId);
		if (!module) { issues.push(`unknown module ${step.moduleId}`); continue; }
		if (step.status === 'pending') {
			for (const dep of module.dependencies) {
				const depStep = stepById.get(dep);
				if (!depStep || depStep.status === 'skipped' || depStep.status === 'failed') {
					issues.push(`${step.moduleId} is pending but dependency ${dep} is ${depStep?.status ?? 'missing'}`);
				}
			}
			if (step.wave === null) issues.push(`${step.moduleId} pending but not placed in a wave`);
		}
	}
	// Wave ordering: an enabled module's wave must be ≥ its deps' waves.
	for (const step of plan.steps) {
		if (step.status !== 'pending') continue;
		const module = moduleById(step.moduleId);
		for (const dep of module.dependencies) {
			const depStep = stepById.get(dep);
			if (depStep?.status === 'pending' && depStep.wave !== null && step.wave !== null && depStep.wave > step.wave) {
				issues.push(`${step.moduleId} (wave ${step.wave}) runs before dependency ${dep} (wave ${depStep.wave})`);
			}
		}
	}
	// Serial waves hold exactly one module.
	for (const [i, wave] of plan.waves.entries()) {
		if (wave.kind === 'serial' && wave.modules.length !== 1) issues.push(`wave ${i} is serial but has ${wave.modules.length} modules`);
	}
	return { ok: issues.length === 0, issues };
}

export { STATUS_ORDER };
