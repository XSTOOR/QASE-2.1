/**
 * Phase 12 · Verification checklist + classification reconciliation (#22878).
 *
 * The 6 verification outcomes ALREADY exist in qa/classify.js
 * (verified_defect / potential_defect / environment_issue / expected_behavior /
 * informational / inconclusive). This module turns the user's 10 verification
 * QUESTIONS into an auditable record per finding, then derives:
 *   - the outcome (reusing classifyFinding — never re-implemented),
 *   - whether promotion is allowed (potential/inconclusive NEVER promote
 *     without additional verification evidence),
 *   - the duplicate LABEL (6 classes, see duplicates.js) feeding the review
 *     queue.
 *
 * Nothing here invents facts: every answer records observed evidence or
 * 'unknown'. Answers without support are never 'yes'.
 */
import { classifyFinding } from '../classify.js';
import { classifyDuplicate, RECOMMENDED_ACTION, DUPLICATE_LABELS } from './duplicates.js';

export const VERIFICATION_VERSION = '1.0.0';

export const VERIFICATION_QUESTIONS = Object.freeze([
	{ id: 'Q1', question: 'Is the behavior reproducible (repeated across viewports, runs, or executions)?' },
	{ id: 'Q2', question: 'Is the expected/documented behavior known (spec, approved test case, or stated expectation)?' },
	{ id: 'Q3', question: 'Is there an observed expected-vs-actual gap recorded with concrete values?' },
	{ id: 'Q4', question: 'Is supporting evidence available (screenshot, DOM snapshot, console/network record, artifact)?' },
	{ id: 'Q5', question: 'Is the cause attributable to the application rather than the environment or a third party?' },
	{ id: 'Q6', question: 'Does an existing Bug Tracker record describe the same defect (checked via duplicate detection)?' },
	{ id: 'Q7', question: 'Is the user-facing or business impact observable in evidence?' },
	{ id: 'Q8', question: 'Does the evidence support the proposed severity?' },
	{ id: 'Q9', question: 'Is an expected result available from an APPROVED or appropriately reviewed source (never raw AI-inferred)?' },
	{ id: 'Q10', question: 'Is additional verification required before this can be confirmed as a defect?' },
]);

const ANSWERS = Object.freeze(['yes', 'no', 'unknown']);

/**
 * Answer the 10 questions from OBSERVED evidence only. Rules that keep this
 * honest:
 *   - Q1 reproducible: ≥2 viewports OR ≥2 runs OR explicit verification
 *     probability ≥0.7 — otherwise 'unknown', never a guessed 'yes'.
 *   - Q2: data.expectedBehavior marker (trusted, observed) or an approved
 *     test-case expectation; finding.expected alone does NOT count (it can
 *     be AI-inferred).
 *   - Q9: only review-approved expectations count as 'yes'; AI-inferred
 *     expectations are 'no' (per request §3.I they cannot independently
 *     establish a confirmed defect).
 *   - Every question defaults to 'unknown'.
 */
export function answerVerificationQuestions(finding, context = {}) {
	const answers = {};
	const viewports = Array.isArray(finding?.viewports) ? finding.viewports.length : (finding?.viewports ? 1 : 0);
	const runCount = Number(context.runCount) || 1;
	const probability = Number(finding?.verification?.probability);

	answers.Q1 = (viewports >= 2 || runCount >= 2 || (Number.isFinite(probability) && probability >= 0.7)) ? 'yes' : 'unknown';
	answers.Q2 = hasApprovedExpectation(finding) ? 'yes' : 'unknown';
	answers.Q3 = (nonEmpty(finding?.expected) && nonEmpty(finding?.actual)) ? 'yes' : 'unknown';
	answers.Q4 = evidenceAvailable(finding) ? 'yes' : 'unknown';
	// Q5 mirrors classify.js environmentFailure: the APP's own base URL being
	// unreachable/4xx/5xx is an environment blip. Positive app-side attribution
	// requires observed reachability WITHOUT an environment signal — otherwise
	// the answer stays 'unknown' (never a guessed 'yes').
	answers.Q5 = environmentSignature(finding, context)
		? 'no'
		: (context.targetReachable === true || context.baseHttpStatus === 200 || context.baseHttpStatus === 304)
			? 'yes'
			: 'unknown';
	answers.Q6 = context.existingBugMatch ? 'yes' : (context.bugsChecked ? 'no' : 'unknown');
	answers.Q7 = userImpactObservable(finding) ? 'yes' : 'unknown';
	answers.Q8 = severitySupported(finding) ? 'yes' : 'unknown';
	answers.Q9 = hasApprovedExpectation(finding) ? 'yes' : aiInferredExpectation(finding) ? 'no' : 'unknown';
	// Q10 mirrors the promotion gate: additional verification is required
	// unless the finding is a fully confirmed verified defect (no blockers).
	answers.Q10 = 'unknown'; // resolved below after the gate is computable — placeholder kept honest by verifyFinding
	return answers;
}

