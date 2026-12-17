/**
 * PHASE 09 (#24366) — Microsoft Edge Dynamic DOM & Animation Testing
 * subcategory scope.
 *
 * Browser-safe shared definition (same pattern as networkRuntimeScope.js:
 * lives in public/, imports nothing outside public/, so the
 * statically-served frontend module graph resolves). The server-side
 * helper (server/edgeDyn/scope.js) re-exports everything from here and
 * adds the server-only resolveEdgeDynScope(); qaScopeCatalog.js imports
 * THIS file, never a server path.
 *
 * The category reuses the EXISTING dynamic DOM/animation engine
 * (server/dynamic/, Phase 8.6 + Phase 09 A-D) — this module adds the
 * selectable QA Run category and its 20 subcategories, nothing more. The
 * 20 subcategory ids have exactly one definition: this module feeds the
 * launcher UI (via qaScopeCatalog.js), the API normalization and the
 * persistence layer.
 *
 * HONESTY CONTRACT
 * - The category is Edge-gated: a non-empty selection requires an Edge
 *   environment (environmentSnapshot.browserCode === 'edge'); the API
 *   refuses honestly otherwise (fail-fast, per the user's decision).
 * - `monitored` reflects the REAL executable surface of the existing
 *   dynamic engine today (recorder, animation monitor + lifecycle,
 *   SPA watch, stuck states, skeleton, lazy, infinite scroll, layout
 *   shift/stability, components, navigation animation). A subcategory
 *   whose primary monitor is not a first-class dynamic-engine module is
 *   marked 'partial' with an honest note — it can be SELECTED and
 *   PERSISTED (the spec requires all 20 selectable), and the execution
 *   engine (#24367) reports honestly what ran.
 */

/** Parent scope value (added to QA_SCOPE_OPTIONS by qaScopeCatalog.js). */
export const EDGE_DYN_SCOPE_VALUE = 'edge-dynamic';

/**
 * The 20 subcategories (Phase 09 prompt order). `monitored` reflects the
 * real dynamic-engine surface at selection time:
 *   'live'    — collected by an existing dynamic-engine module during the
 *               live Edge session;
 *   'partial' — partially covered by the engine today (honestly
 *               annotated; the execution engine reports what ran).
 */
export const EDGE_DYN_SUBCATEGORIES = [
	{ id: 'dom-insertion',         label: 'Dynamic DOM Insertion',                  monitored: 'live' },
	{ id: 'dom-removal',           label: 'Dynamic DOM Removal',                    monitored: 'live' },
	{ id: 'dom-modification',      label: 'DOM Attribute and Content Changes',      monitored: 'live' },
	{ id: 'delayed-rendering',     label: 'Delayed Element Rendering',              monitored: 'live' },
	{ id: 'loading-indicators',    label: 'Loading Indicator Testing',              monitored: 'live' },
	{ id: 'skeleton-screens',      label: 'Skeleton Screen Testing',                monitored: 'live' },
	{ id: 'css-transitions',       label: 'CSS Transition Testing',                 monitored: 'live' },
	{ id: 'css-animations',        label: 'CSS Animation Testing',                  monitored: 'live' },
	{ id: 'animation-lifecycle',   label: 'Animation Lifecycle Monitoring',         monitored: 'live' },
	{ id: 'navigation-animations', label: 'Navigation Animation Testing',           monitored: 'live' },
	{ id: 'layout-shift',          label: 'Layout Shift Detection',                 monitored: 'live' },
	{ id: 'visibility',            label: 'Element Visibility Monitoring',          monitored: 'live' },
	{ id: 'responsive-layout',     label: 'Responsive Dynamic Layout Testing',      monitored: 'partial' },
	{ id: 'dropdown-menus',        label: 'Dropdown and Menu Animation Testing',    monitored: 'live' },
	{ id: 'accordion-tabs',        label: 'Accordion and Tab Testing',              monitored: 'live' },
	{ id: 'modal-popups',          label: 'Modal and Popup Animation Testing',      monitored: 'live' },
	{ id: 'spa-rendering',         label: 'SPA Dynamic Rendering Testing',          monitored: 'live' },
	{ id: 'lazy-loading',          label: 'Lazy Loading Testing',                   monitored: 'live' },
	{ id: 'infinite-scroll',       label: 'Infinite Scrolling Testing',             monitored: 'live' },
	{ id: 'animation-timeout',     label: 'Animation Timeout Testing',              monitored: 'live' }
];

/** Whitelist ids (canonical order preserved). */
export const EDGE_DYN_SUBCATEGORY_IDS = EDGE_DYN_SUBCATEGORIES.map(sub => sub.id);

const SUBCATEGORY_BY_ID = new Map(EDGE_DYN_SUBCATEGORIES.map(sub => [sub.id, sub]));

/** Parent category entry carried in QA_SCOPE_OPTIONS (qaScopeCatalog.js). */
export const EDGE_DYN_CATEGORY = {
	value: EDGE_DYN_SCOPE_VALUE,
	label: 'Microsoft Edge dynamic DOM and animation testing: insertion, removal, modification, delayed rendering, loading indicators, skeleton screens, CSS transitions and animations, animation lifecycle, navigation animations, layout shifts, visibility, responsive layout, dropdowns, accordions, tabs, modals, SPA rendering, lazy loading, infinite scrolling and animation timeouts',
	friendly: 'Microsoft Edge Dynamic DOM & Animation Testing',
	group: 'uiux',
	subcategories: EDGE_DYN_SUBCATEGORIES
};

/**
 * Normalizes an Edge Dynamic DOM subcategory selection from the launcher.
 * Unknown ids are dropped (whitelist against the 20 spec subcategories);
 * duplicates collapse; an empty/invalid result returns undefined, meaning
 * "category selected, full scan" (all subcategories) — the spec's default
 * for a checked parent with no narrowing. Selecting all 20 is also
 * undefined (full-scan semantics). Same contract as
 * normalizeNetworkRuntimeSelection.
 */
export function normalizeEdgeDynSelection(values) {
	let input = values;
	if (typeof input === 'string') {
		try { input = JSON.parse(input); } catch { return undefined; }
	}
	if (!Array.isArray(input)) return undefined;
	const known = new Set(EDGE_DYN_SUBCATEGORY_IDS);
	const out = [];
	for (const value of input) {
		if (typeof value === 'string' && known.has(value) && !out.includes(value)) out.push(value);
	}
	// Every subcategory selected ≡ full scan ≡ undefined (no narrowing).
	if (out.length === 0 || out.length === EDGE_DYN_SUBCATEGORY_IDS.length) return undefined;
	return out;
}

/** True when the environment snapshot represents a branded Microsoft Edge
 *  environment (browserCode 'edge'). Case-insensitive, never invented. */
export function isEdgeEnvironment(environmentSnapshot) {
	const code = environmentSnapshot?.browserCode;
	return typeof code === 'string' && code.toLowerCase() === 'edge';
}
