/**
 * Safari DOM Bug Detection and Evidence Engine — Phase 12 S7 (#23506).
 *
 * The Safari defect review layer: the 8-state ladder on findings + the
 * review-queue/search surface + QASE bug integration through the EXISTING
 * findingReview confirm path (Option A — no parallel bug creation).
 *
 * Honest rules:
 *   - the ladder is additive: finding.safariDefect.status is a NEW field;
 *     the existing QA review ladder (unreviewed/confirmed/rejected) and
 *     finding status are never overwritten
 *   - transitions are reviewer-driven only; the engine writes exactly the
 *     states it can honestly write ('detected', 'pending_review',
 *     'needs_investigation')
 *   - 'reported_in_qase' is only written AFTER a reviewer confirmed via the
 *     findingReview path and a bug number exists — never before
 *   - text search is bounded and only over reviewer-visible fields
 */
import {
	SAFARI_DEFECT_STATUSES,
	DEFECT_OUTCOMES,
	DEFECT_PRIORITIES,
} from './safariDefectConstants.js';

export const SAFARI_REVIEW_VERSION = '1.0.0';

/** Reviewer-writable transitions: from → allowed next states. */
const TRANSITIONS = Object.freeze({
	detected: ['pending_review', 'needs_investigation', 'confirmed', 'rejected_not_a_defect', 'duplicate', 'approved_for_reporting'],
	pending_review: ['needs_investigation', 'confirmed', 'rejected_not_a_defect', 'duplicate'],
	needs_investigation: ['confirmed', 'rejected_not_a_defect', 'duplicate', 'pending_review'],
	confirmed: ['approved_for_reporting', 'rejected_not_a_defect'],
	rejected_not_a_defect: [],
	duplicate: [],
	approved_for_reporting: ['reported_in_qase'],
	reported_in_qase: [],
});

/** States the ENGINE may write; everything else is reviewer-only. */
export const ENGINE_WRITABLE_STATUSES = Object.freeze(['detected', 'pending_review', 'needs_investigation']);

const REVIEWABLE_STATUSES = Object.freeze(['confirmed', 'rejected_not_a_defect', 'duplicate', 'approved_for_reporting', 'reported_in_qase']);
const MANUAL_REVIEW_REQUIRED = new Set(['needs_investigation']);

const MAX_REASON = 1000;
const MAX_QUEUE = 200;

export class SafariDefectReviewError extends Error {
	constructor(message, code, status = 400) {
		super(message);
		this.name = 'SafariDefectReviewError';
		this.code = code;
		this.status = status;
	}
}

/**
 * Validate + apply a ladder transition on a finding's safariDefect layer.
 * Returns the updated stamp (never mutates silently — a new object).
 */
export function applyDefectStatusTransition({ finding, to, actor, reason, linkedBugNumber = null } = {}) {
	const current = finding?.safariDefect?.status;
	if (!current) {
		throw new SafariDefectReviewError('This finding carries no Safari defect stamp.', 'QASE_SAFARI_DEFECT_NOT_STAMPED', 404);
	}
	if (!SAFARI_DEFECT_STATUSES.includes(to)) {
		throw new SafariDefectReviewError(`safariDefectStatus must be one of: ${SAFARI_DEFECT_STATUSES.join(', ')}.`, 'QASE_SAFARI_DEFECT_INVALID');
	}
	const allowed = TRANSITIONS[current] ?? [];
	if (!allowed.includes(to)) {
		throw new SafariDefectReviewError(`Cannot transition ${current} → ${to}. Allowed: ${allowed.join(', ') || 'none (terminal).'}.`, 'QASE_SAFARI_DEFECT_TRANSITION');
	}
	const cleanReason = String(reason ?? '').trim().slice(0, MAX_REASON) || null;
	if (!cleanReason && to !== 'confirmed') {
		throw new SafariDefectReviewError(`${to} requires a reason.`, 'QASE_SAFARI_DEFECT_INVALID');
	}
	// reported_in_qase requires an actual bug link (the findingReview confirm
	// path created it — this layer only records the fact).
	if (to === 'reported_in_qase' && !linkedBugNumber && !finding.linkedBugNumber) {
		throw new SafariDefectReviewError('reported_in_qase requires the finding to be linked to a QASE bug (confirm it through the finding review path first).', 'QASE_SAFARI_DEFECT_NO_BUG');
	}
	const stamp = {
		...finding.safariDefect,
		status: to,
		needsManualReview: to === 'needs_investigation',
		transition: {
			from: current,
			to,
			at: Date.now(),
			actorUserId: actor?.userId ?? actor?.id ?? null,
			actorRole: actor?.role ?? null,
			reason: cleanReason,
		},
	};
	return stamp;
}

