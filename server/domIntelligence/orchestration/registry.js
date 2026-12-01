/**
 * DOM Intelligence — Phase 12: module registry (#22122).
 *
 * Declarative catalog of every DOM-engine module. The registry is DATA ONLY:
 * it never imports the modules. `manager.js` resolves the registry against
 * flags + coverage selection and calls the module factories by id.
 *
 * Contract for each entry:
 *   id            stable module id (used in events, results, config keys)
 *   phase         DOM Intelligence phase number (for reporting only)
 *   engine        bridge factory import path (resolved lazily by manager)
 *   modes         engine modes the module can attach to (qa/sqa/founder)
 *   flags         env-flag template per mode — resolved by config.js.
 *                 Existing per-phase flags are authoritative and unchanged.
 *   dependencies  module ids that must COMPLETE before this module starts
 *   optional      true → a failed dependency skips this module (with
 *                 reason), it never fails the execution
 *   safeParallel  true → read-only passive observation, may run concurrent
 *                 with other safeParallel modules; interaction modules
 *                 (functional, dynamic) always serialize
 *   budget        default per-module caps (overridable via central config)
 */

export const REGISTRY_VERSION = '1.0.0';

export const MODULES = Object.freeze([
	Object.freeze({
		id: 'inspection',
		title: 'DOM Inspection',
		phase: 3,
		bridge: null, // driven by the shared inspection pass in manager.js
		modes: ['qa', 'sqa', 'founder'],
		flags: { qa: 'QASE_QA_DOM_INSPECTION', sqa: 'QASE_SQA_DOM_INSPECTION', founder: 'QASE_FOUNDER_DOM_INSPECTION' },
		dependencies: [],
		optional: false,
		safeParallel: true,
		budget: { maxElements: 2000, timeoutMs: 8000 },
	}),
	Object.freeze({
		id: 'snapshot',
		title: 'DOM Snapshot & Change Detection',
		phase: 4,
		bridge: null, // attachSnapshotMonitor — wired by manager (needs browser + policy)
		modes: ['qa', 'sqa', 'founder'],
		flags: { qa: 'QASE_QA_DOM_SNAPSHOTS', sqa: 'QASE_SQA_DOM_SNAPSHOTS', founder: 'QASE_FOUNDER_DOM_SNAPSHOTS' },
		dependencies: [],
		optional: true,
		safeParallel: true,
		budget: { maxSnapshots: 50, maxNodes: 20000, maxBytes: 2097152 },
	}),
	Object.freeze({
		id: 'layout',
		title: 'CSS & Layout Analysis',
		phase: 5,
		bridge: 'layout',
		modes: ['qa', 'sqa', 'founder'],
		flags: { qa: 'QASE_QA_LAYOUT_ANALYSIS', sqa: 'QASE_SQA_LAYOUT_ANALYSIS', founder: 'QASE_FOUNDER_LAYOUT_ANALYSIS' },
		dependencies: [],
		optional: true,
		safeParallel: true,
		budget: { maxElements: 500, timeoutMs: 4000 },
	}),
	Object.freeze({
		id: 'accessibility',
		title: 'Accessibility Analysis',
		phase: 6,
		bridge: 'a11y',
		modes: ['qa', 'sqa', 'founder'],
		flags: { qa: 'QASE_QA_ACCESSIBILITY_ANALYSIS', sqa: 'QASE_SQA_ACCESSIBILITY_ANALYSIS', founder: 'QASE_FOUNDER_ACCESSIBILITY_ANALYSIS' },
		dependencies: [],
		optional: true,
		safeParallel: true,
		budget: { maxFindings: 200, timeoutMs: 15000 },
	}),
	Object.freeze({
		id: 'functional',
		title: 'Functional & Interaction Testing',
		phase: 7,
		bridge: 'functional',
		modes: ['qa', 'sqa', 'founder'],
		flags: { qa: 'QASE_QA_FUNCTIONAL_TESTS', sqa: 'QASE_SQA_FUNCTIONAL_TESTS', founder: 'QASE_FOUNDER_FUNCTIONAL_TESTS' },
		dependencies: ['inspection'],
		optional: true,
		safeParallel: false, // interaction module — serializes
		budget: { maxScenarios: 40, timeoutMs: 12000 },
	}),
	Object.freeze({
		id: 'dynamic',
		title: 'Dynamic DOM & Animation Testing',
		phase: 8,
		bridge: 'dynamic',
		modes: ['qa', 'sqa', 'founder'],
		flags: { qa: 'QASE_QA_DYNAMIC_TESTS', sqa: 'QASE_SQA_DYNAMIC_TESTS', founder: 'QASE_FOUNDER_DYNAMIC_TESTS' },
		dependencies: ['inspection'],
		optional: true,
		safeParallel: false, // interacts via the explorer hook
		budget: { maxEvents: 2000, timeoutMs: 10000 },
	}),
	Object.freeze({
		id: 'runtime',
		title: 'Network & Runtime Diagnostics',
		phase: 9,
		bridge: 'runtime',
		modes: ['qa', 'sqa', 'founder'],
		flags: { qa: 'QASE_QA_RUNTIME_DIAGNOSTICS', sqa: 'QASE_SQA_RUNTIME_DIAGNOSTICS', founder: 'QASE_FOUNDER_RUNTIME_DIAGNOSTICS' },
		dependencies: [],
		optional: true,
		safeParallel: true,
		budget: { maxEvents: 2000, timeoutMs: 8000 },
	}),
	Object.freeze({
		id: 'scenario-generation',
		title: 'AI Test Case Generation',
		phase: 10,
		bridge: null, // wired via serviceFactory on the 'report' bus event
		modes: ['qa'],
		flags: { qa: 'QASE_TEST_CASE_AUTOGEN', sqa: null, founder: null },
		dependencies: ['inspection'],
		optional: true,
		safeParallel: true,
		budget: { maxCases: 20, timeoutMs: 60000 },
	}),
	Object.freeze({
		id: 'bug-detection',
		title: 'Bug Detection & Evidence',
		phase: 11,
		bridge: null, // domIntelligence/bugDetection.js via serviceFactory
		modes: ['qa', 'sqa', 'founder'],
		flags: { qa: 'QASE_BUG_DETECTION', sqa: 'QASE_SQA_BUG_DETECTION', founder: 'QASE_FOUNDER_BUG_DETECTION' },
		dependencies: ['inspection'],
		optional: true,
		safeParallel: true,
		budget: { maxFindings: 500 },
	}),
]);

