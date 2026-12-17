/**
 * UIC-01 (#24543) — Cross-Page UI Consistency server-side scope helper.
 *
 * Browser-safe definitions live in public/uiConsistencyScope.js (statically
 * served). This module re-exports them for the server import surface and
 * adds the server-only scope resolution (backendScope.js pattern).
 */

export {
	UI_CONSISTENCY_SCOPE_VALUE,
	UI_CONSISTENCY_SUBCATEGORIES,
	UI_CONSISTENCY_SUBCATEGORY_IDS,
	UI_CONSISTENCY_CATEGORY,
	normalizeUiConsistencySelection
} from '../../public/uiConsistencyScope.js';

import { UI_CONSISTENCY_SUBCATEGORIES, UI_CONSISTENCY_SUBCATEGORY_IDS } from '../../public/uiConsistencyScope.js';

const SUBCATEGORY_BY_ID = new Map(UI_CONSISTENCY_SUBCATEGORIES.map(sub => [sub.id, sub]));

/**
 * Resolve the requested subcategories into a full-scan / selected / none
 * verdict. Never invents subcategories; unknown ids are dropped.
 * @returns {{ mode: 'full-scan'|'selected'|'none', subcategoryIds: string[],
 *   subcategories: Array<{id:string,label:string,monitored:string}>, notes: string[] }}
 */
export function resolveUiConsistencyScope(selection) {
	if (selection === undefined || selection === null) {
		return {
			mode: 'full-scan',
			subcategoryIds: [...UI_CONSISTENCY_SUBCATEGORY_IDS],
			subcategories: UI_CONSISTENCY_SUBCATEGORIES.map(sub => ({ ...sub })),
			notes: ['Full cross-page consistency scan — all 20 subcategories in scope.']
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
		notes: ids.length === UI_CONSISTENCY_SUBCATEGORY_IDS.length
			? ['All subcategories selected — equivalent to a full scan.']
			: [`Selected ${ids.length} of ${UI_CONSISTENCY_SUBCATEGORY_IDS.length} subcategories.`]
	};
}