/** Reads the review surface fields off a stamped finding (bounded, honest). */
export function defectReviewRow(finding) {
	const stamp = finding?.safariDefect ?? null;
	const report = finding?.safariBugReport ?? null;
	const manifest = finding?.evidenceManifest ?? null;
	if (!stamp) return null;
	return {
		findingId: finding.id,
		title: String(finding.title ?? '').slice(0, 300),
		severity: finding.severity ?? null,
		safariDefectStatus: stamp.status,
		outcome: stamp.outcome ?? null,
		category: stamp.category ?? null,
		needsManualReview: stamp.needsManualReview ?? false,
		hasBugReport: Boolean(report),
		hasEvidence: Boolean(manifest?.entries?.length),
		evidenceCaptured: (manifest?.entries ?? []).some(e => e.kind === 'safari-screenshot' && e.status === 'captured'),
		linkedBugNumber: finding.linkedBugNumber ?? stamp.linkedBugNumber ?? null,
		workflow: finding.correlation?.workflow
			? { id: finding.correlation.workflow.workflowId, role: finding.correlation.workflow.role }
			: null,
		url: finding.url ?? null,
		ts: finding.ts ?? null,
	};
}

/**
 * Builds the Safari defect review queue with bounded text search. Search
 * covers reviewer-visible fields only (title, category, outcome, status,
 * workflow name) — never evidence content or internal records.
 */
export function buildSafariDefectReviewQueue(findings = [], { query = null, status = null, severity = null, limit = 100 } = {}) {
	const rows = [];
	for (const finding of Array.isArray(findings) ? findings : []) {
		const row = defectReviewRow(finding);
		if (!row) continue;
		if (status && row.safariDefectStatus !== status) continue;
		if (severity && row.severity !== String(severity).toLowerCase()) continue;
		if (query) {
			const needle = String(query).toLowerCase().slice(0, 200);
			const haystack = [
				row.title, row.category, row.outcome, row.safariDefectStatus,
				row.workflow?.id ?? null, row.url,
			].filter(Boolean).join(' ').toLowerCase();
			if (!haystack.includes(needle)) continue;
		}
		rows.push(row);
		if (rows.length >= Math.min(limit, MAX_QUEUE)) break;
	}
	const counts = {};
	for (const row of rows) counts[row.safariDefectStatus] = (counts[row.safariDefectStatus] ?? 0) + 1;
	return {
		version: SAFARI_REVIEW_VERSION,
		queue: rows,
		total: rows.length,
		counts,
		search: query ? { query: String(query).slice(0, 200), matched: rows.length } : null,
	};
}

/**
 * The QASE bug integration bridge: when a reviewer confirms a Safari-stamped
 * finding through the EXISTING findingReview path, this records the ladder
 * transition toward reported_in_qase. Called with the review result — it
 * never creates bugs itself.
 */
export function onFindingReviewConfirmed({ finding, reviewResult } = {}) {
	if (!finding?.safariDefect) return null;
	const bugNumber = reviewResult?.bugNumber ?? finding.linkedBugNumber ?? null;
	if (!bugNumber) return null;
	const stamp = applyDefectStatusTransition({
		finding,
		to: 'confirmed',
		actor: { role: 'reviewer' },
		reason: reviewResult?.idempotent
			? 'Idempotent re-confirm through the existing review path — bug already linked.'
			: `Reviewer confirmed through the finding review path; QASE bug ${bugNumber} created.`,
		linkedBugNumber: bugNumber,
	});
	finding.safariDefect = stamp;
	finding.linkedBugNumber = bugNumber;
	return { stamp, bugNumber };
}

/**
 * Priority assignment — reviewer-only, validated against P0-P3. The engine
 * NEVER sets priority; this validates the human's choice at review time.
 */
export function validateReviewerPriority(priority) {
	if (priority === undefined || priority === null || priority === '') return null;
	const value = String(priority).toUpperCase();
	if (!DEFECT_PRIORITIES.includes(value)) {
		throw new SafariDefectReviewError(`priority must be one of: ${DEFECT_PRIORITIES.join(', ')}.`, 'QASE_SAFARI_DEFECT_INVALID');
	}
	return value;
}

export { REVIEWABLE_STATUSES, MANUAL_REVIEW_REQUIRED, DEFECT_OUTCOMES };
