/**
 * DOM module scope catalog & dependency validation — shared by the frontend
 * coverage picker, the API and the QA engine (same import pattern as
 * qaScopeCatalog.js, so the DOM coverage values have exactly one definition).
 *
 * HONESTY CONTRACT
 * - The dependency graph mirrors the REAL engine architecture
 *   (server/domIntelligence/orchestration/registry.js +
 *   server/qa/dom/modules.js). Modules that do not exist as executable
 *   surfaces are marked unavailable and NEVER silently run.
 * - A scope value whose module cannot run (missing dependency, unavailable
 *   module) produces an explicit blocked reason. Never a silent skip.
 * - Legacy scope values behave exactly as before Phase 13.1.
 */

/**
 * DOM module descriptors. `moduleId` is the DOM Engine registry id (the
 * orchestrator vocabulary). `scope` is the coverage value the user selects.
 * `available` reflects the ACTUAL executable surface today:
 *   - 'dom-inspection'   → the shared inspection pass exists (server/dom/)
 *   - 'dom-snapshots'    → snapshot module (server/qa/dom/modules.js)
 *   - 'dom-css-layout'   → css_layout module (server/qa/dom/modules.js)
 *   - 'dom-accessibility'→ the Phase 07 a11y executor + bridge
 *   - 'dom-dynamic'      → dynamic bridge (server/dynamic/) — env-flag gated
 *   - 'dom-runtime'      → runtime bridge (server/runtime/) — env-flag gated
 *   - 'dom-interactions' → functional bridge (server/qa engine functionalTests)
 *   - 'dom-shadow-frames'→ context service (server/dom/contextService.js) —
 *                          covered BY inspection, not separately selectable
 *                          as a distinct executable module (documented below)
 *   - 'dom-testgen'      → Phase 11 generation (review-gated, post-run bus)
 *   - 'dom-bug-detection'→ Phase 11/12 detection services (opt-in flags)
 *
 * The dependency edges below mirror server/domIntelligence/orchestration/
 * registry.js EXACTLY: functional, dynamic, scenario-generation and
 * bug-detection require inspection; snapshot, layout, accessibility and
 * runtime have no hard dependency. Never invent stricter dependencies than
 * the real engine enforces.
 */
export const DOM_MODULE_OPTIONS = [
	{
		value: 'dom-inspection',
		label: 'DOM inspection: element tree, attributes, selectors and fingerprints, including shadow DOM and frames',
		friendly: 'DOM Inspection',
		group: 'dom',
		moduleId: 'inspection',
		available: true,
		dependencies: [],
		description: 'Inspects live DOM state, element identities and nested contexts (shadow roots, iframes).'
	},
	{
		value: 'dom-snapshots',
		label: 'DOM snapshots and change detection at configurable checkpoints with before/after diff reports',
		friendly: 'DOM Snapshot & Change Detection',
		group: 'dom',
		moduleId: 'snapshot',
		available: true,
		dependencies: [],
		description: 'Captures DOM state at checkpoints and reports added/removed/modified elements.'
	},
	{
		value: 'dom-css-layout',
		label: 'CSS and layout analysis: overlaps, clipping, overflow, alignment, responsive failures, visual baselines',
		friendly: 'CSS & Layout Analysis',
		group: 'dom',
		moduleId: 'css_layout',
		available: true,
		dependencies: [],
		description: 'Measures computed styles and geometry to detect measurable layout defects.'
	},
	{
		value: 'dom-accessibility',
		label: 'accessibility analysis: axe-core scans, ARIA/names/forms/keyboard, WCAG mapping',
		friendly: 'Accessibility Analysis (DOM)',
		group: 'dom',
		moduleId: 'accessibility',
		available: true,
		dependencies: [],
		description: 'Automated accessibility scans with WCAG-mapped findings and honest manual-review states.'
	},
	{
		value: 'dom-interactions',
		label: 'DOM-based interaction testing: form interactions and functional scenarios on real elements',
		friendly: 'DOM Interaction Testing',
		group: 'dom',
		moduleId: 'functional',
		available: true,
		dependencies: ['inspection'],
		description: 'Executes non-destructive interaction scenarios against identified DOM elements.'
	},
	{
		value: 'dom-dynamic',
		label: 'dynamic DOM and animation testing: MutationObserver events, SPA route changes, noise filtering',
		friendly: 'Dynamic DOM & Animation Testing',
		group: 'dom',
		moduleId: 'dynamic',
		available: true,
		dependencies: ['inspection'],
		description: 'Observes dynamic content changes and distinguishes them from defects.'
	},
	{
		value: 'dom-runtime',
		label: 'network, events and runtime validation: console errors, network failures, runtime exceptions correlation',
		friendly: 'Network & Runtime Validation',
		group: 'dom',
		moduleId: 'runtime',
		available: true,
		dependencies: [],
		description: 'Collects and correlates network/runtime events with DOM evidence.'
	},
	{
		value: 'dom-testgen',
		label: 'AI-based DOM test case generation with review workflow (generated cases are never auto-approved)',
		friendly: 'AI DOM Test Case Generation',
		group: 'dom',
		moduleId: 'scenario-generation',
		available: true,
		dependencies: ['inspection'],
		description: 'Generates DOM test cases from real inspection context; review-gated before execution.'
	},
	{
		value: 'dom-bug-detection',
		label: 'bug detection and evidence collection across DOM findings, with duplicate prevention',
		friendly: 'Bug Detection & Evidence',
		group: 'dom',
		moduleId: 'bug-detection',
		available: true,
		dependencies: ['inspection'],
		description: 'Aggregates verified DOM findings and evidence for the Bug Tracker (opt-in filing).'
	}
];