const BY_ID = new Map(MODULES.map(m => [m.id, m]));

export function moduleById(id) {
	return BY_ID.get(id) ?? null;
}

export function moduleIds() {
	return MODULES.map(m => m.id);
}

/** All modules that can attach to a given engine mode. */
export function modulesForMode(mode) {
	return MODULES.filter(m => m.modes.includes(mode));
}

/** Registry-integrity self-check (used by tests and startup diagnostics). */
export function validateRegistry() {
	const issues = [];
	const ids = new Set();
	for (const module of MODULES) {
		if (ids.has(module.id)) issues.push(`duplicate id ${module.id}`);
		ids.add(module.id);
		for (const dep of module.dependencies) {
			if (!BY_ID.has(dep)) issues.push(`${module.id} depends on unknown module ${dep}`);
		}
		if (!Array.isArray(module.modes) || module.modes.length === 0) issues.push(`${module.id} has no modes`);
		for (const [mode, flag] of Object.entries(module.flags)) {
			if (flag && !module.modes.includes(mode)) issues.push(`${module.id} flag for unlisted mode ${mode}`);
		}
	}
	// Cycle check (dependencies are few; DFS is fine)
	const visiting = new Set(), visited = new Set();
	const visit = id => {
		if (visited.has(id)) return;
		if (visiting.has(id)) { issues.push(`dependency cycle at ${id}`); return; }
		visiting.add(id);
		const m = BY_ID.get(id);
		if (m) for (const dep of m.dependencies) visit(dep);
		visiting.delete(id); visited.add(id);
	};
	for (const module of MODULES) visit(module.id);
	return { ok: issues.length === 0, issues };
}
