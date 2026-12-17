/**
 * QA scope catalogue — shared by the frontend launcher, the API and the
 * reports. Server code imports this file directly (same pattern as
 * questionPresentation.js), so scope values have exactly one definition.
 *
 * Phase 13.1: individual DOM module scope values live here (whitelist +
 * labels) while their dependency graph and module mapping live in
 * domScopeCatalog.js — one definition each, no duplication.
 */

import { DOM_SCOPE_VALUES } from './domScopeCatalog.js';
import { NETWORK_RUNTIME_CATEGORY, NETWORK_RUNTIME_SCOPE_VALUE } from './networkRuntimeScope.js';
import { EDGE_DYN_CATEGORY, EDGE_DYN_SCOPE_VALUE } from './edgeDynScope.js';
import { BACKEND_DB_CATEGORY, BACKEND_DB_SCOPE_VALUE } from './backendScope.js';
import { UI_CONSISTENCY_CATEGORY, UI_CONSISTENCY_SCOPE_VALUE } from './uiConsistencyScope.js';

/** Canonical scope option order (matches the Coverage selection UI). */
export const QA_SCOPE_OPTIONS = [
	{ value: 'desktop-layout', label: 'desktop layout and responsive behaviour across viewport widths', friendly: 'Desktop layout & responsive behaviour', group: 'uiux' },
	{ value: 'mobile-layout', label: 'mobile layout using an emulated phone viewport', friendly: 'Mobile layout', group: 'uiux' },
	{ value: 'ui-consistency', label: 'UI consistency: buttons, fonts, colors, spacing, forms, cards and navigation rendered consistently across pages', friendly: 'UI consistency', group: 'uiux' },
	{ value: 'content-validation', label: 'content and text validation: displayed text, labels, headings, messages and placeholders correct, readable, properly presented', friendly: 'Content & text validation', group: 'uiux' },
	{ value: 'browser-compatibility', label: 'cross-browser behaviour on the selected browser engines', friendly: 'Browser compatibility', group: 'uiux' },
	{ value: 'dom-intelligence', label: 'DOM Intelligence Engine phases (DOM inspection, snapshots, layout, accessibility, functional, dynamic, runtime) when their flags are enabled', friendly: 'DOM Intelligence', group: 'uiux' },
	{ value: 'dom-inspection', label: 'DOM inspection: element tree, attributes, selectors, fingerprints, shadow DOM and frames', friendly: 'DOM Inspection', group: 'uiux' },
	{ value: 'dom-snapshots', label: 'DOM snapshots and change detection at configurable checkpoints with diff reports', friendly: 'DOM Snapshot & Change Detection', group: 'uiux' },
	{ value: 'dom-css-layout', label: 'CSS and layout analysis: overlaps, clipping, overflow, alignment, responsive failures', friendly: 'CSS & Layout Analysis', group: 'uiux' },
	{ value: 'dom-accessibility', label: 'accessibility analysis: axe-core scans, ARIA, names, forms, keyboard, WCAG mapping', friendly: 'Accessibility Analysis (DOM)', group: 'uiux' },
	{ value: 'dom-interactions', label: 'DOM-based interaction testing: form interactions and functional scenarios', friendly: 'DOM Interaction Testing', group: 'uiux' },
	{ value: 'dom-dynamic', label: 'dynamic DOM and animation testing: mutation events, SPA route changes, noise filtering', friendly: 'Dynamic DOM & Animation Testing', group: 'uiux' },
	{ value: 'dom-runtime', label: 'network, events and runtime validation with DOM correlation', friendly: 'Network & Runtime Validation', group: 'uiux' },
	{ value: 'dom-testgen', label: 'AI-based DOM test case generation with review workflow', friendly: 'AI DOM Test Case Generation', group: 'uiux' },
	{ value: 'dom-bug-detection', label: 'bug detection and evidence collection across DOM findings', friendly: 'Bug Detection & Evidence', group: 'uiux' },
	// PHASE 10N (#24353): top-level QA Run category "Microsoft Edge Network &
	// Runtime Validation". Subcategory ids/labels come from
	// server/networkRuntime/scope.js — single definition (imported above);
	// this entry makes the parent selectable in the coverage UI and the
	// scope whitelist, and carries the subcategory list for rendering.
	NETWORK_RUNTIME_CATEGORY,
	// PHASE 09 (#24366): top-level QA Run category "Microsoft Edge Dynamic
	// DOM & Animation Testing" — 20 subcategories defined in
	// public/edgeDynScope.js (single definition; the server-side helper
	// server/edgeDyn/scope.js re-exports them). Edge-gated at the API:
	// a non-empty selection requires an Edge environment.
	EDGE_DYN_CATEGORY,
	{ value: 'forms', label: 'forms and input validation (required fields, invalid input handling, submission feedback)', friendly: 'Functional Testing (forms & input validation)', group: 'other' },
	{ value: 'console-errors', label: 'console errors and failed network requests while browsing', friendly: 'Console & Network Health', group: 'other' },
	{ value: 'navigation', label: 'navigation and internal links (broken links, dead ends, back-navigation)', friendly: 'Navigation & Links', group: 'other' },
	{ value: 'accessibility', label: 'accessibility basics (labels, contrast, keyboard reachability, focus visibility)', friendly: 'Accessibility Testing', group: 'other' },
	{ value: 'security', label: 'security basics (header presence, cookie flags, XSS reflection, SQL injection error signatures) using the security_check tool', friendly: 'Security Testing', group: 'other' },
	// UCB-08 (#24467): top-level QA Run category "Backend & Database
	// Validation" — 4 subcategories defined in public/backendScope.js
	// (single definition; server-side helper re-exports). Env-gated at the
	// API: selection requires QASE_BACKEND_VALIDATION='true' plus an
	// authorized test database.
	BACKEND_DB_CATEGORY,
	// UIC-01 (#24543): top-level QA Run category "Cross-Page UI
	// Consistency" — 20 subcategories defined in
	// public/uiConsistencyScope.js (single definition; the server-side
	// helper server/qa/uiConsistencyScope.js re-exports). Distinct from the
	// legacy page-level 'ui-consistency' scope (untouched). Env-gated at the
	// API: selection requires QASE_UI_CONSISTENCY_VALIDATION='true'.
	UI_CONSISTENCY_CATEGORY
];

