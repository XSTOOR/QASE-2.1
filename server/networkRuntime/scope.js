/**
 * PHASE 10N (#24353) — Network & Runtime Validation server-side scope helper.
 *
 * The shared, browser-safe definitions (parent value, the 21 subcategories,
 * the whitelist ids, the category entry, the selection normalizer) live in
 * public/networkRuntimeScope.js so the statically-served frontend can import
 * them (same pattern as domScopeCatalog.js / questionPresentation.js —
 * server code may import public/, never the other way round). This module
 * re-exports them unchanged for the server import surface and adds the
 * server-only scope resolution used by the execution engine (#24354).
 */

export {
	NETWORK_RUNTIME_SCOPE_VALUE,
	NETWORK_RUNTIME_SUBCATEGORIES,
	NETWORK_RUNTIME_SUBCATEGORY_IDS,
	NETWORK_RUNTIME_CATEGORY,
	normalizeNetworkRuntimeSelection
} from '../../public/networkRuntimeScope.js';

import { NETWORK_RUNTIME_SUBCATEGORIES, NETWORK_RUNTIME_SUBCATEGORY_IDS } from '../../public/networkRuntimeScope.js';

const SUBCATEGORY_BY_ID = new Map(NETWORK_RUNTIME_SUBCATEGORIES.map(sub => [sub.id, sub]));

/**
 * #24513 P2 — Network & Runtime run-level option bounds (launcher values).
 * Values outside a bound are CLAMPED (honest degradation, never an error);
 * unknown keys are dropped; garbage values fall back to the engine/env
 * default (undefined → not applied). Mirrors EDGE_DYN_OPTION_BOUNDS.
 */
export const NETWORK_RUNTIME_OPTION_BOUNDS = Object.freeze({
	monitoringDurationMs: { min: 1000, max: 300_000 },
	requestTimeoutMs: { min: 1000, max: 600_000 },
	slowResourceMs: { min: 100, max: 600_000 },
	slowResponseMs: { min: 100, max: 600_000 },
	largeResourceBytes: { min: 1000, max: 500_000_000 },
	lcpWarningMs: { min: 100, max: 60_000 },
	fcpWarningMs: { min: 100, max: 60_000 },
	clsWarning: { min: 0.01, max: 1, float: true },
	inpWarningMs: { min: 50, max: 10_000 },
	maxEvents: { min: 100, max: 20_000 },
	streamDurationMs: { min: 500, max: 600_000 }
});

/**
 * #24513 P2 / #24925 — Network & Runtime execution modes accepted in run
 * options. Modes beyond the default (full-scan/selected-categories) change
 * the engine's subcategory scope: runtime-only narrows to runtime records;
 * individual-request validates one request URL; api-validation validates
 * only the configured API expectations; regression re-runs the cycle and
 * diffs issues against a prior run's networkRuntime report (baseline).
 */
export const NETWORK_RUNTIME_RUN_MODES = Object.freeze([
	'full-scan', 'selected-categories', 'runtime-only', 'individual-request',
	'api-validation', 'regression'
]);

/**
 * Normalize + clamp a run-level options payload. Non-object input or an
 * empty result → null (meaning "no per-run options" — env defaults apply).
 * Never throws: junk values degrade to defaults, unknown keys are dropped.
 * `mode` (validated against NETWORK_RUNTIME_RUN_MODES) and `requestUrl`
 * (absolute http(s) URL, required for individual-request) ride along as
 * non-numeric fields.
 */
export function resolveNetworkRuntimeRunOptions(input) {
	if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
	const clamped = {};
	for (const [name, bounds] of Object.entries(NETWORK_RUNTIME_OPTION_BOUNDS)) {
		const raw = input[name];
		if (raw === undefined || raw === null || raw === '') continue;
		const value = Number(raw);
		if (!Number.isFinite(value)) continue;
		if (bounds.float) {
			clamped[name] = Math.min(Math.max(value, bounds.min), bounds.max);
		} else {
			clamped[name] = Math.min(Math.max(Math.round(value), bounds.min), bounds.max);
		}
	}
	if (NETWORK_RUNTIME_RUN_MODES.includes(input.mode) && input.mode !== 'full-scan') {
		clamped.mode = input.mode;
	}
	if (input.mode === 'individual-request') {
		const url = String(input.requestUrl ?? '').trim();
		if (/^https?:\/\//i.test(url)) clamped.requestUrl = url.slice(0, 500);
		else clamped.requestUrl = 'invalid'; // honest rejection at the engine
	}
	// #24925: regression mode baseline — the prior run whose networkRuntime
	// report the diff runs against. Non-string / empty values are dropped
	// (engine reports 'no baseline' honestly rather than guessing).
	if (input.mode === 'regression') {
		const baselineRunId = String(input.baselineRunId ?? '').trim();
		if (baselineRunId) clamped.baselineRunId = baselineRunId.slice(0, 100);
	}
	return Object.keys(clamped).length ? clamped : null;
}

/**
 * Resolve the requested subcategories into a full-scan / selected /
 * invalid verdict WITHOUT inventing monitors (execution is #24354's job).
 *
 * @param {string[]|undefined} selection normalized subcategory ids
 *   (undefined = category present but no narrowing → full scan).
 * @returns {{
 *   mode: 'full-scan'|'selected'|'none',
 *   subcategoryIds: string[],
 *   subcategories: Array<{id:string,label:string,monitored:string}>,
 *   notes: string[]
 * }}
 */
export function resolveNetworkRuntimeScope(selection) {
	if (selection === undefined || selection === null) {
		return {
			mode: 'full-scan',
			subcategoryIds: [...NETWORK_RUNTIME_SUBCATEGORY_IDS],
			subcategories: NETWORK_RUNTIME_SUBCATEGORIES.map(sub => ({ ...sub })),
			notes: ['Full network & runtime scan — all 21 subcategories in scope.']
		};
	}
	if (!Array.isArray(selection) || selection.length === 0) {
		return { mode: 'none', subcategoryIds: [], subcategories: [], notes: ['No subcategories selected — category is selection-only until subcategories are chosen.'] };
	}
	const ids = selection.filter(id => typeof id === 'string' && SUBCATEGORY_BY_ID.has(id));
	if (ids.length === 0) {
		return { mode: 'none', subcategoryIds: [], subcategories: [], notes: ['Subcategory selection contained no known ids — ignored (never silently invented).'] };
	}
	return {
		mode: 'selected',
		subcategoryIds: ids,
		subcategories: ids.map(id => {
			const sub = SUBCATEGORY_BY_ID.get(id);
			return { id: sub.id, label: sub.label, monitored: sub.monitored };
		}),
		notes: ids.length === NETWORK_RUNTIME_SUBCATEGORY_IDS.length
			? ['All subcategories selected — equivalent to a full scan.']
			: [`Selected ${ids.length} of ${NETWORK_RUNTIME_SUBCATEGORY_IDS.length} subcategories.`]
	};
}
