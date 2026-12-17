/**
 * PHASE 09 (#24366) — Microsoft Edge Dynamic DOM & Animation Testing
 * server-side scope helper.
 *
 * The shared, browser-safe definitions (parent value, the 20
 * subcategories, the whitelist ids, the category entry, the selection
 * normalizer, the Edge-environment predicate) live in
 * public/edgeDynScope.js so the statically-served frontend can import
 * them (same pattern as networkRuntimeScope.js — server code may import
 * public/, never the other way round). This module re-exports them
 * unchanged for the server import surface and adds the server-only
 * scope resolution + Edge gating used by the execution engine (#24367).
 */

export {
	EDGE_DYN_SCOPE_VALUE,
	EDGE_DYN_SUBCATEGORIES,
	EDGE_DYN_SUBCATEGORY_IDS,
	EDGE_DYN_CATEGORY,
	normalizeEdgeDynSelection,
	isEdgeEnvironment
} from '../../public/edgeDynScope.js';

import { EDGE_DYN_SUBCATEGORIES, EDGE_DYN_SUBCATEGORY_IDS, isEdgeEnvironment } from '../../public/edgeDynScope.js';

const SUBCATEGORY_BY_ID = new Map(EDGE_DYN_SUBCATEGORIES.map(sub => [sub.id, sub]));

/**
 * Resolve the requested subcategories into a full-scan / selected /
 * invalid verdict WITHOUT inventing monitors (execution is #24367's job).
 * Same contract as resolveNetworkRuntimeScope.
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
export function resolveEdgeDynScope(selection) {
	if (selection === undefined || selection === null) {
		return {
			mode: 'full-scan',
			subcategoryIds: [...EDGE_DYN_SUBCATEGORY_IDS],
			subcategories: EDGE_DYN_SUBCATEGORIES.map(sub => ({ ...sub })),
			notes: ['Full Edge Dynamic DOM & Animation scan — all 20 subcategories in scope.']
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
		notes: ids.length === EDGE_DYN_SUBCATEGORY_IDS.length
			? ['All subcategories selected — equivalent to a full scan.']
			: [`Selected ${ids.length} of ${EDGE_DYN_SUBCATEGORY_IDS.length} subcategories.`]
	};
}

/**
 * Edge gating (fail-fast, per the user's decision): a non-empty Edge
 * Dynamic DOM selection requires a Microsoft Edge environment
 * (environmentSnapshot.browserCode === 'edge'). Honest refusal — never a
 * silent engine switch, never a silently dropped category.
 *
 * @returns {{ok: true} | {ok: false, error: string}}
 */
export function validateEdgeDynEnvironment({ environmentSnapshot = null } = {}) {
	if (!isEdgeEnvironment(environmentSnapshot)) {
		const browser = environmentSnapshot?.browser ? ` (selected: ${environmentSnapshot.browser})` : '';
		return {
			ok: false,
			error: `Microsoft Edge Dynamic DOM & Animation Testing requires a Microsoft Edge environment${browser}. Select an Edge environment and try again.`
		};
	}
	return { ok: true };
}
