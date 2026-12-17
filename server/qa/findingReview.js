/**
 * Phase 11 · C (#21822): Finding → Bug promotion with QA engineer review.
 *
 * The core architectural rule: a Finding is an observation QASE detected; a
 * Bug is an issue a human confirmed as a defect. The engine never creates a
 * bug without a review record, never transitions bug status, never deletes
 * anything. All state lives on the FINDING side (session.findingReviews map
 * + append-only history per finding) — the bug tracker's schema and
 * lifecycle are untouched.
 *
 * Purity: the functions here are deterministic and side-effect free except
 * the bug-service call inside applyReviewAction (which the route layer owns
 * the transactionality of: history is only appended AFTER the bug mutation
 * succeeds, so a failed create leaves no "success" audit entry).
 */
// Bug tracker severities (bugService does not export them as a module
// constant; the frozen list here mirrors its validation exactly).
const BUG_SEVERITIES = Object.freeze(['low', 'medium', 'high', 'critical']);

export const REVIEW_ACTIONS = Object.freeze(['confirm', 'reject', 'edit', 'assign', 'link', 'markDuplicate', 'attachAiAnalysis']);
export const REVIEW_STATES = Object.freeze(['unreviewed', 'confirmed', 'rejected']);
export const MAX_HISTORY_ENTRIES = 200;
const DESCRIPTION_MAX = 4000;
const REASON_MAX = 1000;
const BUG_NUMBER_PATTERN = /^BUG-\d{1,8}$/;

// Phase 12 (#22881): priority ladder, SEPARATE from severity. Mirrors
// bugService.PRIORITIES exactly (bugService is not importable here without a
// cycle — the lists are frozen in lockstep, tested in bugModel.test.js).
const PRIORITIES = Object.freeze(['requires-review', 'low', 'medium', 'high', 'urgent']);

/** Phase 12 (#22881): verification outcome label → snake_case status code. */
function phase12VerificationCode(outcome) {
	const map = {
		'Verified Defect': 'verified_defect',
		'Potential Defect': 'potential_defect',
		'Environment Issue': 'environment_issue',
		'Expected Behavior': 'expected_behavior',
		'Informational': 'informational',
		'Inconclusive': 'inconclusive'
	};
	return map[outcome] ?? null;
}

export class FindingReviewError extends Error {
	constructor(message, code, status = 400) {
		super(message);
		this.name = 'FindingReviewError';
		this.code = code;
		this.status = status;
	}
}

const text = (value, max, label) => {
	if (value === undefined || value === null) return null;
	if (typeof value !== 'string') throw new FindingReviewError(`${label} must be a string.`, 'QASE_REVIEW_INVALID');
	const trimmed = value.trim();
	if (trimmed.length > max) throw new FindingReviewError(`${label} must be at most ${max} characters.`, 'QASE_REVIEW_INVALID');
	return trimmed || null;
};

/** Review record shape for a fresh finding. */
function blankReview() {
	return { state: 'unreviewed', history: [], linkedBugNumber: null, assigneeUserId: null, duplicateOf: null, reviewedAt: null };
}

/** Read (creating lazily on WRITE only — reads never fabricate state) the
 *  review record for a finding. Returns undefined when nothing exists. */
export function readReview(session, findingId) {
	return session?.findingReviews?.[findingId] ? structuredClone(session.findingReviews[findingId]) : undefined;
}

function ensureReviewSlot(session, findingId) {
	if (!session.findingReviews || typeof session.findingReviews !== 'object') session.findingReviews = {};
	if (!session.findingReviews[findingId]) session.findingReviews[findingId] = blankReview();
	return session.findingReviews[findingId];
}

/**
 * Run an action with transactional review-slot semantics: if the slot did not
 * exist before the action and the action throws, the eagerly created blank
 * record is removed again — a failed action must not fabricate review state
 * on the session (readReview would return a blank record that never existed).
 */
async function withReviewSlot(session, findingId, run) {
	const preExisting = Boolean(session.findingReviews?.[findingId]);
	try {
		return await run(ensureReviewSlot(session, findingId));
	} catch (error) {
		if (!preExisting) {
			// Only drop a record WE created (blankReview state) — never a real one.
			const slot = session.findingReviews?.[findingId];
			if (slot && slot.state === 'unreviewed' && Array.isArray(slot.history) && slot.history.length === 0
				&& slot.linkedBugNumber === null && slot.assigneeUserId === null && slot.duplicateOf === null) {
				delete session.findingReviews[findingId];
			}
		}
		throw error;
	}
}