function nonEmpty(value) {
	return typeof value === 'string' && value.trim().length > 0;
}

/** Q2/Q9 — approved or reviewed expectations only. */
function hasApprovedExpectation(finding) {
	const expectation = finding?.expectedSource ?? finding?.data?.expectedSource;
	if (expectation === 'approved' || expectation === 'reviewed' || expectation === 'requirement' || expectation === 'specification') return true;
	// reviewed_case detector findings executed an APPROVED case's expectations.
	if (finding?.detector === 'reviewed_case') return true;
	// data.expectedBehavior is the trusted "this is what should happen" marker
	// used by classify.js — treat it as documented behavior, not as an
	// AI-inferred guess.
	if (nonEmpty(finding?.data?.expectedBehavior)) return true;
	return false;
}

function aiInferredExpectation(finding) {
	return finding?.expectedSource === 'ai-inferred' || finding?.data?.expectedSource === 'ai-inferred';
}

function evidenceAvailable(finding) {
	if (finding?.artifactId) return true;
	if (Array.isArray(finding?.evidenceRefs) && finding.evidenceRefs.length >= 2) return true;
	if (nonEmpty(finding?.evidence) && String(finding.evidence).length >= 30) return true;
	if (finding?.element?.fingerprint) return true;
	return false;
}

/** App-side environment-failure detection. This is intentionally a COPY of
 *  classify.js's environmentFailure (not exported there): verification.js
 *  must not fork classification logic, so if that function ever changes,
 *  this copy MUST be updated in lockstep — see the wiring note in
 *  phase12-t2-22878-done.md. Kept verbatim so the Q5 answer always agrees
 *  with the classifyFinding outcome. */
function environmentSignature(finding, context) {
	if (/^(page\.(unreachable|http_error_page)|links\.(unreachable|broken_offsite)|motion\.browser_error|engine\.(unreachable|blocked))/i.test(String(finding?.detector ?? ''))) return true;
	if (context?.targetReachable === false) return true;
	const baseStatus = Number(context?.baseHttpStatus);
	if (Number.isFinite(baseStatus) && baseStatus >= 400) return true;
	if (Number(context?.environmentErrors ?? 0) > 0 && ['network', 'performance', 'console'].includes(String(finding?.category ?? ''))) return true;
	return false;
}

function userImpactObservable(finding) {
	const severity = String(finding?.severity ?? '');
	if (['critical', 'high', 'medium'].includes(severity)) return true; // severity set by detector from observed impact signals
	if (Array.isArray(finding?.viewports) && finding.viewports.length >= 2) return true;
	if (nonEmpty(finding?.data?.userImpact)) return true;
	return false;
}

function severitySupported(finding) {
	const rationale = finding?.classification?.severityRationale;
	if (rationale && typeof rationale === 'object') return Object.values(rationale).some(v => nonEmpty(String(v ?? '')));
	return Array.isArray(finding?.viewports) && finding.viewports.length >= 2;
}

/**
 * Full verification record for a finding: answers + outcome + promotion gate.
 * The OUTCOME reuses classifyFinding (single source of truth for the 6
 * classes). Promotion is allowed only for verified_defect.
 */