/**
 * Shadow DOM & frames: part of the DOM inspection pass and the Phase 04
 * context service — there is no separate executable module for it. It is
 * included automatically whenever DOM inspection runs. Kept as a documented
 * value so the UI can show it as a capability, never as an independent module.
 */
export const DOM_INCLUDED_CAPABILITIES = [
	{
		value: 'dom-shadow-frames',
		friendly: 'Shadow DOM & Frames (included with DOM Inspection)',
		description: 'Shadow roots and iframes are inspected as part of DOM inspection — no separate module.',
		moduleId: 'inspection'
	}
];

/** Scope values that map onto DOM modules (for whitelist/normalization use). */
export const DOM_SCOPE_VALUES = DOM_MODULE_OPTIONS.map(option => option.value);

const DOM_OPTION_BY_VALUE = new Map(DOM_MODULE_OPTIONS.map(option => [option.value, option]));

/**
 * Resolve a scope selection against the DOM module dependency graph.
 *
 * @param {string[]|undefined} scopeSelection normalized scope values
 *   (undefined = full sweep → all DOM modules in scope, no blocking).
 * @returns {{
 *   inScope: boolean,
 *   modules: Array<{value:string, moduleId:string, available:boolean,
 *                   blocked:boolean, reason:string, dependencies:string[]}>,
 *   blockers: string[],
 *   selectedModuleIds: string[],
 *   requestedModuleIds: string[],
 *   notes: string[]
 * }}
 * - modules: one entry per DOM scope value in the selection (or per DOM
 *   module when scope is undefined), each with its honest reason.
 * - blockers: human-readable reasons for values that CANNOT run. The QA
 *   start path treats any non-empty blockers as a validation failure for
 *   the affected modules — never a silent skip.
 * - requestedModuleIds: module ids the user asked for.
 * - selectedModuleIds: module ids that actually pass validation (deps met).
 */
export function resolveDomScopeSelection(scopeSelection, { umbrellaSelected = false } = {}) {
	const notes = [];
	const blockers = [];
	const selectedModuleIds = [];
	const requestedModuleIds = [];
	const modules = [];

	if (scopeSelection === undefined) {
		// Full sweep: every DOM module is in scope. Dependencies are
		// implicitly satisfied (full sweep includes inspection), so nothing
		// blocks; the orchestrator still honors env flags per module.
		for (const option of DOM_MODULE_OPTIONS) {
			modules.push({ value: option.value, moduleId: option.moduleId, available: option.available, blocked: false, reason: 'full coverage (no scope narrowing)', dependencies: option.dependencies });
			selectedModuleIds.push(option.moduleId);
			requestedModuleIds.push(option.moduleId);
		}
		return { inScope: true, modules, blockers, selectedModuleIds, requestedModuleIds, notes: ['Full coverage — all DOM modules in scope; per-module env flags still apply.'] };
	}

	const scopes = Array.isArray(scopeSelection) ? scopeSelection : [];
	const selected = new Set(scopes);
	const umbrella = umbrellaSelected || selected.has('dom-intelligence');

	// The umbrella maps to every DOM module.
	if (umbrella) {
		for (const option of DOM_MODULE_OPTIONS) {
			selected.add(option.value);
		}
		notes.push("DOM Intelligence umbrella selected — every DOM module is in scope (individual scopes below may deselect).");
	}

	const requested = DOM_MODULE_OPTIONS.filter(option => selected.has(option.value));
	const requestedIds = new Set(requested.map(option => option.moduleId));

	for (const option of requested) {
		requestedModuleIds.push(option.moduleId);
		// Dependency check against the actual selection: a dependency counts
		// as met when its module is also selected (or was implied by the
		// umbrella / full sweep).
		const unmet = option.dependencies.filter(dep => !requestedIds.has(dep));
		if (unmet.length > 0) {
			const reason = `DOM module '${option.friendly}' cannot run: it requires ${unmet.join(' and ')}, which is not selected.`;
			blockers.push(reason);
			modules.push({ value: option.value, moduleId: option.moduleId, available: option.available, blocked: true, reason, dependencies: option.dependencies });
		} else if (!option.available) {
			const reason = `DOM module '${option.friendly}' is not available in this deployment.`;
			blockers.push(reason);
			modules.push({ value: option.value, moduleId: option.moduleId, available: false, blocked: true, reason, dependencies: option.dependencies });
		} else {
			const depNote = option.dependencies.length ? ` (requires ${option.dependencies.join(', ')} — selected)` : '';
			modules.push({ value: option.value, moduleId: option.moduleId, available: true, blocked: false, reason: `selected by coverage${depNote}`, dependencies: option.dependencies });
			selectedModuleIds.push(option.moduleId);
		}
	}

	return {
		inScope: requested.length > 0,
		modules,
		blockers,
		selectedModuleIds,
		requestedModuleIds,
		notes
	};
}

/** DOM scope dependency hint for UI rendering: value → dependency friendly names. */
export function domScopeDependencyHints() {
	const byModule = new Map(DOM_MODULE_OPTIONS.map(option => [option.moduleId, option]));
	const hints = {};
	for (const option of DOM_MODULE_OPTIONS) {
		if (option.dependencies.length === 0) continue;
		hints[option.value] = option.dependencies
			.map(dep => byModule.get(dep)?.friendly ?? dep)
			.join(', ');
	}
	return hints;
}
