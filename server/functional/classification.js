/**
 * Finding classification (Phase 7.3).
 *
 * Verified Functional Defect / Potential Functional Defect / Environment
 * Issue / Expected Behavior / Informational / Inconclusive. Only VERIFIED
 * defects become findings — everything else stays an observation. Severity
 * is assigned by workflow impact, never by element tag or message presence.
 */
import { FINDING_CLASS, SEVERITY } from './status.js';

const IMPACT_RULES = [
	{ severity: 'Critical', when: step => step.observation?.channels?.navigation?.to === null && step.expected?.kind === 'navigation' },
	{ severity: 'Critical', when: step => /sign ?in|login|auth|checkout|payment|submit/i.test(String(step.pageUrl ?? '')) && step.status === 'failed' },
	{ severity: 'High', when: step => step.status === 'failed' && ['click', 'form-submit', 'click-submit'].includes(step.interactionType) },
	{ severity: 'High', when: step => step.expected?.kind === 'navigation' && step.status === 'failed' },
	{ severity: 'Medium', when: step => step.status === 'failed' && ['type', 'type-invalid', 'select', 'check-uncheck', 'radio-group', 'validation'].includes(step.interactionType) },
	{ severity: 'Medium', when: step => step.status === 'failed' && ['focus', 'hover', 'open-close', 'content-switch'].includes(step.interactionType) },
];

/**
 * classifyStep(step, { environmentErrors }) → { class, severity, reason }.
 * Environment errors (network failures, disconnects) classify as
 * Environment Issue — never a functional defect.
 */
export function classifyStep(step, { environmentErrors = [] } = {}) {
	if (environmentErrors.some(error => step.errorDetails?.includes?.(error) || error.includes?.(String(step.errorDetails ?? '')))) {
		return { class: FINDING_CLASS.ENVIRONMENT_ISSUE, severity: null, reason: 'A recorded environment error (network/disconnect) explains this result.' };
	}
	if (step.status === 'failed' && step.observation?.dispatched) {
		return { class: FINDING_CLASS.VERIFIED_DEFECT, severity: severityFor(step), reason: 'The interaction dispatched and the expected observable behavior did not occur.' };
	}
	if (step.status === 'failed' && !step.observation?.dispatched) {
		return { class: FINDING_CLASS.POTENTIAL_DEFECT, severity: severityFor(step), reason: 'Expected behavior did not occur, but the dispatch itself failed — needs triage to separate defect from environment.' };
	}
	if (step.status === 'inconclusive') {
		return { class: FINDING_CLASS.INCONCLUSIVE, severity: null, reason: 'No expectation existed or the oracle could not observe the outcome.' };
	}
	if (step.status === 'blocked') {
		return { class: FINDING_CLASS.INFORMATIONAL, severity: null, reason: `Blocked: ${String(step.errorDetails ?? '').slice(0, 120)}` };
	}
	if (step.status === 'skipped') {
		return { class: FINDING_CLASS.INFORMATIONAL, severity: null, reason: 'Skipped with reason; never counted as passed.' };
	}
	if (step.status === 'passed') {
		return { class: FINDING_CLASS.EXPECTED_BEHAVIOR, severity: null, reason: 'Expected behavior verified through an oracle channel.' };
	}
	return { class: FINDING_CLASS.INCONCLUSIVE, severity: null, reason: 'Unknown step status.' };
}

function severityFor(step) {
	for (const rule of IMPACT_RULES) {
		try { if (rule.when(step)) return rule.severity; } catch { /* rule mismatch is not a crash */ }
	}
	return 'Low';
}

export function severityRank(severity) {
	const index = SEVERITY.indexOf(severity);
	return index === -1 ? SEVERITY.length : index;
}
