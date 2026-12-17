/**
 * Phase 11 (#22677): presentation logic for AI-generated DOM test cases.
 *
 * Pure functions only — no DOM, no fetch. The view layer (testCaseView.js)
 * renders from these shapes so the logic is unit-testable without a browser.
 *
 * Honesty contract:
 *   - every display decision derives from fields the generation pipeline
 *     actually persists (confidence.class, risk.level, duplicate.kind,
 *     expectationSource, reviewForced) — nothing is invented here;
 *   - uncertain cases say so ("Needs review") instead of looking approved;
 *   - the approve flow never unlocks a High/Destructive-risk case unless the
 *     reviewer explicitly acknowledges the risk (riskApproval).
 */

export const CATEGORY_LABELS = Object.freeze({
	functional: 'Functional',
	positive: 'Positive',
	negative: 'Negative',
	boundary: 'Boundary',
	'form-validation': 'Form validation',
	navigation: 'Navigation',
	accessibility: 'Accessibility',
	responsive: 'Responsive',
	'dynamic-dom': 'Dynamic DOM',
	regression: 'Regression',
	'safari-compat': 'Safari compat',
});

export const ALL_CATEGORIES = Object.freeze(Object.keys(CATEGORY_LABELS));

/** Review status chip for the case row / details header. */
export function reviewStatusChip(record) {
	const gen = record?.generation;
	if (!gen) return { label: 'Manual', tone: 'neutral' };
	const status = gen.reviewStatus ?? 'Pending Review';
	if (status === 'Ready for Execution') return { label: 'Ready for execution', tone: 'ready' };
	if (status === 'Rejected') return { label: 'Rejected', tone: 'rejected' };
	if (status === 'Approved') return { label: 'Approved (manual)', tone: 'ready' };
	if (status === 'Modified') return { label: 'Modified — needs re-review', tone: 'modified' };
	if (status === 'Pending Review') {
		if (gen.expectationDemoted === true) return { label: 'Needs review — evidence unresolved', tone: 'warning' };
		if (gen.reviewForced === true) return { label: 'Needs review', tone: 'warning' };
		return { label: 'Pending review', tone: 'neutral' };
	}
	return { label: String(status), tone: 'neutral' };
}

/**
 * One-line confidence summary for the details block, derived from the
 * pipeline's transparent score + rationale (never recomputed here).
 * Legacy records carry a plain string ('low'/'high') — return '' so the
 * view's legacy fallback renders it instead of "Unknown confidence".
 */
export function confidenceLine(record) {
	const confidence = record?.generation?.confidence;
	if (!confidence || typeof confidence !== 'object') return '';
	const score = Number.isFinite(Number(confidence.score)) ? ` (${Number(confidence.score).toFixed(2)})` : '';
	return `${confidence.class ?? 'Unknown'} confidence${score}`;
}

/** Warning list for a generated case: confidence, duplicates, risk, evidence. */
export function caseWarnings(record) {
	const gen = record?.generation;
	if (!gen) return [];
	const warnings = [];
	if (gen.expectationDemoted === true) warnings.push('Expected result demoted to unknown — cited evidence did not resolve. Edit or reject before approving.');
	if (gen.duplicate?.kind === 'Likely Duplicate') warnings.push(`Likely duplicate of ${gen.duplicate.matches?.join(', ') ?? 'existing case(s)'} — a reviewer must decide whether both should survive.`);
	else if (gen.duplicate?.kind === 'Exact Duplicate') warnings.push('Exact duplicate of an existing case.');
	else if (gen.duplicate?.kind === 'Related Scenario') warnings.push(`Related to existing case(s) ${gen.duplicate.matches?.join(', ')}.`);
	else if (gen.duplicate?.kind === 'Requires Review') warnings.push('Possible duplicate — similarity in the uncertain band; reviewer must decide.');
	if (gen.confidence?.class === 'Low' || gen.confidence?.class === 'Insufficient Evidence') warnings.push('Low/insufficient evidence confidence — verify the expected result manually.');
	if (gen.risk?.level === 'High' || gen.risk?.level === 'Destructive') warnings.push(`${gen.risk.level} risk: explicit approval and synthetic data required.`);
	else if (gen.risk?.requiresApproval === true) warnings.push('This case requires explicit risk approval.');
	if (gen.reviewForced === true) warnings.push('Review is mandatory for this case (low confidence or unverified expectation).');
	return warnings;
}

/**
 * Approve-button state for a generated case. Mirrors the SERVER contract
 * (testCaseService.review):
 *   - expectationDemoted → approve disabled until edited/rejected;
 *   - High/Destructive (or risk.requiresApproval) → approve requires an
 *     explicit risk acknowledgement checkbox before it becomes clickable;
 *   - the payload only includes riskApproval when the box is checked.
 */
