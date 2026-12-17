/**
 * UCB-03 (#24462) · Unified test-execution status vocabulary.
 *
 * The master prompt standardizes EIGHT statuses:
 *   Not Started · In Progress · Passed · Failed · Blocked · Skipped ·
 *   Inconclusive · Requires Revalidation
 *
 * The codebase already speaks several vocabularies, each correct in its own
 * domain. This module is the ONE shared enum plus lossless mapping FROM each
 * legacy vocabulary INTO it. Legacy layers keep their own words (nothing is
 * rewritten); the unified enum is the cross-vocabulary read API used by
 * reports, dashboards and analytics (UCB-11) and by the traceability block
 * (findingTraceability below).
 *
 * Mapping rules (honest, never silent):
 *  - Every legacy value maps to exactly one unified status, or is rejected
 *    (returns null) so callers surface an unknown word instead of guessing.
 *  - Legacy "Completed/Verified/passed" → Passed (verified completed work).
 *  - Legacy "not_applicable/unsupported/not_executed" → Skipped (the run
 *    chose not to execute that item — distinct from Blocked, which means an
 *    external blocker stopped execution).
 *  - Legacy "N/A" in the phase ladder → Skipped.
 *  - Reporting COUNTS must never fold Skipped into Passed (see
 *    countByStatus / summarizeStatuses — they keep the buckets separate).
 */

export const EXECUTION_STATUS = Object.freeze({
	NOT_STARTED: 'Not Started',
	IN_PROGRESS: 'In Progress',
	PASSED: 'Passed',
	FAILED: 'Failed',
	BLOCKED: 'Blocked',
	SKIPPED: 'Skipped',
	INCONCLUSIVE: 'Inconclusive',
	REQUIRES_REVALIDATION: 'Requires Revalidation'
});

export const EXECUTION_STATUSES = Object.freeze(Object.values(EXECUTION_STATUS));

const STATUS_INDEX = new Map(EXECUTION_STATUSES.map((status, index) => [status, index]));

/** Normalize a candidate value to a unified status, or null when unknown. */
export function toExecutionStatus(value) {
	if (typeof value !== 'string') return null;
	const trimmed = value.trim();
	if (STATUS_INDEX.has(trimmed)) return trimmed;
	const mapped = UNIFIED_BY_LEGACY[trimmed];
	return mapped ?? null;
}

/** True only for the eight unified statuses. */
export function isExecutionStatus(value) {
	return typeof value === 'string' && STATUS_INDEX.has(value);
}

/**
 * Count items per unified status. Items may be legacy-shaped (mapped through
 * toExecutionStatus with the given key) or already unified. Unknown values
 * land in an explicit `unmapped` bucket — never silently dropped, never
 * folded into a known bucket.
 *
 * The result NEVER includes a combined "passed" number that hides Skipped.
 */
export function countByStatus(items, { key = 'status', vocabulary = null } = {}) {
	const counts = Object.fromEntries(EXECUTION_STATUSES.map(status => [status, 0]));
	counts.unmapped = 0;
	for (const item of items) {
		const raw = item?.[key];
		const status = vocabulary ? (vocabulary(item) ?? toExecutionStatus(raw)) : toExecutionStatus(raw);
		if (status && STATUS_INDEX.has(status)) counts[status] += 1;
		else counts.unmapped += 1;
	}
	return counts;
}

/**
 * A safe summary for reports: total, per-status counts, and a passRate
 * computed over EXECUTED items only (Passed + Failed + Inconclusive +
 * Requires Revalidation + Blocked) — Skipped and Not Started are excluded
 * from the denominator, and unmapped items are never counted as passed.
 */
export function summarizeStatuses(items, options) {
	const counts = countByStatus(items, options);
	const executed = counts[EXECUTION_STATUS.PASSED] + counts[EXECUTION_STATUS.FAILED]
		+ counts[EXECUTION_STATUS.INCONCLUSIVE] + counts[EXECUTION_STATUS.REQUIRES_REVALIDATION]
		+ counts[EXECUTION_STATUS.BLOCKED];
	const total = items.length;
	return {
		total,
		counts,
		executed,
		skipped: counts[EXECUTION_STATUS.SKIPPED],
		notStarted: counts[EXECUTION_STATUS.NOT_STARTED],
		unmapped: counts.unmapped,
		passRate: executed > 0 ? counts[EXECUTION_STATUS.PASSED] / executed : null
	};
}

/* ------------------------------------------------------------------ *
 * Legacy vocabulary mappings
 * ------------------------------------------------------------------ */

/**
 * qa/report.js STATE_LABEL — capability/scenario coverage rows
 * (passed, failed, blocked, inconclusive, not_applicable, unsupported,
 * not_executed).
 */