/** Scope values that are UI-level aliases for other controls, never sent to the agent. */
export const BROWSER_ONLY_SCOPE_VALUES = ['browser-compatibility'];

/**
 * Engine-side scope categories (#24353/#24366): like the DOM module scopes,
 * these gate engine behavior (network-runtime monitoring, Edge dynamic DOM
 * passes) rather than the agent's kickoff instruction. They must not widen
 * the full-sweep heuristic — a legacy 9-category selection stays a full
 * sweep (null kickoff), and neither category appears in the kickoff message.
 */
export const ENGINE_SIDE_SCOPE_VALUES = [NETWORK_RUNTIME_SCOPE_VALUE, EDGE_DYN_SCOPE_VALUE, BACKEND_DB_SCOPE_VALUE, UI_CONSISTENCY_SCOPE_VALUE];

/**
 * Builds the kickoff instruction from the checked scope options.
 * - full sweep (all options, or no selection given) → null, meaning the plain
 *   URL is the whole kickoff and the agent tests everything.
 * - empty selection → null as well; the launcher guards against it and asks
 *   the user to check at least one item.
 * - anything in between → "Test this website, focusing on: …"
 */
export function buildQaKickoffMessage(values) {
	// DOM module scopes are engine-side capabilities — the agent instruction
	// never lists them individually (only the umbrella's descriptive label).
	const agentOptions = QA_SCOPE_OPTIONS.filter(option => !BROWSER_ONLY_SCOPE_VALUES.includes(option.value)
		&& !ENGINE_SIDE_SCOPE_VALUES.includes(option.value));
	const domScopeValues = DOM_SCOPE_VALUES;
	const nonDomAgentOptions = agentOptions.filter(option => !domScopeValues.includes(option.value));
	const selected = new Set(values ?? agentOptions.map(option => option.value));
	const chosen = agentOptions.filter(option => selected.has(option.value));
	if (chosen.length === 0) return null;
	// Full sweep: every agent-facing (non-DOM-module) option selected → the
	// plain URL is the whole kickoff. DOM module scopes ride the engine, not
	// the agent, so they neither widen nor narrow the kickoff; selecting all
	// legacy options (with or without the umbrella / DOM scopes) is the same
	// full sweep as before the DOM scopes existed.
	const agentFacing = nonDomAgentOptions.filter(option => option.value !== 'dom-intelligence');
	if (agentFacing.every(option => selected.has(option.value))) return null;
	const nonDomChosen = chosen.filter(option => !domScopeValues.includes(option.value) || option.value === 'dom-intelligence');
	if (nonDomChosen.length === 0) {
		const umbrella = chosen.find(option => option.value === 'dom-intelligence');
		return umbrella ? `Test this website, focusing on: ${umbrella.label}.` : null;
	}
	const parts = nonDomChosen.map(option => option.label).join('; ');
	return `Test this website, focusing on: ${parts}.`;
}

