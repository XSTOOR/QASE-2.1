/**
 * Honest status computation for the DOM Inspection Engine (Phase 3.4).
 *
 * COMPLETED (all applicable work inspected), PARTIAL (some elements/frames
 * skipped or failed, reasons itemized), FAILED (critical failure — CDP or
 * browser death), SKIPPED (whole area excluded with a reason).
 */
import { INSPECTION_STATUS } from './inspection.js';

/**
 * @param {object} input
 *   { counts: { discovered, inspected, uninspected }, skipped: [{reason}],
 *     failures: [{reason}], criticalFailure?: string, area: string }
 */
export function computeStatus({ counts, skipped = [], failures = [], criticalFailure, area = 'page' } = {}) {
	if (criticalFailure) {
		return {
			inspectionStatus: INSPECTION_STATUS.FAILED,
			area,
			reasons: [criticalFailure],
			counts,
		};
	}
	if (counts?.discovered > 0 || skipped.length || failures.length) {
		if ((counts?.uninspected ?? 0) > 0 || skipped.length > 0 || failures.length > 0) {
			const reasons = [
				...(counts?.uninspected ? [`Traversal limit reached: ${counts.uninspected} elements were discovered but not inspected.`] : []),
				...skipped.map(entry => `Skipped (${entry.kind ?? 'area'}): ${entry.reason}`),
				...failures.map(entry => `Failed: ${entry.reason}`),
			];
			return {
				inspectionStatus: INSPECTION_STATUS.PARTIAL,
				area,
				reasons,
				counts,
			};
		}
		return { inspectionStatus: INSPECTION_STATUS.COMPLETED, area, reasons: [], counts };
	}
	// Nothing discovered and nothing failed: a completed (if empty) inspection.
	return { inspectionStatus: INSPECTION_STATUS.COMPLETED, area, reasons: [], counts };
}

/** Whole-area skip (e.g. non-Chromium CDP work, closed shadow root). */
export function skippedStatus(area, reason) {
	return { inspectionStatus: INSPECTION_STATUS.SKIPPED, area, reasons: [reason], counts: { discovered: 0, inspected: 0, uninspected: 0 } };
}