const REPORT_STATE_MAP = {
	passed: EXECUTION_STATUS.PASSED,
	failed: EXECUTION_STATUS.FAILED,
	blocked: EXECUTION_STATUS.BLOCKED,
	inconclusive: EXECUTION_STATUS.INCONCLUSIVE,
	not_applicable: EXECUTION_STATUS.SKIPPED,
	unsupported: EXECUTION_STATUS.SKIPPED,
	not_executed: EXECUTION_STATUS.SKIPPED
};

/**
 * domPhaseExecution / dom-engine-tracking ladder — title-case phase and
 * sub-statuses (Not Started, In Progress, Completed, Verified, Failed,
 * Blocked, N/A, Requires Revalidation, Partially Completed).
 */
const PHASE_LADDER_MAP = {
	'Not Started': EXECUTION_STATUS.NOT_STARTED,
	'In Progress': EXECUTION_STATUS.IN_PROGRESS,
	Completed: EXECUTION_STATUS.PASSED,
	Verified: EXECUTION_STATUS.PASSED,
	Failed: EXECUTION_STATUS.FAILED,
	Blocked: EXECUTION_STATUS.BLOCKED,
	'N/A': EXECUTION_STATUS.SKIPPED,
	'Requires Revalidation': EXECUTION_STATUS.REQUIRES_REVALIDATION,
	'Partially Completed': EXECUTION_STATUS.INCONCLUSIVE
};

/**
 * domPhaseExecution/executionController step statuses (completed, failed,
 * blocked, running, pending) plus the local phase-state issue ladder
 * (open, in-progress, resolved).
 */
const EXECUTION_STEP_MAP = {
	completed: EXECUTION_STATUS.PASSED,
	failed: EXECUTION_STATUS.FAILED,
	blocked: EXECUTION_STATUS.BLOCKED,
	running: EXECUTION_STATUS.IN_PROGRESS,
	pending: EXECUTION_STATUS.NOT_STARTED,
	cancelled: EXECUTION_STATUS.SKIPPED,
	skipped: EXECUTION_STATUS.SKIPPED,
	// qa_findings status ladder (migration 015): the finding lifecycle, not a
	// test execution — but reports that want one bucket per finding can map
	// open → In Progress, in_progress → In Progress, fixed → Passed,
	// wont_fix → Skipped.
	open: EXECUTION_STATUS.IN_PROGRESS,
	in_progress: EXECUTION_STATUS.IN_PROGRESS,
	fixed: EXECUTION_STATUS.PASSED,
	wont_fix: EXECUTION_STATUS.SKIPPED
};

/** networkRuntime issue statuses (#24430). */
const NETWORK_RUNTIME_ISSUE_MAP = {
	open: EXECUTION_STATUS.IN_PROGRESS,
	fixed: EXECUTION_STATUS.PASSED,
	ignored: EXECUTION_STATUS.SKIPPED,
	requires_revalidation: EXECUTION_STATUS.REQUIRES_REVALIDATION
};

/** safari_defect_jobs lifecycle (migration 063). */
const JOB_LIFECYCLE_MAP = {
	pending: EXECUTION_STATUS.NOT_STARTED,
	'pending_review': EXECUTION_STATUS.IN_PROGRESS,
	running: EXECUTION_STATUS.IN_PROGRESS,
	completed: EXECUTION_STATUS.PASSED,
	failed: EXECUTION_STATUS.FAILED,
	cancelled: EXECUTION_STATUS.SKIPPED,
	skipped: EXECUTION_STATUS.SKIPPED,
	// safari_defect_reviews 8-state ladder — review states, mapped for the
	// unified read API only; the ladder itself is untouched.
	detected: EXECUTION_STATUS.IN_PROGRESS,
	needs_investigation: EXECUTION_STATUS.IN_PROGRESS,
	confirmed: EXECUTION_STATUS.FAILED,
	// A confirmed defect is a FAILED check from the test's point of view.
	rejected_not_a_defect: EXECUTION_STATUS.PASSED,
	duplicate: EXECUTION_STATUS.SKIPPED,
	approved_for_reporting: EXECUTION_STATUS.FAILED,
	reported_in_qase: EXECUTION_STATUS.FAILED
};

/** loadExecutionStates terminal states (#24401). */
const LOAD_STATE_MAP = {
	COMPLETED: EXECUTION_STATUS.PASSED,
	FAILED: EXECUTION_STATUS.FAILED,
	BLOCKED: EXECUTION_STATUS.BLOCKED,
	'TIMED OUT': EXECUTION_STATUS.FAILED,
	'PARTIALLY COMPLETED': EXECUTION_STATUS.INCONCLUSIVE
};

