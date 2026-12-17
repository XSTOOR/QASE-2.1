/**
 * P13-5 (#24993) · Edge-orchestration module status → case execution status.
 *
 * Implements audit Table A (docs/phase-13-integration-audit.md §3) — the
 * documented, binding mapping from the 14-value MODULE_RESULT_STATUSES
 * vocabulary (server/edgeOrchestration/edgeModuleRegistry.js) to the
 * per-case execution ladder (Passed/Failed/Blocked/Skipped/Inconclusive),
 * with 'Cancelled' persisted as its own value in the per-case execution
 * history (migration 089 test_case_executions) and folded to Inconclusive
 * only in legacy single-value consumers (the 5-value ladder), reason
 * retained in the detail.
 *
 * Documented Table A decisions (source: audit §3, P13-1 decision D7 — the
 * audit doc is the single source of truth for this mapping):
 *   Passed               → Passed
 *   Failed               → Failed
 *   Blocked              → Blocked
 *   Skipped              → Skipped
 *   Inconclusive         → Inconclusive
 *   Timed Out            → Failed   (LOAD_STATE_MAP 'TIMED OUT' → FAILED; the
 *                                    module wording is preserved in the
 *                                    detail, never erased)
 *   Cancelled            → Cancelled (history row) / Inconclusive (legacy
 *                                    single-value consumers; reason kept)
 *   Not Supported        → Blocked  (capability-gated; reason recorded)
 *   Invalid              → Inconclusive (O2 contract violation — the input
 *                                    was invalid, so the run proved nothing)
 *   Errored              → Failed   (infra/module error; the error class
 *                                    travels in the detail)
 *   Recoverable Failure  → Failed   (after the O4 retry budget; a result only
 *                                    reaches the history once execution
 *                                    settled)
 *   Interrupted          → Cancelled (O4 recovery vocabulary)
 *   Partially Completed  → Inconclusive (O5 aggregate honesty — part of the
 *                                    module executed, so neither pass nor
 *                                    fail is honest)
 *   Never Ran            → Skipped  (reason = the blocking module)
 *
 * Unknown module statuses map to null — callers surface the unknown word
 * instead of guessing (same honesty rule as executionStatus.js).
 */

import { MODULE_RESULT_STATUSES } from '../edgeOrchestration/edgeModuleRegistry.js';

/** The 5-value case ladder (legacy single-value consumers). */
export const CASE_EXECUTION_STATUSES = Object.freeze([
	'Passed', 'Failed', 'Blocked', 'Skipped', 'Inconclusive'
]);

/** The 6-value history ladder — Cancelled persisted as its own value. */
export const CASE_HISTORY_STATUSES = Object.freeze([
	'Passed', 'Failed', 'Blocked', 'Skipped', 'Inconclusive', 'Cancelled'
]);

/**
 * Table A (audit §3) — module result status → case ladder status.
 * Frozen and exported for tests; the audit doc is the source of truth.
 */
export const MODULE_STATUS_TO_CASE_STATUS = Object.freeze({
	Passed: 'Passed',
	Failed: 'Failed',
	Blocked: 'Blocked',
	Skipped: 'Skipped',
	Inconclusive: 'Inconclusive',
	'Timed Out': 'Failed',
	Cancelled: 'Cancelled',
	'Not Supported': 'Blocked',
	Invalid: 'Inconclusive',
	Errored: 'Failed',
	'Recoverable Failure': 'Failed',
	Interrupted: 'Cancelled',
	'Partially Completed': 'Inconclusive',
	'Never Ran': 'Skipped'
});

/** True only for the 14-value module result vocabulary. */
export function isModuleResultStatus(value) {
	return typeof value === 'string' && MODULE_RESULT_STATUSES.includes(value);
}

/**
 * Map a module result status to the 6-value history ladder, or null when the
 * value is unknown (never guess).
 */
export function moduleStatusToCaseStatus(moduleStatus) {
	return typeof moduleStatus === 'string'
		? (MODULE_STATUS_TO_CASE_STATUS[moduleStatus] ?? null)
		: null;
}

/**
 * Map a module result status to the 5-value legacy case ladder — the value
 * `lastExecution.executionStatus` consumers already understand. 'Cancelled'
 * folds to 'Inconclusive' per audit Table A (the reason is retained in the
 * detail), never into Passed/Failed.
 */
export function moduleStatusToLegacyCaseStatus(moduleStatus) {
	const status = moduleStatusToCaseStatus(moduleStatus);
	if (status === null) return null;
	return status === 'Cancelled' ? 'Inconclusive' : status;
}

/** Table A reason vocabulary — why the mapping is what it is (detail copy). */
const DETAIL_NOTES = Object.freeze({
	'Timed Out': 'module timed out',
	'Not Supported': 'capability-gated: not supported',
	Invalid: 'invalid input (contract violation)',
	Errored: 'module error',
	'Recoverable Failure': 'failed after retry budget',
	Interrupted: 'interrupted by recovery action',
	'Partially Completed': 'partially completed (aggregate honesty)',
	'Never Ran': 'never ran (blocked by dependency)'
});

/**
 * Build the honest detail line for a mapped module result: the raw module
 * status wording plus the Table A note (bounded). Statuses that map 1:1 keep
 * the raw wording alone.
 */
export function moduleStatusDetail(moduleStatus, moduleNote = null) {
	if (typeof moduleStatus !== 'string') return null;
	const note = DETAIL_NOTES[moduleStatus] ?? null;
	const extra = typeof moduleNote === 'string' && moduleNote.trim()
		? ` (${moduleNote.trim().slice(0, 200)})`
		: '';
	const line = note ? `${note}: ${moduleStatus}${extra}` : `${moduleStatus}${extra}`;
	return line.slice(0, 300) || null;
}
