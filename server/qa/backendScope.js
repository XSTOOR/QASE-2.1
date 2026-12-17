/**
 * UCB-08 (#24467) — Backend & Database Validation server-side scope helper.
 *
 * Browser-safe definitions live in public/backendScope.js (statically
 * served). This module re-exports them for the server import surface and
 * adds the server-only scope resolution.
 */

export {
	BACKEND_DB_SCOPE_VALUE,
	BACKEND_DB_SUBCATEGORIES,
	BACKEND_DB_SUBCATEGORY_IDS,
	BACKEND_DB_CATEGORY,
	normalizeBackendDbSelection
} from '../../public/backendScope.js';

import { BACKEND_DB_SUBCATEGORIES, BACKEND_DB_SUBCATEGORY_IDS } from '../../public/backendScope.js';

const SUBCATEGORY_BY_ID = new Map(BACKEND_DB_SUBCATEGORIES.map(sub => [sub.id, sub]));

/**
 * Resolve the requested subcategories into a full-scan / selected / none
 * verdict.
 * @returns {{ mode: 'full-scan'|'selected'|'none', subcategoryIds: string[],
 *   subcategories: Array<{id:string,label:string,monitored:string}>, notes: string[] }}
 */
export function resolveBackendDbScope(selection) {
	if (selection === undefined || selection === null) {
		return {
			mode: 'full-scan',
			subcategoryIds: [...BACKEND_DB_SUBCATEGORY_IDS],
			subcategories: BACKEND_DB_SUBCATEGORIES.map(sub => ({ ...sub })),
			notes: ['Full backend validation scan — all 4 subcategories in scope.']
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
		notes: ids.length === BACKEND_DB_SUBCATEGORY_IDS.length
			? ['All subcategories selected — equivalent to a full scan.']
			: [`Selected ${ids.length} of ${BACKEND_DB_SUBCATEGORY_IDS.length} subcategories.`]
	};
}
