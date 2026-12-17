/**
 * Phase 11 Edge (#24933) · Edge AI test generation review surface.
 *
 * Pure functions only — no DOM, no fetch. The view layer renders from these
 * shapes; the logic is unit-testable without a browser.
 *
 * REUSE: the Safari-era domGenView.js surface stays untouched for the shared
 * track; this module adds ONLY the Edge track's additions:
 *   - Edge category labels (3 new categories + Edge view of the shared ones);
 *   - preview-card fields (22-field QASE schema view for the Edge track,
 *     incl. DOM element + selector + evidence + confidence + duplicate status);
 *   - action wiring for approve/reject/edit/regenerate/bulk/save/view
 *     element/compare — the payloads the existing REST routes accept;
 *   - honest "never mixed" display: generation state chips are distinct from
 *     execution pass/fail (execution results come from the Edge interaction
 *     engine only, on explicit request).
 */

import { CATEGORY_LABELS as SHARED_CATEGORY_LABELS } from './domGenView.js';

export const EDGE_TRACK = 'edge';

/** Edge category labels — the 3 Edge additions on top of the shared 11. */
export const EDGE_CATEGORY_LABELS = Object.freeze({
	...SHARED_CATEGORY_LABELS,
	'network-runtime': 'Network / runtime',
	'edge-compat': 'Edge compatibility',
	'high-risk-workflow': 'High-risk workflow',
});

export const EDGE_ALL_CATEGORIES = Object.freeze(Object.keys(EDGE_CATEGORY_LABELS));

/** The browser shown for Edge-track cases — from the record, never invented. */
export function browserLabel(record) {
	const scope = record?.browserScope ?? record?.record?.browserScope ?? null;
	if (scope === 'edge') return 'Microsoft Edge';
	if (scope === 'webkit') return 'Safari';
	if (scope === 'chromium') return 'Chrome/Chromium';
	if (scope === 'firefox') return 'Firefox';
	return 'Browser-agnostic';
}

/**
 * One staged item → the full preview card (§9 of the phase prompt): title,
 * browser, URL, category, priority, preconditions, steps, test data,
 * expected result, DOM element, selector, evidence refs, confidence
 * (level + explanation + issues), duplicate status, review status.
 * Everything is DERIVED from the staged record + meta — nothing invented;
 * missing fields render as explicit nulls so the UI can say "not recorded".
 */
export function previewCard(item) {
	if (!item) return null;
	const record = item.record ?? {};
	const meta = item.meta ?? {};
	return {
		index: item.index,
		title: record.title ?? null,
		browser: browserLabel(item),
		url: record.targetPage ?? meta.targetPage ?? null,
		category: record.category ?? null,
		categoryLabel: EDGE_CATEGORY_LABELS[record.category] ?? record.category ?? null,
		priority: record.priority ?? null,
		preconditions: record.preconditions ?? [],
		steps: record.steps ?? [],
		testData: record.testData ?? null,
		expected: record.expected ?? null,
		domElement: {
			elementId: meta.elementId ?? null,
			selector: meta.selector ?? record.selector ?? null,
			fingerprint: meta.fingerprint ?? null,
		},
		evidence: {
			evidenceRefs: meta.evidenceRefs ?? record.expected?.evidenceRefs ?? [],
			sourcePhase: meta.sourcePhase ?? null,
		},
		confidence: {
			level: meta.confidence?.level ?? null,
			explanation: meta.confidence?.explanation ?? null,
			issues: meta.validation?.issues ?? [],
		},
		duplicate: item.duplicate ?? meta.duplicate ?? null,
		reviewStatus: item.reviewStatus ?? 'pending_review',
		generationSource: meta.generationSource ?? null,
	};
}

/**
 * Per-case ACTIONS the review surface offers (§9). Each entry is the exact
 * REST payload the existing routes accept — enabled only when the state
 * honestly allows it:
 *   - approve: disabled for duplicate_detected (existing case stands) and
 *     for low-confidence/invalid validation (no auto-approve);
 *   - regenerate: only for rejected or stale cases (never approved ones);
 *   - compare: only when a duplicate match exists;
 *   - viewElement: only when element evidence exists.
 */
