/**
 * PROMPT C · C2 (#25047) — Investigation vocabularies.
 *
 * 14 lifecycle statuses, 10 revalidation statuses, 23 root-cause
 * categories, 5 priority classes (reusing the QASE severity vocabulary
 * labels as the priority axis — impact to fix), 7 resolution
 * classifications, and the LEGAL TRANSITION TABLE that forbids
 * New → Resolved skips.
 *
 * All lists are frozen. The workflow module is the only consumer that
 * transitions status; everything else reads.
 */

/** §2 lifecycle — 14 statuses, in workflow order. */
export const INVESTIGATION_STATUSES = Object.freeze([
	'New',
	'Investigation Pending',
	'Investigating',
	'Root Cause Identified',
	'Fix In Progress',
	'Fix Implemented',
	'Regression Testing',
	'Revalidation Required',
	'Verified',
	'Resolved',
	'Reopened',
	'Blocked',
	'Cannot Reproduce',
	'Deferred',
]);

/**
 * Legal lifecycle transitions.
 * Rules enforced by the table:
 *  - New NEVER transitions directly to Resolved or Verified (no skips).
 *  - Resolved requires a prior real-Edge regression PASS — the transition
 *    into 'Resolved' is only legal from 'Verified' (and 'Regression
 *    Testing' may only be entered after a fix exists: Fix Implemented).
 *  - Verified is absorbing except Reopened (regression found later).
 */
export const INVESTIGATION_TRANSITIONS = Object.freeze({
	'New': ['Investigation Pending', 'Investigating', 'Blocked', 'Cannot Reproduce', 'Deferred'],
	'Investigation Pending': ['Investigating', 'Blocked', 'Cannot Reproduce', 'Deferred'],
	'Investigating': ['Root Cause Identified', 'Blocked', 'Cannot Reproduce', 'Deferred'],
	'Root Cause Identified': ['Fix In Progress', 'Deferred', 'Blocked'],
	'Fix In Progress': ['Fix Implemented', 'Blocked', 'Deferred'],
	'Fix Implemented': ['Regression Testing', 'Revalidation Required', 'Blocked', 'Deferred'],
	'Regression Testing': ['Revalidation Required', 'Blocked', 'Fix In Progress', 'Cannot Reproduce'],
	'Revalidation Required': ['Verified', 'Blocked', 'Cannot Reproduce', 'Fix In Progress'],
	'Verified': ['Resolved', 'Reopened'],
	'Resolved': ['Reopened'],
	'Reopened': ['Investigating', 'Root Cause Identified', 'Deferred', 'Blocked'],
	'Blocked': ['Investigating', 'Investigation Pending', 'Deferred', 'New', 'Root Cause Identified', 'Fix In Progress'],
	'Cannot Reproduce': ['Investigating', 'Deferred', 'New'],
	'Deferred': ['Investigating', 'Investigation Pending', 'Blocked', 'New'],
});

/** §12 revalidation statuses — 10. */
export const REVALIDATION_STATUSES = Object.freeze([
	'Not Started', 'Pending', 'In Progress', 'Passed', 'Failed',
	'Blocked', 'Inconclusive', 'Not Supported', 'Requires Revalidation', 'Verified',
]);

/**
 * §3 root-cause categories — the prompt's enumerated list, verbatim.
 * NOTE: the prompt says "23 root-cause categories" but enumerates 24
 * entries. The enumerated list is authoritative — all 24 are kept and
 * this comment records the discrepancy honestly.
 */
export const ROOT_CAUSE_CATEGORIES = Object.freeze([
	'Browser Configuration', 'Browser Connection', 'CDP Compatibility', 'Session Management',
	'DOM Inspection', 'Shadow DOM', 'Iframe Handling', 'Snapshot Engine',
	'CSS and Layout', 'Accessibility', 'Interaction Engine', 'Dynamic DOM',
	'Animation Engine', 'Network Monitoring', 'Runtime Monitoring', 'AI Integration',
	'Bug Detection', 'Evidence Collection', 'Orchestration', 'QASE API',
	'Database', 'Frontend', 'Environment', 'External Service',
]);

/** §14 priority classes — reusing the QASE priority vocabulary. */
export const INVESTIGATION_PRIORITIES = Object.freeze(['requires-review', 'low', 'medium', 'high', 'urgent']);

/** §Final resolution classifications — 7. */
export const RESOLUTION_CLASSIFICATIONS = Object.freeze([
	'Resolved and Verified',
	'Fixed–Regression Pending',
	'Partially Resolved',
	'Blocked',
	'Cannot Reproduce',
	'Deferred',
	'Unresolved',
]);

/** Confidence ladder for root-cause statements (never binary). */
export const ROOT_CAUSE_CONFIDENCE = Object.freeze(['confirmed', 'probable', 'suspected', 'unknown']);

/** Transition validity check — single source of truth. */
export function isLegalTransition(fromStatus, toStatus) {
	if (!INVESTIGATION_STATUSES.includes(fromStatus)) return false;
	if (!INVESTIGATION_STATUSES.includes(toStatus)) return false;
	return (INVESTIGATION_TRANSITIONS[fromStatus] ?? []).includes(toStatus);
}

/** The inviolable rule: no skipping investigation. */
export function requiresInvestigationBeforeResolution(fromStatus, toStatus) {
	const never = (fromStatus === 'New' || fromStatus === 'Investigation Pending' || fromStatus === 'Investigating')
		&& (toStatus === 'Resolved' || toStatus === 'Verified');
	return never;
}