/**
 * qa dynamic-events verification vocabulary (migration 054):
 * unverified, verified, not-verified, failed verification.
 */
const VERIFICATION_MAP = {
	unverified: EXECUTION_STATUS.INCONCLUSIVE,
	verified: EXECUTION_STATUS.PASSED,
	'not-verified': EXECUTION_STATUS.FAILED,
	'failed verification': EXECUTION_STATUS.FAILED
};

/**
 * Run lifecycle words — the qa run store's own `status` column (UCB-11):
 * running/paused → In Progress, completed → Passed, failed/error → Failed,
 * blocked → Blocked, cancelled/stopped → Skipped. These are the words
 * /api/sessions rows carry, so trend rollups can bucket runs into the
 * unified vocabulary without changing the store.
 */
const RUN_LIFECYCLE_MAP = {
	running: EXECUTION_STATUS.IN_PROGRESS,
	paused: EXECUTION_STATUS.IN_PROGRESS,
	completed: EXECUTION_STATUS.PASSED,
	failed: EXECUTION_STATUS.FAILED,
	error: EXECUTION_STATUS.FAILED,
	blocked: EXECUTION_STATUS.BLOCKED,
	cancelled: EXECUTION_STATUS.SKIPPED,
	stopped: EXECUTION_STATUS.SKIPPED
};

const UNIFIED_BY_LEGACY = {
	...REPORT_STATE_MAP,
	...PHASE_LADDER_MAP,
	...EXECUTION_STEP_MAP,
	...NETWORK_RUNTIME_ISSUE_MAP,
	...JOB_LIFECYCLE_MAP,
	...LOAD_STATE_MAP,
	...VERIFICATION_MAP,
	...RUN_LIFECYCLE_MAP,
	// ai_test_generation_jobs uses the JOB_LIFECYCLE_MAP shape; 'blocked'
	// appears in several ladders already covered.
};

/** The mapping table itself — exported for tests and report tooling. */
export const LEGACY_STATUS_MAP = Object.freeze({ ...UNIFIED_BY_LEGACY });

/* ------------------------------------------------------------------ *
 * Finding traceability block
 * ------------------------------------------------------------------ */

const text = (value, max = 300) => String(value ?? '').trim().slice(0, max) || null;

/**
 * Build the standardized traceability block the master prompt requires on
 * every result, from a QA finding (qa/findings.js candidate shape) plus run
 * context. Fields absent from the input stay null — never invented:
 * the block is the CONTRACT, and an honest null is the correct value for
 * "not recorded".
 *
 * Master prompt: Test Case ID, Project ID, Test Run ID, browser, version,
 * OS, URL, module, timestamp, expected, actual, error, screenshot evidence,
 * logs, defect reference.
 */
export function findingTraceability(finding, context = {}) {
	const record = finding ?? {};
	const ctx = context ?? {};
	return {
		testCaseId: text(ctx.testCaseId ?? record.testCaseId ?? record.data?.testCaseId, 120),
		projectId: text(ctx.projectId, 120),
		runId: text(ctx.runId ?? record.runId, 120),
		browser: text(ctx.browser ?? record.engine ?? record.data?.browser, 60),
		browserVersion: text(ctx.browserVersion ?? record.data?.browserVersion, 60),
		os: text(ctx.os ?? record.data?.platform, 120),
		url: text(ctx.url ?? record.url, 2000),
		module: text(ctx.module ?? record.category ?? record.detector, 200),
		timestamp: record.ts ?? record.capturedAt ?? ctx.timestamp ?? null,
		expected: text(record.expected, 1500),
		actual: text(record.actual, 2500),
		error: text(record.data?.error ?? record.error, 500),
		evidenceRef: Array.isArray(record.evidenceRefs) && record.evidenceRefs.length
			? record.evidenceRefs.map(ref => text(ref.id ?? ref.ref, 64)).filter(Boolean).slice(0, 40)
			: (text(record.evidence, 64) ? [text(record.evidence, 64)] : []),
		logsRef: text(ctx.logsRef ?? record.data?.logsRef, 300),
		defectRef: text(record.bugRef ?? ctx.defectRef ?? record.data?.bugNumber, 120),
		// The unified status this finding's lifecycle maps to (read API).
		executionStatus: toExecutionStatus(record.status) ?? EXECUTION_STATUS.IN_PROGRESS
	};
}

/**
 * Attach the traceability block to a finding object ADDITIVELY (the finding
 * keeps every legacy field; traceability rides on `traceability`). Returns a
 * new object — never mutates the input.
 */
export function withTraceability(finding, context) {
	const traceability = findingTraceability(finding, context);
	return { ...finding, traceability };
}
