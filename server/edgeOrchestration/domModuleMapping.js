/**
 * P13-3 (#24991): DOM Intelligence module selection → Edge orchestration
 * module ids, with dependency auto-include.
 *
 * The QA-run launcher collects a DOM module selection (session.domModuleSelection,
 * 10 DOM_INTELLIGENCE_MODULE_IDS values). The Prompt A orchestration engine
 * speaks its own registry vocabulary (EDGE-01..EDGE-11, server/edgeOrchestration/
 * edgeModuleRegistry.js). This module is the ONE bridge between them:
 *
 *   1. maps each selected DOM module to the Edge module(s) that produce it
 *      (audit Table C, docs/phase-13-integration-audit.md §5 — D7: that
 *      document is the single source of truth for this mapping);
 *   2. auto-includes required dependencies transitively (planner §5 /
 *      view §16.2 semantics — selected modules NEVER run without their deps);
 *   3. returns the modules array for edgeOrchestrator.start({ modules }),
 *      or undefined (= full sweep) when nothing maps.
 *
 * Pure: no IO, no clock, no registry build. Unknown ids are dropped, never
 * invented; mapping is additive so a mapping miss degrades to "module not
 * orchestrated this run" — never a fabricated execution.
 */

import { EDGE_MODULE_ROWS, getEdgeModuleRow } from './edgeModuleRegistry.js';

export const DOM_TO_EDGE_MODULE_MAP = Object.freeze({
	// DOM inspection → EDGE-02 DOM Inspection (Table C 'content', 'seo', 'dom').
	inspection: ['EDGE-02'],
	// Snapshots & change detection → EDGE-04 Snapshot and Change Detection.
	snapshot: ['EDGE-04'],
	// CSS & layout → EDGE-05 CSS and Layout Analysis.
	layout: ['EDGE-05'],
	// Accessibility → EDGE-06 Accessibility Analysis.
	accessibility: ['EDGE-06'],
	// Functional & interaction → EDGE-07 Interaction Testing (covers
	// functional/navigation/forms categories).
	functional: ['EDGE-07'],
	interaction: ['EDGE-07'],
	// Dynamic DOM & animation → EDGE-08 Dynamic DOM and Animation Monitoring.
	dynamic: ['EDGE-08'],
	// Network & runtime → EDGE-09 Network and Runtime Validation.
	runtime: ['EDGE-09'],
	// AI test generation → EDGE-10 AI Test Generation (staged-for-review,
	// generated ≠ executed — the engine's own contract, unchanged here).
	'scenario-generation': ['EDGE-10'],
	// Bug detection & evidence → EDGE-11 Bug Detection and Evidence.
	'bug-detection': ['EDGE-11'],
});

/**
 * Fixed-point dependency auto-include (§16.2 semantics): every selected
 * module brings its transitive requiredDeps. Mirrors the O7 view's
 * withDependencies so server and browser agree on what a selection means.
 *
 * @param {string[]} selected - Edge module ids (already mapped)
 * @returns {{ selected: string[], autoIncluded: string[] }}
 */
export function withEdgeDependencies(selected) {
	const chosen = new Set();
	const auto = [];
	for (const id of selected ?? []) {
		if (getEdgeModuleRow(id)) chosen.add(id);
	}
	// Fixed point: add deps until stable (transitive chains).
	let grew = true;
	while (grew) {
		grew = false;
		for (const id of [...chosen]) {
			const row = getEdgeModuleRow(id);
			for (const dep of row?.requiredDeps ?? []) {
				if (!chosen.has(dep)) {
					chosen.add(dep);
					auto.push(dep);
					grew = true;
				}
			}
		}
	}
	return { selected: [...chosen], autoIncluded: [...new Set(auto)] };
}

/**
 * Map a DOM module selection (launcher vocabulary) to the Edge orchestration
 * modules for this run.
 *
 * @param {string[]|undefined} domModuleSelection - normalized launcher values
 * @returns {{ modules: string[]|undefined, autoIncluded: string[], dropped: string[] }}
 *   modules: undefined = full sweep (no narrowing — the engine default);
 *   modules: [] = nothing requested (empty plan; caller decides honesty);
 *   modules: [...] = the mapped + dependency-included module ids.
 */
export function domSelectionToEdgeModules(domModuleSelection) {
	if (!Array.isArray(domModuleSelection) || !domModuleSelection.length) {
		// No selection = engine default (full sweep) — same contract as the
		// O7 view (empty selection is not a narrowing).
		return { modules: undefined, autoIncluded: [], dropped: [] };
	}
	const mapped = [];
	const dropped = [];
	for (const domModule of domModuleSelection) {
		const edgeIds = DOM_TO_EDGE_MODULE_MAP[domModule];
		if (edgeIds) {
			for (const id of edgeIds) if (!mapped.includes(id)) mapped.push(id);
		} else {
			dropped.push(domModule);
		}
	}
	const { selected, autoIncluded } = withEdgeDependencies(mapped);
	return { modules: selected, autoIncluded, dropped };
}

/**
 * Whether a session's engine pins the branded Edge orchestration surface.
 * 'edge' engineId arises via engineOverride 'edge' (cross-browser fan-out
 * sub-executions) — the orchestration cycle arms only for those sessions.
 * Chromium/Safari/Firefox runs never enter the cycle.
 */
export function isEdgeOrchestrationEligible(session) {
	return session?.engine === 'edge' || session?.engineOverride === 'edge';
}
