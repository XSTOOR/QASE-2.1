/**
 * Finding lifecycle vocabulary (Phase 09 D).
 *
 * Eight statuses describing where a dynamic observation/finding sits in its
 * verification lifecycle. The vocabulary is shared by classify.js (initial
 * derivation), history persistence (qa_dynamic_events.finding_lifecycle,
 * migration 055) and the report surface. Values use the house status-enum
 * style (lowercase, WITH SPACES) matching the migration CHECK exactly —
 * the same convention as event_status and verification_status.
 *
 * Transitions are one-way from observation to resolution: a classification
 * starts at Detected / Potential Issue (or an honest terminal state for
 * expected/unsupported observations) and may move forward by a human or an
 * approved verification consumer — never backwards. Classification itself
 * never marks anything Verified Defect unless defect evidence was actually
 * captured; anything without evidence stays Potential Issue / Requires
 * Verification. Nothing is ever auto-resolved to False Positive.
 */
export const FINDING_LIFECYCLE = Object.freeze({
	DETECTED: 'detected',
	POTENTIAL_ISSUE: 'potential issue',
	REQUIRES_VERIFICATION: 'requires verification',
	VERIFIED_DEFECT: 'verified defect',
	EXPECTED_BEHAVIOR: 'expected behavior',
	FALSE_POSITIVE: 'false positive',
	NOT_REPRODUCIBLE: 'not reproducible',
	UNSUPPORTED: 'unsupported',
});

export const FINDING_LIFECYCLE_LIST = Object.freeze(Object.values(FINDING_LIFECYCLE));

/** Legal forward transitions (index increases; no backward moves). */
const ORDER = Object.freeze([
	FINDING_LIFECYCLE.DETECTED,
	FINDING_LIFECYCLE.POTENTIAL_ISSUE,
	FINDING_LIFECYCLE.REQUIRES_VERIFICATION,
	FINDING_LIFECYCLE.VERIFIED_DEFECT,
]);

/**
 * True when `from → to` is a legal lifecycle transition. Terminal states
 * (Expected Behavior, False Positive, Not Reproducible, Unsupported) accept
 * no outgoing transitions; Detected only moves forward.
 */
export function isValidLifecycleTransition(from, to) {
	if (!FINDING_LIFECYCLE_LIST.includes(from) || !FINDING_LIFECYCLE_LIST.includes(to)) return false;
	if (from === to) return false;
	const terminal = new Set([
		FINDING_LIFECYCLE.EXPECTED_BEHAVIOR,
		FINDING_LIFECYCLE.FALSE_POSITIVE,
		FINDING_LIFECYCLE.NOT_REPRODUCIBLE,
		FINDING_LIFECYCLE.UNSUPPORTED,
	]);
	if (terminal.has(from)) return false;
	const fromIndex = ORDER.indexOf(from);
	const toIndex = ORDER.indexOf(to);
	// Terminal targets are always reachable from any non-terminal source;
	// among the ordered states, only forward moves are legal.
	if (toIndex === -1) return true;
	if (fromIndex === -1) return false;
	return toIndex > fromIndex;
}

/**
 * Derives the INITIAL lifecycle status for one classification record
 * (post-classification, pre-human-verification). Honest rules:
 *
 *  - Unsupported / not-tested capability observations → Unsupported
 *    (terminal; never a finding).
 *  - Expected Dynamic Change → Expected Behavior (terminal).
 *  - Inconclusive / Requires-Verification classes → Requires Verification.
 *  - Findings: Verified Defect ONLY when defect evidence was actually
 *    captured (screenshot artifact or snapshot reference); otherwise
 *    Potential Issue — the defect was detected, its verification is still
 *    outstanding.
 *  - Informational / performance observations → Detected (recorded, no
 *    lifecycle resolution owed).
 */
export function deriveInitialLifecycle(classification) {
	if (!classification) return null;
	if (classification.unsupported === true) return FINDING_LIFECYCLE.UNSUPPORTED;
	switch (classification.dynamicClass) {
		case 'Expected Dynamic Change':
			return FINDING_LIFECYCLE.EXPECTED_BEHAVIOR;
		case 'Inconclusive':
		case 'Requires Verification':
			return FINDING_LIFECYCLE.REQUIRES_VERIFICATION;
		case 'Unsupported/Not Tested':
			return FINDING_LIFECYCLE.UNSUPPORTED;
		default:
			break;
	}
	if (classification.finding) {
		const details = classification.details ?? {};
		const hasEvidence = Boolean(details.evidenceRef ?? details.artifactId
			?? (Array.isArray(details.snapshotReferences) && details.snapshotReferences.length));
		return hasEvidence ? FINDING_LIFECYCLE.VERIFIED_DEFECT : FINDING_LIFECYCLE.POTENTIAL_ISSUE;
	}
	return FINDING_LIFECYCLE.DETECTED;
}

/** Counts classifications by lifecycle status (report surface). */
export function summarizeFindingLifecycles(classifications = []) {
	const counts = {};
	for (const classification of Array.isArray(classifications) ? classifications : []) {
		const status = classification?.findingLifecycle;
		if (status) counts[status] = (counts[status] ?? 0) + 1;
	}
	return counts;
}