export function verifyFinding(finding, context = {}) {
	const answers = answerVerificationQuestions(finding, context);
	const classification = classifyFinding(finding, context);
	const confidenceClass = classification?.confidenceClass ?? 'inconclusive';
	const outcome = OUTCOME_BY_CLASS[confidenceClass] ?? 'inconclusive';

	const blockers = [];
	if (confidenceClass === 'verified_defect') {
		if (answers.Q3 === 'unknown') blockers.push('No recorded expected-vs-actual gap — cannot confirm yet.');
		if (answers.Q4 === 'unknown') blockers.push('No supporting evidence attached — cannot confirm yet.');
	} else {
		// Potential/inconclusive/environment/expected/informational never
		// promote without ADDITIONAL verification (user restriction: never
		// promote potential/inconclusive findings without verification).
		blockers.push(PROMOTION_BLOCKED[confidenceClass] ?? 'Additional verification required before confirming.');
	}
	if (answers.Q9 === 'no') blockers.push('Expected result is AI-inferred and unreviewed — it cannot establish a confirmed defect.');

	const canConfirm = confidenceClass === 'verified_defect' && blockers.length === 0;
	// Q10 is answered by the gate itself — 'no' only when fully confirmed.
	answers.Q10 = canConfirm ? 'no' : 'yes';

	return {
		version: VERIFICATION_VERSION,
		findingId: finding?.id ?? null,
		answers,
		confidenceClass,
		outcome,
		needsAdditionalVerification: !canConfirm,
		blockers,
		canConfirm,
		verifiedAt: Date.now(),
	};
}

const OUTCOME_BY_CLASS = Object.freeze({
	verified_defect: 'Verified Defect',
	potential_defect: 'Potential Defect',
	environment_issue: 'Environment Issue',
	expected_behavior: 'Expected Behavior',
	informational: 'Informational',
	inconclusive: 'Inconclusive',
});

const PROMOTION_BLOCKED = Object.freeze({
	potential_defect: 'Potential defect — additional verification (reproduction or approved expectation) required before confirming.',
	environment_issue: 'Attributed to environment/third party, not the application — not a defect to confirm.',
	expected_behavior: 'Behavior is expected per trusted marker — not a defect.',
	informational: 'Informational only — not a defect.',
	inconclusive: 'Verification is inconclusive — additional verification required.',
});

/**
 * Wrap duplicate detection into the review record: 6-class label + matches
 * with existing references, similarity, matched attributes, differences,
 * recommended action. NEVER deletes/merges/overwrites anything.
 */
export function verificationDuplicateRecord({ finding, matchResult, existingFinding = null, existingBug = null } = {}) {
	const label = classifyDuplicate(matchResult);
	const best = matchResult?.matches?.[0] ?? null;
	const record = {
		label,
		score: best?.matchScore ?? null,
		matchedAttributes: best?.matchedOn ?? [],
		recommendedAction: RECOMMENDED_ACTION[label] ?? 'Keep separate; human review decides.',
	};
	if (existingFinding) {
		record.existingReference = { kind: 'finding', id: existingFinding.id, title: String(existingFinding.title ?? '').slice(0, 160) };
		record.differences = duplicateDifferences(finding, existingFinding);
	}
	if (existingBug) {
		record.existingReference = { kind: 'bug', bugNumber: existingBug.bugNumber ?? existingBug.number ?? null, id: existingBug.id ?? null, title: String(existingBug.title ?? '').slice(0, 160), status: existingBug.status ?? null };
		record.differences = duplicateDifferences(finding, existingBug);
	}
	if (!best) record.reason = 'No stored finding or bug matched.';
	return record;
}

function duplicateDifferences(newFinding, stored) {
	const differences = [];
	const first = (v) => (v == null || v === '' ? null : String(v).slice(0, 120));
	if (first(newFinding?.url) && first(stored?.url) && pathOnly(newFinding.url) !== pathOnly(stored.url)) differences.push(`URL: ${pathOnly(newFinding.url)} vs ${pathOnly(stored.url)}`);
	if (first(newFinding?.selector) && first(stored?.selector) && String(newFinding.selector).toLowerCase() !== String(stored.selector).toLowerCase()) differences.push('Selector differs');
	if (String(newFinding?.category ?? '') !== String(stored?.category ?? '')) differences.push(`Category: ${newFinding?.category ?? 'none'} vs ${stored?.category ?? 'none'}`);
	if (String(newFinding?.severity ?? '') !== String(stored?.severity ?? '')) differences.push(`Severity: ${newFinding?.severity ?? 'none'} vs ${stored?.severity ?? 'none'}`);
	return differences.slice(0, 6);
}

function pathOnly(url) {
	try { return new URL(String(url)).pathname; } catch { return String(url); }
}

export { DUPLICATE_LABELS };
