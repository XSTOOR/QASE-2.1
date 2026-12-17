/**
 * Phase 12 · T5 — DOM Engine coverage derivation. Extended in Phase 13.1 to
 * honor the individual DOM module scope values (dom-inspection, dom-snapshots,
 * … from public/domScopeCatalog.js) and the dom-intelligence umbrella.
 *
 * HONESTY CONTRACT
 * - A module excluded by coverage is EXCLUDED — never run, never counted.
 * - The reasons are human-readable and flow into the run's evidence so a
 *   skip is visible, never silent.
 * - Unmet dependencies produce an explicit blocked reason (never silently
 *   dropped); the caller decides whether to block the run or record the
 *   reason (the QA start path surfaces blockers as validation messages).
 * - enabled: false means the dom_engine scenario is not planned at all
 *   (default OFF — byte-identical to pre-Phase-12 behavior for legacy runs).
 */

import { resolveDomScopeSelection } from '../../../public/domScopeCatalog.js';

/**
 * Scope value → modules it justifies. Legacy (pre-13.1) mapping kept
 * EXACTLY as it was so legacy selections are byte-compatible; the
 * individual DOM module scopes (dom-*) are resolved through
 * resolveDomScopeSelection instead.
 */
const SCOPE_TO_MODULES = {
	'desktop-layout': ['snapshot'],
	'mobile-layout': ['snapshot'],
	'ui-consistency': ['snapshot', 'css_layout'],
	'accessibility': ['css_layout']
};

/** Every module id the mapping can select (registry ids from modules.js). */
export const DOM_ENGINE_MODULE_IDS = ['snapshot', 'css_layout'];

const DOM_SCOPE_PREFIX = 'dom-';
const DOM_UMBRELLA = 'dom-intelligence';

/** DOM-module scope values present in a selection. */
function domScopesIn(scopeSelection) {
	if (!Array.isArray(scopeSelection)) return [];
	return scopeSelection.filter(value => value.startsWith(DOM_SCOPE_PREFIX) || value === DOM_UMBRELLA);
}

/**
 * @param {string[]|undefined} scopeSelection normalized scope values
 *   (undefined = full sweep = full coverage).
 * @param {object} [options]
 * @param {boolean} [options.override] session.domEngine === true — forces
 *   the DOM Engine on with every available module regardless of scope.
 * @returns {{ enabled: boolean, modules: string[], reasons: string[],
 *   blockers: string[], coverageChoice: Object<string,boolean>|null }}
 *   blockers: dependency-validation failures for the DOM scope values
 *   (Phase 13.1) — human-readable, surfaced to the run start path.
 */
export function deriveDomEngineCoverage(scopeSelection, { override = false } = {}) {
	const reasons = [];
	if (override) {
		return { enabled: true, modules: [...DOM_ENGINE_MODULE_IDS], reasons: ['DOM Engine forced on by the session override flag.'], blockers: [], coverageChoice: null };
	}
	if (scopeSelection === undefined) {
		// Full sweep: undefined scope = the plain URL kickoff = test
		// everything. Both real modules run.
		return { enabled: true, modules: [...DOM_ENGINE_MODULE_IDS], reasons: ['Full coverage (no scope narrowing) — DOM Engine runs with all modules.'], blockers: [], coverageChoice: null };
	}
	if (!Array.isArray(scopeSelection) || scopeSelection.length === 0) {
		return { enabled: false, modules: [], reasons: ['No coverage selection — the DOM Engine stayed off.'], blockers: [], coverageChoice: null };
	}

	const domScopes = domScopesIn(scopeSelection);
	const domResolution = domScopes.length
		? resolveDomScopeSelection(scopeSelection)
		: null;

	const selected = new Set(scopeSelection);
	const modules = new Set();
	// Legacy mapping first (byte-compatible reasons below).
	for (const [scope, moduleIds] of Object.entries(SCOPE_TO_MODULES)) {
		if (selected.has(scope)) for (const id of moduleIds) modules.add(id);
	}
	// Phase 13.1: validated DOM scope values add their modules.
	if (domResolution) {
		for (const id of domResolution.selectedModuleIds) {
			if (DOM_ENGINE_MODULE_IDS.includes(id)) modules.add(id);
		}
	}

	if (modules.size === 0) {
		const reason = domResolution && domResolution.inScope
			? 'DOM scope selected, but none of the requested modules map to the Phase 12 DOM Engine execution surface (snapshot, css_layout) — the DOM Engine stayed off. Other DOM phases honor their own flags.'
			: `Coverage selection (${scopeSelection.join(', ')}) does not include layout, consistency or accessibility concerns — the DOM Engine stayed off.`;
		return { enabled: false, modules: [], reasons: [reason], blockers: domResolution?.blockers ?? [], coverageChoice: null };
	}

	// Honest reason per module: selected because of which scope values.
	for (const id of DOM_ENGINE_MODULE_IDS) {
		if (!modules.has(id)) {
			const justifiers = Object.entries(SCOPE_TO_MODULES).filter(([, ids]) => ids.includes(id)).map(([scope]) => scope);
			reasons.push(`DOM module '${id}' excluded: none of ${justifiers.join(', ')} selected.`);
		} else {
			const justifiers = Object.entries(SCOPE_TO_MODULES).filter(([scope, ids]) => ids.includes(id) && selected.has(scope)).map(([scope]) => scope);
			if (justifiers.length) {
				reasons.push(`DOM module '${id}' selected by coverage: ${justifiers.join(', ')}.`);
			} else {
				reasons.push(`DOM module '${id}' selected by DOM scope selection.`);
			}
		}
	}
	// Phase 13.1 dependency notes for non-executor DOM phases (documented,
	// not executed by the dom_engine scenario — each honors its own flags).
	if (domResolution) {
		for (const entry of domResolution.modules) {
			if (entry.blocked) reasons.push(entry.reason);
		}
	}

	// coverageChoice: module-id → true/false for the orchestrator's config
	// (keys are registry ids; only modules with an executable surface in this
	// run are expressed — inspection is implied true when any module runs).
	const coverageChoice = {};
	if (domResolution) {
		for (const id of domResolution.selectedModuleIds) coverageChoice[id] = true;
		for (const id of domResolution.requestedModuleIds) if (coverageChoice[id] !== true) coverageChoice[id] = false;
	}

	return { enabled: true, modules: [...modules], reasons, blockers: domResolution?.blockers ?? [], coverageChoice };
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
