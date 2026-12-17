/**
 * UCB-10 (#24469) · API expectations — server-side admission + re-export.
 *
 * The shape normalizer lives in public/apiExpectations.js (browser-safe, shared
 * by the launcher and the API layer). This module adds the SERVER-side admission
 * decision: explicit expectations only run when the deployment gate
 * (QASE_NETWORK_RUNTIME_VALIDATION) is on, the run selected the network-runtime
 * scope, and the subcategory selection (when narrowed) still covers
 * api-response-validation — otherwise they would never be validated.
 */

import { normalizeApiExpectationsInput, hasApiExpectations } from '../../public/apiExpectations.js';

export { normalizeApiExpectationsInput, hasApiExpectations, API_EXPECTATIONS_MAX } from '../../public/apiExpectations.js';

const API_SUBCATEGORY = 'api-response-validation';

/**
 * Admit explicit apiExpectations for a run.
 * @param {object} input
 *   - expectations: the raw request value (may be undefined/omitted)
 *   - env: the environment the app runs with
 *   - scopeSelected: whether the run's scopeSelection includes 'network-runtime'
 *   - subcategorySelection: the run's networkRuntimeSelection (undefined = full scan)
 * @returns {{ok: boolean, error?: string}}
 */
export function admitApiExpectations({ expectations, env = process.env, scopeSelected = false, subcategorySelection } = {}) {
	if (!hasApiExpectations(expectations)) {
		if (expectations !== undefined && expectations !== null && !normalizeApiExpectationsInput(expectations).valid) {
			return { ok: false, error: normalizeApiExpectationsInput(expectations).error };
		}
		return { ok: true };
	}
	if (String(env.QASE_NETWORK_RUNTIME_VALIDATION ?? '') !== 'true') {
		return { ok: false, error: 'API expectations require Network & Runtime Validation to be enabled on this deployment (QASE_NETWORK_RUNTIME_VALIDATION).' };
	}
	if (!scopeSelected) {
		return { ok: false, error: 'API expectations require the Network & Runtime Validation coverage to be selected for this run.' };
	}
	if (Array.isArray(subcategorySelection) && subcategorySelection.length && !subcategorySelection.includes(API_SUBCATEGORY)) {
		return { ok: false, error: `API expectations require the "${API_SUBCATEGORY}" Network & Runtime subcategory (the current selection excludes it).` };
	}
	return { ok: true };
}

/** Normalize for storage: undefined when omitted/empty, validated array otherwise. */
export function sessionApiExpectations(raw) {
	const normalized = normalizeApiExpectationsInput(raw);
	if (!normalized.valid) throw new TypeError(normalized.error);
	return normalized.omitted ? undefined : normalized.expectations;
}