function appendHistory(review, entry) {
	review.history = [...(review.history ?? []), entry].slice(-MAX_HISTORY_ENTRIES);
}

/**
 * Compose the bug description from STRUCTURED REPRODUCTION — executed data
 * only: run id, test case ref, executed steps (finding.steps, never
 * invented), expected vs actual, evidence refs, element detail, correlation
 * summary, viewports, URL. AI-inferred expectations (source 'auto' test
 * case) are labeled, never presented as confirmed requirements.
 */
export function composeBugDescription({ finding, session, testCase }) {
	const lines = [];
	lines.push(`Detected by QASE on run ${session.id} (${session.title ?? session.mode}).`);
	if (session.linkedTestCaseId || testCase?.caseNumber) {
		const inferred = testCase?.source === 'auto';
		lines.push(`Test case: ${testCase?.caseNumber ?? session.linkedTestCaseId}${inferred ? ' (AI-generated test case — expectations below are AI-inferred, not confirmed requirements)' : ''}.`);
	}
	if (finding.url) lines.push(`URL: ${finding.url}`);
	if (Array.isArray(finding.viewports) && finding.viewports.length) {
		lines.push(`Viewports: ${finding.viewports.join(', ')}.`);
	}
	const steps = Array.isArray(finding.steps) ? finding.steps.filter(Boolean) : [];
	if (steps.length) {
		lines.push('');
		lines.push('Steps to reproduce (executed by QASE):');
		steps.forEach((step, index) => lines.push(`${index + 1}. ${step}`));
	} else {
		lines.push('');
		lines.push('Steps to reproduce: none recorded (defect observed during exploration).');
	}
	lines.push('');
	lines.push(`Expected: ${finding.expected ?? '—'}`);
	lines.push(`Actual: ${finding.actual ?? '—'}`);
	if (Array.isArray(finding.evidenceRefs) && finding.evidenceRefs.length) {
		lines.push('');
		lines.push('Evidence:');
		for (const ref of finding.evidenceRefs.slice(0, 40)) {
			lines.push(`- [${ref.type}] ${ref.id} (${ref.ref ?? 'in-run signal'})`);
		}
	}
	if (finding.element?.selector || finding.element?.tag) {
		const element = finding.element;
		lines.push('');
		lines.push(`Affected element: ${element.tag ?? '?'}${element.id ? `#${element.id}` : ''}${element.selector ? ` (${element.selector})` : ''}${element.accessibleName ? ` — accessible name "${element.accessibleName}"` : ''}.`);
	}
	if (finding.correlation?.rootCause) {
		const root = finding.correlation.rootCause;
		lines.push('');
		lines.push(`Root-cause hint (correlated, confidence ${(root.confidence ?? 0.5).toFixed(2)}, type ${root.type}): ${root.hint ?? 'see correlation cluster'}.`);
	}
	if (finding.artifactId) {
		lines.push('');
		lines.push(`Evidence screenshot/DOM artifact: ${finding.artifactId}.`);
	}
	const description = lines.join('\n').slice(0, DESCRIPTION_MAX);
	return description;
}

/** Map a finding severity to a bug severity: the bug tracker has no 'info'. */
export function mapSeverityForBug(findingSeverity) {
	const severity = String(findingSeverity ?? 'medium').toLowerCase();
	if (severity === 'info' || severity === 'informational') {
		return { severity: 'low', note: 'Promoted from an informational finding; bug tracker has no info severity.' };
	}
	if (!BUG_SEVERITIES.includes(severity)) {
		return { severity: 'medium', note: 'Unknown finding severity mapped to medium.' };
	}
	return { severity, note: null };
}

/**
 * Apply a review action. `hooks` carries the side effects the route layer
 * owns: { createBug(input) → bug, linkOccurrence(...), getBug(bugNumber) }.
 * On ANY hook failure the error propagates BEFORE history is appended — the
 * review record never claims an action that did not happen.
 */
export async function applyReviewAction({ session, finding, action, actor, input = {}, hooks = {} }) {
	if (!finding) throw new FindingReviewError('Finding not found.', 'QASE_FINDING_NOT_FOUND', 404);
	if (!REVIEW_ACTIONS.includes(action)) {
		throw new FindingReviewError(`action must be one of: ${REVIEW_ACTIONS.join(', ')}.`, 'QASE_REVIEW_INVALID');
	}
	const at = Date.now();
	return withReviewSlot(session, finding.id, (review) => performReviewAction({ review, session, finding, action, actor, input, hooks, at }));
}

async function performReviewAction({ review, session, finding, action, actor, input, hooks, at }) {
	const actorEntry = {
		actorUserId: actor?.userId ?? actor?.id ?? null,
		actorRole: actor?.role ?? null,
		action,
		at
	};

	if (action === 'confirm') {
		// Idempotent: a finding already linked returns the existing bugNumber.
		const existingNumber = review.linkedBugNumber ?? finding.linkedBugNumber ?? null;
		if (existingNumber) {
			appendHistory(review, { ...actorEntry, bugNumber: existingNumber, note: 'Idempotent re-confirm: existing bug returned, no new bug created.' });
			review.state = 'confirmed';
			review.linkedBugNumber = existingNumber;
			review.reviewedAt = at;
			return { review: structuredClone(review), bugNumber: existingNumber, bug: null, idempotent: true };
		}
		const reason = text(input.reason, REASON_MAX, 'reason');
		if (input.reason !== undefined && reason === null) {
			throw new FindingReviewError('reason must be a non-empty string.', 'QASE_REVIEW_INVALID');
		}
		if (typeof hooks.createBug !== 'function') {
			throw new FindingReviewError('Bug creation is not available on this instance.', 'QASE_REVIEW_BUG_UNAVAILABLE', 501);
		}
		const severityMapping = mapSeverityForBug(input.severity ?? finding.severity);
		// Phase 12 (#22883): the reviewer MAY set priority (human decision —
		// the engine never does). Validated against the bugService ladder;
		// absent → requires-review.
		let priority = 'requires-review';
		if (input.priority !== undefined && input.priority !== null && input.priority !== '') {
			priority = String(input.priority).toLowerCase();
			if (!PRIORITIES.includes(priority)) {
				throw new FindingReviewError(`priority must be one of: ${PRIORITIES.join(', ')}.`, 'QASE_REVIEW_INVALID');
			}
		}
		const description = composeBugDescription({ finding, session, testCase: input.testCase ?? null });
		// Status is deliberately NOT passed: the service default is 'open' and
		// the review layer must never transition a bug's lifecycle.
		const bug = await hooks.createBug({
			title: text(input.title ?? finding.title, 300, 'title') ?? finding.title.slice(0, 300),
			description,
			severity: severityMapping.severity,
			category: finding.category ?? null,
			expected: finding.expected ?? null,
			actual: finding.actual ?? null,
			steps: Array.isArray(finding.steps) ? finding.steps.slice(0, 50) : [],
			linkedRunId: session.id,
			linkedTestCaseId: session.linkedTestCaseId ?? null,
			environmentId: session.environmentId ?? null,
			evidence: [{ type: 'finding', findingId: finding.id, runId: session.id, detector: finding.detector ?? null, artifactId: finding.artifactId ?? null }],
			// Phase 11 B dedupe key: the promoted bug carries the finding's
			// fingerprint so future runs recognize it instead of re-reporting.
			fingerprint: finding.fingerprint ?? null,
			// Phase 12 (#22881): provenance at promotion time — the bug row
			// records where it came from and what the engine verified. All
			// sourced from the finding; priority stays requires-review (never
			// invented by the engine, spec §9).
			sourceModule: finding.sourceModule ?? 'finding-review',
			defectCategory: typeof input.defectCategory === 'string' && input.defectCategory.trim()
				? input.defectCategory.trim().slice(0, 100)
				: (finding.defectCategory ?? null),
			priority,
			verificationStatus: finding.reviewRouting?.verification?.outcome
				? phase12VerificationCode(finding.reviewRouting.verification.outcome)
				: null,
			firstDetectedAt: Number.isFinite(finding.ts) ? new Date(finding.ts).toISOString() : null,
			lastDetectedAt: at
		});
		const bugNumber = bug?.bugNumber ?? bug?.bug_number;
		if (!bugNumber) throw new FindingReviewError('Bug creation returned no bug number.', 'QASE_REVIEW_BUG_FAILED', 500);
		review.state = 'confirmed';
		review.linkedBugNumber = bugNumber;
		review.reviewedAt = at;
		appendHistory(review, { ...actorEntry, bugNumber, changes: { severity: severityMapping.severity, priority, fingerprint: finding.fingerprint ?? null }, reason, note: severityMapping.note ?? undefined });
		return { review: structuredClone(review), bugNumber, bug, idempotent: false };
	}

	if (action === 'reject') {
		const reason = text(input.reason, REASON_MAX, 'reason');
		if (!reason) throw new FindingReviewError('reject requires a non-empty reason.', 'QASE_REVIEW_INVALID');
		review.state = 'rejected';
		review.reviewedAt = at;
		appendHistory(review, { ...actorEntry, reason });
		return { review: structuredClone(review), bugNumber: null, bug: null, idempotent: false };
	}

	if (action === 'edit') {
		const changes = {};
		for (const key of ['title', 'severity', 'expected', 'actual']) {
			if (input[key] !== undefined) {
				const value = text(input[key], key === 'title' ? 300 : 1000, key);
				if (key === 'severity' && value && !BUG_SEVERITIES.includes(value.toLowerCase())) {
					throw new FindingReviewError(`severity must be one of: ${BUG_SEVERITIES.join(', ')}.`, 'QASE_REVIEW_INVALID');
				}
				changes[key] = value;
			}
		}
		if (Object.keys(changes).length === 0) {
			throw new FindingReviewError('edit requires at least one of title/severity/expected/actual.', 'QASE_REVIEW_INVALID');
		}
		// Edits add a review.* namespace on the FINDING — detector evidence
		// (expected/actual/evidence) is never overwritten.
		review.edits = { ...(review.edits ?? {}), ...changes };
		appendHistory(review, { ...actorEntry, changes });
		return { review: structuredClone(review), bugNumber: null, bug: null, idempotent: false };
	}

	if (action === 'assign') {
		const assigneeUserId = typeof input.assigneeUserId === 'string' ? input.assigneeUserId.trim().slice(0, 128) : '';
		if (!assigneeUserId) throw new FindingReviewError('assign requires a non-empty assigneeUserId.', 'QASE_REVIEW_INVALID');
		const previous = review.assigneeUserId;
		review.assigneeUserId = assigneeUserId;
		appendHistory(review, { ...actorEntry, changes: { assigneeUserId, previous } });
		return { review: structuredClone(review), bugNumber: null, bug: null, idempotent: false };
	}

	if (action === 'link') {
		const bugNumber = typeof input.bugNumber === 'string' ? input.bugNumber.trim() : '';
		if (!BUG_NUMBER_PATTERN.test(bugNumber)) {
			throw new FindingReviewError('link requires a valid bug number (BUG-XXXX).', 'QASE_REVIEW_INVALID');
		}
		if (typeof hooks.getBug === 'function') {
			const bug = await hooks.getBug(bugNumber).catch(() => null);
			if (!bug) throw new FindingReviewError(`Unknown bug ${bugNumber}.`, 'QASE_REVIEW_BUG_NOT_FOUND', 404);
		}
		const previous = review.linkedBugNumber;
		review.linkedBugNumber = bugNumber;
		// Spec: the finding's own linkedBugNumber is set (the finding row shows
		// its bug reference), not just the review record.
		finding.linkedBugNumber = bugNumber;
		review.reviewedAt = at;
		appendHistory(review, { ...actorEntry, bugNumber, changes: { previous } });
		// Occurrence append is best-effort AFTER the link is recorded — the
		// finding's dedupe metadata is the source of truth. The originalRef is
		// the finding itself: the review link is an occurrence of the defect
		// being routed to the existing bug.
		if (typeof hooks.linkOccurrence === 'function') {
			await hooks.linkOccurrence(session, finding, { id: finding.id, runId: session.id }, {
				findingId: finding.id, runId: session.id, ts: at, matchedOn: ['review_link'], bugNumber
			}).catch(() => undefined);
		}
		return { review: structuredClone(review), bugNumber, bug: null, idempotent: false };
	}

	if (action === 'attachAiAnalysis') {
		// Phase 12 (#22883): store an ADVISORY AI analysis record on the
		// finding's review slot. The record must be the stamped output of the
		// #22882 module (kind 'ai-suggestion-record', advisory: true) — this
		// action is a filing action only: it never changes state, never
		// confirms anything, and the analysis is attached at most once per
		// generation (re-attach replaces the record, append-only history keeps
		// every prior one visible).
		const record = input.record;
		if (!record || typeof record !== 'object' || record.kind !== 'ai-suggestion-record' || record.advisory !== true) {
			throw new FindingReviewError('attachAiAnalysis requires a stamped ai-suggestion-record (advisory only).', 'QASE_REVIEW_INVALID');
		}
		if (record.findingId && String(record.findingId) !== String(finding.id)) {
			throw new FindingReviewError('The analysis record belongs to a different finding.', 'QASE_REVIEW_INVALID');
		}
		review.aiAnalysis = record;
		appendHistory(review, { ...actorEntry, changes: { suggestions: (record.suggestions ?? []).length, model: record.model ?? null }, note: 'AI analysis attached (advisory only — never auto-confirmed).' });
		return { review: structuredClone(review), bugNumber: null, bug: null, idempotent: false };
	}

	// markDuplicate
	const status = input.status === 'confirmed_duplicate' ? 'confirmed_duplicate' : 'potential_duplicate';
	const originalId = typeof input.originalId === 'string' ? input.originalId.trim().slice(0, 128) : '';
	if (!originalId) throw new FindingReviewError('markDuplicate requires a non-empty originalId.', 'QASE_REVIEW_INVALID');
	review.duplicateOf = originalId;
	// Spec: the human override is visible on the finding's own dedupe view —
	// the engine's dedupe status is superseded (not deleted) by the reviewer's
	// decision, and the aggregate/queue logic can see it.
	finding.dedupe = {
		...(finding.dedupe ?? {}),
		status,
		originalId,
		reviewOverride: true,
		matchedOn: ['reviewer_mark_duplicate'],
		linkedAt: at
	};
	appendHistory(review, { ...actorEntry, changes: { status, originalId } });
	return { review: structuredClone(review), bugNumber: null, bug: null, idempotent: false };
}

/**
 * Cross-run review queue: unreviewed or pending findings, with dedupe match
 * hints for the reviewer. Pure over aggregate rows.
 */
export function buildReviewQueue(rows, { limit = 100 } = {}) {
	const queue = [];
	for (const row of rows) {
		const review = row.review ?? undefined;
		const state = review?.state ?? 'unreviewed';
		if (state !== 'unreviewed') continue;
		queue.push({
			id: row.id,
			runId: row.runId,
			runTitle: row.runTitle,
			title: row.title,
			severity: row.severity,
			category: row.category,
			url: row.url,
			ts: row.ts,
			fingerprint: row.fingerprint ?? null,
			confidenceClass: row.detection?.confidenceClass ?? null,
			processingStatus: row.processingStatus ?? null,
			potentialDuplicates: (row.dedupe?.matches ?? []).map(match => ({
				id: match.id, kind: match.kind, bugNumber: match.bugNumber ?? null,
				title: match.title, matchScore: match.matchScore, matchedOn: match.matchedOn
			})),
			// Phase 12 (#22883): the routing surface in the queue itself, so
			// the reviewer sees verification / duplicate / root-cause context
			// BEFORE opening the detail. Sourced from the finding row — the
			// aggregate surface carries reviewRouting on committed findings.
			reviewRouting: row.reviewRouting ? {
				required: row.reviewRouting.required !== false,
				reason: row.reviewRouting.reason ?? null,
				verification: row.reviewRouting.verification
					? {
						outcome: row.reviewRouting.verification.outcome ?? null,
						canConfirm: row.reviewRouting.verification.canConfirm ?? null,
						blockers: (row.reviewRouting.verification.blockers ?? []).slice(0, 10)
					}
					: null,
				duplicateLabel: row.reviewRouting.duplicateLabel ?? null,
				rootCauseClass: row.reviewRouting.rootCauseClass ?? null,
				hasBugDraft: Boolean(row.reviewRouting.bugDraft)
			} : null
		});
	}
	return queue.slice(0, Math.min(limit, 500));
}