export function caseActions(item) {
	if (!item) return [];
	const status = item.reviewStatus ?? 'pending_review';
	const meta = item.meta ?? {};
	const confidence = meta.confidence ?? {};
	const validation = meta.validation ?? {};
	const isDuplicate = status === 'duplicate_detected';
	const unapprovable = confidence.level === 'low' || validation.status === 'invalid';
	const canApprove = !isDuplicate && !unapprovable && status !== 'saved_to_qase';
	const actions = [];
	actions.push({
		action: 'review',
		decision: 'approved',
		enabled: canApprove,
		reason: isDuplicate ? 'Exact duplicate — the existing case stands.' : unapprovable ? 'Low confidence or invalid validation — edit or reject instead.' : '',
	});
	actions.push({
		action: 'review',
		decision: 'rejected',
		enabled: status !== 'saved_to_qase',
		reason: '',
	});
	actions.push({
		action: 'edit',
		enabled: status !== 'saved_to_qase' && status !== 'duplicate_detected',
		reason: status === 'duplicate_detected' ? 'Duplicates are read-only; the existing case is the source of truth.' : '',
	});
	actions.push({
		action: 'regenerate',
		enabled: status === 'rejected' || validation.status === 'dom_reference_changed' || validation.status === 'invalid',
		reason: 'Regeneration targets rejected, stale or invalid cases only.',
	});
	actions.push({
		action: 'viewElement',
		enabled: Boolean(meta.elementId || meta.selector),
		reason: meta.elementId || meta.selector ? '' : 'No DOM element recorded for this case.',
	});
	actions.push({
		action: 'compare',
		enabled: Boolean(meta.duplicate?.matches?.length),
		reason: meta.duplicate?.matches?.length ? '' : 'No existing case to compare with.',
	});
	return actions;
}

/**
 * Bulk actions for the batch header: bulk approve is only meaningful when at
 * least one pending item is APPROVABLE (never auto-approves low confidence);
 * save only when at least one approved item exists.
 */
export function bulkActions(batch) {
	if (!batch) return { bulkApprove: { enabled: false, reason: 'No batch.' }, bulkReject: { enabled: false, reason: 'No batch.' }, save: { enabled: false, reason: 'No batch.' } };
	if (batch.saved) {
		return {
			bulkApprove: { enabled: false, reason: 'This batch was already saved.' },
			bulkReject: { enabled: false, reason: 'This batch was already saved.' },
			save: { enabled: false, reason: 'This batch was already saved.' },
		};
	}
	const items = batch.items ?? [];
	const approvable = items.filter(item => {
		const approve = (caseActions(item).find(a => a.action === 'review' && a.decision === 'approved'));
		return approve?.enabled && item.reviewStatus === 'pending_review';
	}).length;
	const rejectable = items.filter(item => item.reviewStatus === 'pending_review').length;
	const approved = items.filter(item => item.reviewStatus === 'approved').length;
	return {
		bulkApprove: { enabled: approvable > 0, reason: approvable ? '' : 'No pending case can be approved (duplicates/low confidence stay excluded).' },
		bulkReject: { enabled: rejectable > 0, reason: rejectable ? '' : 'No pending cases.' },
		save: { enabled: approved > 0, reason: approved ? '' : 'Approve at least one case to save.' },
	};
}

/**
 * Job-state chip for the generation job view — the §14 taxonomy. This is the
 * GENERATION lifecycle only; execution pass/fail never appears here.
 */
export const JOB_STATE_LABELS = Object.freeze({
	pending: { label: 'Pending', tone: 'neutral' },
	queued: { label: 'Queued', tone: 'neutral' },
	'analyzing-dom': { label: 'Analyzing DOM', tone: 'progress' },
	'generating-tests': { label: 'Generating tests', tone: 'progress' },
	'validating-tests': { label: 'Validating tests', tone: 'progress' },
	'checking-duplicates': { label: 'Checking duplicates', tone: 'progress' },
	'awaiting-qa-review': { label: 'Awaiting QA review', tone: 'warning' },
	completed: { label: 'Completed', tone: 'ready' },
	'partially-completed': { label: 'Partially completed', tone: 'warning' },
	failed: { label: 'Failed', tone: 'rejected' },
	cancelled: { label: 'Cancelled', tone: 'neutral' },
});

export function jobStateChip(state) {
	return JOB_STATE_LABELS[state] ?? { label: String(state ?? 'unknown'), tone: 'neutral' };
}

/**
 * The generation request for the Edge track (POST /api/test-cases/generate
 * with mode dom + track edge). Returns null when no valid categories are
 * selected — the caller shows an honest inline message.
 */
export function edgeGenerationRequest(runId, selectedCategories, { preview = true } = {}) {
	const categories = (selectedCategories ?? []).filter(c => EDGE_ALL_CATEGORIES.includes(c));
	if (!categories.length) return null;
	return { mode: 'dom', track: 'edge', runId, categories, preview };
}

/**
 * Execution vs generation separation (§10): the chip/summary for an
 * executed case derives from the EXECUTION record only. Generation state
 * and execution outcome are NEVER merged into one field.
 */
export function executionSummary(executionRecord) {
	if (!executionRecord) return null;
	const executionStatus = executionRecord.status ?? 'not executed';
	return {
		generationStatus: executionRecord.generationStatus ?? null,
		executionStatus,
		passed: executionStatus === 'passed',
		summary: `${executionRecord.generationStatus ?? 'generated'} · executed: ${executionStatus}`,
	};
}