export function approveAction(record) {
	const gen = record?.generation;
	if (!gen) return { enabled: true, needsRiskAck: false, payload: {} };
	if (gen.expectationDemoted === true) return { enabled: false, needsRiskAck: false, payload: {}, reason: 'The expected result is demoted to unknown — edit or reject instead.' };
	const highRisk = gen.risk?.level === 'High' || gen.risk?.level === 'Destructive' || gen.risk?.requiresApproval === true;
	return {
		enabled: true,
		needsRiskAck: highRisk,
		payload: {},
		reason: highRisk ? 'High/Destructive risk — acknowledge the risk to approve.' : '',
	};
}

/** Build the review POST body from the approve/reject decision + ack state. */
export function reviewPayload(record, decision, riskAcknowledged) {
	const base = { decision, version: record?.generation?.version };
	const action = approveAction(record);
	if (decision === 'approve' && action.needsRiskAck && riskAcknowledged === true) base.riskApproval = true;
	return base;
}

/**
 * Render plan for the "Generate DOM test cases" dialog: category checkboxes
 * (default all on), and the request body builder. Returns null when no
 * categories are selected (the caller shows an honest inline message).
 */
export function generationRequest(runId, selectedCategories) {
	const categories = (selectedCategories ?? []).filter(c => ALL_CATEGORIES.includes(c));
	if (!categories.length) return null;
	return { mode: 'dom', runId, categories };
}

/**
 * Honest summary line for a completed generation request result.
 */
export function generationSummary(result) {
	if (!result) return '';
	const count = result.count ?? result.created?.length ?? 0;
	const bits = [];
	if (result.status === 'failed') bits.push('Generation failed');
	else if (result.status === 'skipped') bits.push('Nothing generated');
	else bits.push(`${count} case${count === 1 ? '' : 's'} created`);
	if (result.path) bits.push(`via ${result.path === 'llm' ? 'model' : 'evidence fallback'}`);
	const dupes = (result.duplicates ?? []).length;
	if (dupes) bits.push(`${dupes} duplicate finding${dupes === 1 ? '' : 's'}`);
	return bits.join(' · ');
}

// ---------------------------------------------------------------------------
// Phase 11 Safari (#23426): staged preview surface (pure logic, no DOM).
// The staged batch comes from GET /api/test-cases/generate/batch/:batchId;
// the view layer renders these shapes.
// ---------------------------------------------------------------------------

/** Human labels for the unified review ladder. */
export const REVIEW_STATUS_LABELS = Object.freeze({
	pending_review: { label: 'Pending review', tone: 'neutral' },
	approved: { label: 'Approved', tone: 'ready' },
	rejected: { label: 'Rejected', tone: 'rejected' },
	needs_modification: { label: 'Needs modification', tone: 'warning' },
	needs_clarification: { label: 'Needs clarification', tone: 'warning' },
	duplicate_detected: { label: 'Duplicate detected', tone: 'warning' },
	saved_to_qase: { label: 'Saved to QASE', tone: 'ready' },
});

export function stagedReviewChip(item) {
	const status = item?.reviewStatus ?? 'pending_review';
	return REVIEW_STATUS_LABELS[status] ?? { label: status, tone: 'neutral' };
}

/** Honest summary line for a staged preview batch. */
export function stagedBatchSummary(batch) {
	if (!batch) return '';
	const counts = batch.counts ?? {};
	const bits = [`${counts.total ?? 0} staged case${(counts.total ?? 0) === 1 ? '' : 's'}`];
	if (counts.approved) bits.push(`${counts.approved} approved`);
	if (counts.rejected) bits.push(`${counts.rejected} rejected`);
	if (counts.duplicates) bits.push(`${counts.duplicates} duplicate${counts.duplicates === 1 ? '' : 's'}`);
	const pending = counts.pending ?? counts.total ?? 0;
	if (pending && !counts.approved && !counts.rejected) bits.push('awaiting review');
	if (batch.saved) bits.push('saved');
	return bits.join(' · ');
}

/** Review payload for one staged item (POST body). */
export function stagedReviewPayload(batchId, index, decision, edits = null) {
	const body = { decision };
	if (edits) body.edits = edits;
	return { batchId, index, body };
}

/** Whether the Save button is meaningful: at least one approved item. */
export function saveBatchAction(batch) {
	if (!batch || batch.saved) return { enabled: false, label: 'Saved', note: '' };
	const approved = batch.counts?.approved ?? 0;
	return {
		enabled: approved > 0,
		label: approved > 0 ? `Save ${approved} approved case${approved === 1 ? '' : 's'}` : 'Save approved cases',
		note: approved > 0 ? '' : 'Approve at least one case to save.',
	};
}

/** Client-side filter for the preview list (category or review status). */
export function filterStagedItems(items, { category = '', status = '' } = {}) {
	return (items ?? []).filter(item => {
		if (category && (item.record?.category ?? '') !== category) return false;
		if (status && item.reviewStatus !== status) return false;
		return true;
	});
}