/**
 * Server-side whitelist/normalizer for persisted scope selections.
 * Unknown values are dropped; duplicates collapse; anything invalid returns
 * undefined so the run behaves exactly like a legacy run without scope.
 */
export function normalizeQaScopeSelection(values) {
	let input = values;
	if (typeof input === 'string') {
		// Tolerate raw JSON strings from non-pg drivers / serialized snapshots.
		try { input = JSON.parse(input); } catch { return undefined; }
	}
	if (!Array.isArray(input)) return undefined;
	const known = new Set(QA_SCOPE_OPTIONS.map(option => option.value));
	const out = [];
	for (const value of input) {
		if (typeof value === 'string' && known.has(value) && !out.includes(value)) out.push(value);
	}
	return out;
}

/**
 * DOM Intelligence per-module selection (REQUIRED PROMPT A §11, #22953).
 *
 * The registry module ids the launcher may select. Mirrors
 * server/domIntelligence/orchestration/registry.js (the registry is the
 * source of truth; this list must be updated in step with it).
 */
export const DOM_INTELLIGENCE_MODULE_IDS = [
	'inspection',
	'snapshot',
	'layout',
	'accessibility',
	'functional',
	'interaction',
	'dynamic',
	'runtime',
	'scenario-generation',
	'bug-detection'
];

/**
 * Normalizes a per-module DOM Intelligence selection from the launcher.
 * Unknown ids are dropped; duplicates collapse; an empty/invalid result
 * returns undefined (no narrowing — flags and scope selection remain the
 * only enablement surfaces, default-ON behavior unchanged).
 */
export function normalizeDomModuleSelection(values) {
	let input = values;
	if (typeof input === 'string') {
		try { input = JSON.parse(input); } catch { return undefined; }
	}
	if (!Array.isArray(input)) return undefined;
	const known = new Set(DOM_INTELLIGENCE_MODULE_IDS);
	const out = [];
	for (const value of input) {
		if (typeof value === 'string' && known.has(value) && !out.includes(value)) out.push(value);
	}
	return out.length ? out : undefined;
}

/**
 * PHASE 10N (#24353): Network & Runtime Validation subcategory selection.
 *
 * Normalizes the per-subcategory selection sent with the QA Run payload
 * when the "network-runtime" scope is checked (whitelist against the 20
 * spec subcategories; unknown ids dropped; duplicates collapse; empty or
 * all-20 → undefined, i.e. "category selected, full scan"). Single
 * definition lives in networkRuntimeScope.js — re-exported here for the
 * historical import surface (server modules import it from this file).
 */
export { normalizeNetworkRuntimeSelection, NETWORK_RUNTIME_SCOPE_VALUE } from './networkRuntimeScope.js';

/**
 * PHASE 09 (#24366): Edge Dynamic DOM & Animation subcategory selection.
 *
 * Normalizes the per-subcategory selection sent with the QA Run payload
 * when the "edge-dynamic" scope is checked (whitelist against the 20
 * Phase 09 subcategories; unknown ids dropped; duplicates collapse; empty
 * or all-20 → undefined, i.e. "category selected, full scan"). Single
 * definition lives in edgeDynScope.js — re-exported here for the server
 * import surface, mirroring normalizeNetworkRuntimeSelection.
 */
export { normalizeEdgeDynSelection, isEdgeEnvironment, EDGE_DYN_SCOPE_VALUE } from './edgeDynScope.js';

/**
 * Normalizes the per-subcategory selection sent with the QA Run payload
 * when the "backend-db" scope is checked (whitelist against the 4 UCB-08
 * subcategories; unknown ids dropped; duplicates collapse; empty or all-4
 * → undefined, i.e. "category selected, full scan"). Single definition
 * lives in backendScope.js — re-exported here for the server import
 * surface, mirroring normalizeNetworkRuntimeSelection.
 */
export { normalizeBackendDbSelection, BACKEND_DB_SCOPE_VALUE } from './backendScope.js';
export { normalizeUiConsistencySelection, UI_CONSISTENCY_SCOPE_VALUE } from './uiConsistencyScope.js';
