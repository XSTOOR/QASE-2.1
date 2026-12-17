/**
 * UIC-01 (#24543) — Cross-Page UI Consistency subcategory scope.
 *
 * Browser-safe shared definition (backendScope.js pattern: lives in public/,
 * imports nothing outside public/). The server-side helper
 * (server/qa/uiConsistencyScope.js) re-exports from here; qaScopeCatalog.js
 * imports THIS file, never a server path.
 *
 * NAMING: the legacy 'ui-consistency' scope value (page-level DOM snapshot +
 * css_layout heuristics) is UNRELATED and untouched. This engine's parent
 * scope value is 'cross-page-consistency'.
 *
 * HONESTY CONTRACT
 * - The engine is env-flag gated (QASE_UI_CONSISTENCY_VALIDATION, default
 *   off) and executes ONLY on real browser sessions via the shared run
 *   browser (never a second browser, never simulated DOM).
 * - A subcategory without a real executable surface in a given run is
 *   honestly reported (Inconclusive / reason recorded), never silently
 *   passed.
 */

/** Parent scope value (added to QA_SCOPE_OPTIONS by qaScopeCatalog.js). */
export const UI_CONSISTENCY_SCOPE_VALUE = 'cross-page-consistency';

/**
 * The 20 subcategories of the Cross-Page UI Consistency category. `monitored`
 * describes the real executable surface: 'live' = the comparison runs on real
 * computed CSS/screenshots; 'config' = needs explicit configuration (approved
 * variant/rule/baseline records) and reports honestly otherwise.
 */
export const UI_CONSISTENCY_SUBCATEGORIES = [
	{ id: 'component-identification',        label: 'Component Identification & Grouping',      monitored: 'live' },
	{ id: 'component-fingerprints',          label: 'Component Fingerprints & Confidence',      monitored: 'live' },
	{ id: 'typography-consistency',          label: 'Typography Consistency',                   monitored: 'live' },
	{ id: 'color-consistency',               label: 'Colors & Backgrounds Consistency',         monitored: 'live' },
	{ id: 'dimension-consistency',           label: 'Dimensions & Spacing Consistency',         monitored: 'live' },
	{ id: 'layout-consistency',              label: 'Positioning & Layout Consistency',         monitored: 'live' },
	{ id: 'visual-effects-consistency',      label: 'Borders, Shadows & Effects Consistency',   monitored: 'live' },
	{ id: 'design-tokens',                   label: 'Design Token Analysis',                    monitored: 'live' },
	{ id: 'token-deviations',                label: 'Design Token Deviations',                  monitored: 'config' },
	{ id: 'interactive-states',              label: 'Interactive State Consistency',            monitored: 'live' },
	{ id: 'state-behaviour',                 label: 'State Behaviour Consistency',              monitored: 'live' },
	{ id: 'responsive-desktop',              label: 'Responsive Consistency (Desktop)',         monitored: 'live' },
	{ id: 'responsive-tablet',               label: 'Responsive Consistency (Tablet)',          monitored: 'live' },
	{ id: 'responsive-mobile',               label: 'Responsive Consistency (Mobile)',          monitored: 'live' },
	{ id: 'cross-browser-consistency',       label: 'Cross-Browser Consistency',                monitored: 'config' },
	{ id: 'visual-screenshot-comparison',    label: 'Screenshot Comparison & Overlays',         monitored: 'live' },
	{ id: 'consistency-rules',               label: 'Consistency Rules',                        monitored: 'config' },
	{ id: 'variants-exceptions',             label: 'Approved Variants & Exceptions',           monitored: 'config' },
	{ id: 'baseline-comparison',             label: 'Baseline Comparison',                      monitored: 'config' },
	{ id: 'component-regression',            label: 'Component Regression',                    monitored: 'config' }
];

/** Whitelist ids (canonical order preserved). */
export const UI_CONSISTENCY_SUBCATEGORY_IDS = UI_CONSISTENCY_SUBCATEGORIES.map(sub => sub.id);

/** Parent category entry carried in QA_SCOPE_OPTIONS (qaScopeCatalog.js). */
export const UI_CONSISTENCY_CATEGORY = {
	value: UI_CONSISTENCY_SCOPE_VALUE,
	label: 'cross-page UI component consistency (equivalent components identified across pages and compared for styling, typography, dimensions, states and responsive behaviour)',
	friendly: 'Cross-Page UI Consistency',
	group: 'uiux',
	subcategories: UI_CONSISTENCY_SUBCATEGORIES
};

/**
 * Normalizes a cross-page consistency subcategory selection from the
 * launcher. Unknown ids are dropped; duplicates collapse; empty/invalid
 * returns undefined ("category selected, run all subcategories").
 * Selecting all 20 is also undefined (full-scan semantics).
 */
export function normalizeUiConsistencySelection(values) {
	let input = values;
	if (typeof input === 'string') {
		try { input = JSON.parse(input); } catch { return undefined; }
	}
	if (!Array.isArray(input)) return undefined;
	const known = new Set(UI_CONSISTENCY_SUBCATEGORY_IDS);
	const out = [];
	for (const value of input) {
		if (typeof value === 'string' && known.has(value) && !out.includes(value)) out.push(value);
	}
	if (out.length === 0 || out.length === UI_CONSISTENCY_SUBCATEGORY_IDS.length) return undefined;
	return out;
}
