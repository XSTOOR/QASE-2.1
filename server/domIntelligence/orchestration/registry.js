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
 *
 *   Registry-contract fields (REQUIRED PROMPT A §3 — added #22952):
 *   description   one-sentence purpose, human-readable
 *   priority      execution priority (lower = earlier within a wave)
 *   errorConfig   { retryMax, retryBackoffMs } — recovery policy defaults
 *   inputSchema   descriptor of the module's input contract (shape only)
 *   outputSchema  descriptor of the module's output contract (DOMModuleResult
 *                 fields the module populates) — shallow-validated at plan time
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
		description: 'Extracts the structured DOM inventory (elements, selectors, fingerprints) from the live page once per generation and shares it with every other module.',
		priority: 10,
		errorConfig: { retryMax: 2, retryBackoffMs: 250 },
		inputSchema: { browser: 'object', url: 'string', limits: 'object' },
		outputSchema: { status: 'string', startedAt: 'number', completedAt: 'number', checks: 'object', limitations: 'array' },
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
		description: 'Captures bounded DOM snapshots with stable fingerprints and detects changes between them across the run.',
		priority: 20,
		errorConfig: { retryMax: 2, retryBackoffMs: 250 },
		inputSchema: { browser: 'object', policy: 'object', budget: 'object' },
		outputSchema: { status: 'string', checks: 'object', evidenceIds: 'array', limitations: 'array' },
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
		description: 'Analyzes computed CSS and layout geometry for overflow, clipping and viewport defects using shared inspection data.',
		priority: 30,
		errorConfig: { retryMax: 2, retryBackoffMs: 250 },
		inputSchema: { browser: 'object', inspection: 'object', budget: 'object' },
		outputSchema: { status: 'string', checks: 'object', findings: 'array', limitations: 'array' },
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
		description: 'Runs axe-core accessibility analysis against the live page and reports violations with severity.',
		priority: 40,
		errorConfig: { retryMax: 2, retryBackoffMs: 250 },
		inputSchema: { browser: 'object', budget: 'object' },
		outputSchema: { status: 'string', checks: 'object', findings: 'array', evidenceIds: 'array' },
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
		description: 'Executes approved interaction scenarios (click/fill/select/navigation verbs) with pre-interaction validation and evidence capture.',
		priority: 50,
		errorConfig: { retryMax: 0, retryBackoffMs: 0 },
		inputSchema: { browser: 'object', inspection: 'object', scenarios: 'array' },
		outputSchema: { status: 'string', checks: 'object', findings: 'array', evidenceIds: 'array', errors: 'array' },
	}),
	Object.freeze({
		id: 'interaction',
		title: 'Unified DOM Interaction Testing',
		phase: 7.5,
		bridge: 'interaction',
		modes: ['qa', 'sqa', 'founder'],
		flags: { qa: 'QASE_QA_INTERACTION_TESTS', sqa: 'QASE_SQA_INTERACTION_TESTS', founder: 'QASE_FOUNDER_INTERACTION_TESTS' },
		dependencies: ['inspection'],
		optional: true,
		safeParallel: false, // interaction module — serializes
		budget: { maxSteps: 200, timeoutMs: 120000 },
		description: 'Executes unified interaction steps (click/fill/type/select/hover/keyboard/navigation) across engines with per-step evidence, bounded budgets and guard refusals.',
		priority: 55,
		errorConfig: { retryMax: 0, retryBackoffMs: 0 },
		inputSchema: { browser: 'object', inspection: 'object', budget: 'object' },
		outputSchema: { status: 'string', checks: 'object', steps: 'array', evidenceIds: 'array', errors: 'array' },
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
		description: 'Monitors dynamic DOM mutations, SPA route changes and animations, and classifies unexpected UI behavior as defects.',
		priority: 60,
		errorConfig: { retryMax: 0, retryBackoffMs: 0 },
		inputSchema: { browser: 'object', inspection: 'object', budget: 'object' },
		outputSchema: { status: 'string', checks: 'object', findings: 'array', evidenceIds: 'array' },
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
		description: 'Harvests network requests, console errors and runtime diagnostics and correlates them with interactions by confidence level.',
		priority: 70,
		errorConfig: { retryMax: 2, retryBackoffMs: 250 },
		inputSchema: { browser: 'object', budget: 'object' },
		outputSchema: { status: 'string', checks: 'object', findings: 'array', vocabulary: 'object', limitations: 'array' },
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
		description: 'Generates draft DOM test cases from inspection and monitoring context via the AI gateway, subject to human review before execution.',
		priority: 80,
		errorConfig: { retryMax: 1, retryBackoffMs: 500 },
		inputSchema: { inspection: 'object', context: 'object', budget: 'object' },
		outputSchema: { status: 'string', checks: 'object', findings: 'array', limitations: 'array' },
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
		description: 'Merges module findings into verified bug candidates with reproduction steps and consolidated evidence references.',
		priority: 90,
		errorConfig: { retryMax: 1, retryBackoffMs: 250 },
		inputSchema: { phaseReports: 'object', findings: 'array', evidence: 'object' },
		outputSchema: { status: 'string', checks: 'object', findings: 'array', evidenceIds: 'array' },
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
		// REQUIRED PROMPT A §3 registry contract (#22952).
		if (typeof module.description !== 'string' || module.description.length < 10) issues.push(`${module.id} missing description`);
		if (!Number.isInteger(module.priority)) issues.push(`${module.id} missing integer priority`);
		const ec = module.errorConfig;
		if (!ec || !Number.isInteger(ec.retryMax) || ec.retryMax < 0 || !Number.isInteger(ec.retryBackoffMs) || ec.retryBackoffMs < 0) issues.push(`${module.id} missing errorConfig`);
		for (const schemaKey of ['inputSchema', 'outputSchema']) {
			const schema = module[schemaKey];
			if (!schema || typeof schema !== 'object' || Array.isArray(schema) || Object.keys(schema).length === 0) {
				issues.push(`${module.id} missing ${schemaKey}`);
			} else {
				for (const [field, kind] of Object.entries(schema)) {
					if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(field)) issues.push(`${module.id}.${schemaKey} invalid field name ${field}`);
					if (!['string', 'number', 'boolean', 'object', 'array'].includes(kind)) issues.push(`${module.id}.${schemaKey}.${field} invalid kind ${kind}`);
				}
			}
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
