/**
 * Phase 12 · T5 — DOM Engine coverage derivation.
 *
 * Maps the run's existing coverage selection (session.scopeSelection — the
 * 10-value whitelist from public/qaScopeCatalog.js, already normalized
 * server-side by normalizeQaScopeSelection) to the set of DOM Engine
 * modules that run. No new input surface: the mapping is server-side
 * data, the UI stays exactly as it is.
 *
 * HONESTY CONTRACT
 * - A module excluded by coverage is EXCLUDED — never run, never counted.
 * - The reasons are human-readable and flow into the run's evidence so a
 *   skip is visible, never silent.
 * - enabled: false means the dom_engine scenario is not planned at all
 *   (default OFF — byte-identical to pre-Phase-12 behavior).
 */

/** Scope value → modules it justifies. One source of truth for the mapping. */
const SCOPE_TO_MODULES = {
	'desktop-layout': ['snapshot'],
	'mobile-layout': ['snapshot'],
	'ui-consistency': ['snapshot', 'css_layout'],
	'accessibility': ['css_layout']
};

/** Every module id the mapping can select (registry ids from modules.js). */
export const DOM_ENGINE_MODULE_IDS = ['snapshot', 'css_layout'];

/**
 * @param {string[]|undefined} scopeSelection normalized scope values
 *   (undefined = full sweep = full coverage).
 * @param {object} [options]
 * @param {boolean} [options.override] session.domEngine === true — forces
 *   the DOM Engine on with every available module regardless of scope.
 * @returns {{ enabled: boolean, modules: string[], reasons: string[] }}
 */
export function deriveDomEngineCoverage(scopeSelection, { override = false } = {}) {
	const reasons = [];
	if (override) {
		return { enabled: true, modules: [...DOM_ENGINE_MODULE_IDS], reasons: ['DOM Engine forced on by the session override flag.'] };
	}
	if (scopeSelection === undefined) {
		// Full sweep: undefined scope = the plain URL kickoff = test
		// everything. Both real modules run.
		return { enabled: true, modules: [...DOM_ENGINE_MODULE_IDS], reasons: ['Full coverage (no scope narrowing) — DOM Engine runs with all modules.'] };
	}
	if (!Array.isArray(scopeSelection) || scopeSelection.length === 0) {
		return { enabled: false, modules: [], reasons: ['No coverage selection — the DOM Engine stayed off.'] };
	}
	const selected = new Set(scopeSelection);
	const modules = new Set();
	for (const [scope, moduleIds] of Object.entries(SCOPE_TO_MODULES)) {
		if (selected.has(scope)) for (const id of moduleIds) modules.add(id);
	}
	if (modules.size === 0) {
		return { enabled: false, modules: [], reasons: [`Coverage selection (${scopeSelection.join(', ')}) does not include layout, consistency or accessibility concerns — the DOM Engine stayed off.`] };
	}
	// Honest reason per module: selected because of which scope values.
	for (const id of DOM_ENGINE_MODULE_IDS) {
		if (!modules.has(id)) {
			const justifiers = Object.entries(SCOPE_TO_MODULES).filter(([, ids]) => ids.includes(id)).map(([scope]) => scope);
			reasons.push(`DOM module '${id}' excluded: none of ${justifiers.join(', ')} selected.`);
		} else {
			const justifiers = Object.entries(SCOPE_TO_MODULES).filter(([scope, ids]) => ids.includes(id) && selected.has(scope)).map(([scope]) => scope);
			reasons.push(`DOM module '${id}' selected by coverage: ${justifiers.join(', ')}.`);
		}
	}
	return { enabled: true, modules: [...modules], reasons };
}

/**
 * Filters the module registry to a coverage-derived module id list.
 * Unknown ids are dropped (honest: only real modules run); the test
 * injection seam ({ modules: [...] }) passes through untouched.
 * @param {Array} registry AVAILABLE_DOM_MODULES (or an injected list)
 * @param {string[]} moduleIds coverage-derived ids
 * @returns {Array} descriptors whose id is in moduleIds, registry order
 */
export function filterModulesForCoverage(registry, moduleIds) {
	if (!Array.isArray(moduleIds) || moduleIds.length === 0) return [];
	const wanted = new Set(moduleIds);
	return registry.filter(module => wanted.has(module.id));
}
