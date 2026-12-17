/**
 * Phase 11 (#22675) · Expected-result validation, confidence scoring &
 * risk classification.
 *
 * Three deterministic post-model scorers, all TRANSPARENT (rationale given,
 * no fabricated numbers — every score term is derived from recorded evidence):
 *
 *   1. validateExpectedResult — the 5-class provenance check:
 *      requirement / specification / observed / ai_inferred / unknown.
 *      Uncertain classes (ai_inferred, unknown) must carry Needs Review /
 *      Not Verified semantics; requirement/specification claims must cite
 *      evidence refs, otherwise they are DEMOTED honestly to the class the
 *      evidence actually supports.
 *
 *   2. scoreConfidence — High / Medium / Low / Insufficient Evidence with
 *      rationale: DOM evidence quality (selector reliability, context
 *      resolution tier), expectation-source weighting, duplicate penalty,
 *      completeness (preconditions/steps/testData), input-constraint
 *      availability for boundary scenarios, model self-rating as a weak
 *      signal only. Low / Insufficient force reviewStatus 'Pending Review'.
 *
 *   3. classifyRisk — Low / Medium / High / Destructive / Manual Review from
 *      action semantics (house DESTRUCTIVE regex), operation type
 *      (payment/publish/delete/irreversible), and data exposure. Every
 *      non-Low case requires explicit human approval before execution
 *      (#22676 gates resolveForRun on it).
 */
import { EXPECTATION_SOURCES } from './schema.js';

export const EXPECTED_RESULT_VERSION = '1.0.0';

export const REVIEW_REQUIRED_SOURCES = new Set(['ai_inferred', 'unknown']);

export const CONFIDENCE_CLASSES = Object.freeze(['High', 'Medium', 'Low', 'Insufficient Evidence']);

export const RISK_LEVELS = Object.freeze(['Low', 'Medium', 'High', 'Destructive', 'Manual Review']);

// ---------------------------------------------------------------------------
// 1 · Expected-result validation (5-class provenance)
// ---------------------------------------------------------------------------

/**
 * Validate the expected result of one candidate record.
 * @returns {ok, source (effective class), sourceClaimed, demoted (bool),
 *   reasons: [string], reviewRequired (bool), evidenceRefs: [string]}
 */
export function validateExpectedResult(record, { specifications = [] } = {}) {
	const claimed = record?.expected?.source;
	const text = String(record?.expected?.text ?? '');
	const evidenceRefs = Array.isArray(record?.expected?.evidenceRefs) ? record.expected.evidenceRefs.filter(Boolean) : [];
	const reasons = [];

	if (!EXPECTATION_SOURCES.includes(claimed)) {
		return {
			ok: false,
			source: 'unknown',
			sourceClaimed: claimed,
			demoted: true,
			reasons: [`Expected-result source "${String(claimed)}" is not one of the 5 approved classes; treated as unknown.`],
			reviewRequired: true,
			evidenceRefs,
		};
	}

	// requirement / specification claims must be backed by a cited
	// specification or requirement reference — otherwise demote to unknown.
	// The citation check is REAL: at least one supplied specification must
	// actually match the cited reference or the record title/expected text.
	if (claimed === 'requirement' || claimed === 'specification') {
		const cited = evidenceRefs.some(ref => specifications.some(spec => specMatchesReference(spec, ref)))
			|| specifications.some(spec => specMatchesRecord(spec, record));
		if (!cited) {
			return {
				ok: true,
				source: 'unknown',
				sourceClaimed: claimed,
				demoted: true,
				reasons: [
					`Claimed "${claimed}" but no supplied specification matches the cited references (${evidenceRefs.join(', ') || 'none cited'}); demoted to unknown (the assertion is unverified).`,
				],
				reviewRequired: true,
				evidenceRefs,
			};
		}
	}

	// observed claims must cite evidence refs (inspection ids, artifacts).
	if (claimed === 'observed' && !evidenceRefs.length) {
		return {
			ok: true,
			source: 'ai_inferred',
			sourceClaimed: claimed,
			demoted: true,
			reasons: ['Claimed "observed" but cited no evidence refs; demoted to ai_inferred (suggested, not verified).'],
			reviewRequired: true,
			evidenceRefs,
		};
	}

	// The text must exist and be an assertion about observable behavior.
	if (!text.trim()) {
		return {
			ok: false,
			source: 'unknown',
			sourceClaimed: claimed,
			demoted: false,
			reasons: ['Expected-result text is empty — there is nothing to verify.'],
			reviewRequired: true,
			evidenceRefs,
		};
	}

	const reviewRequired = REVIEW_REQUIRED_SOURCES.has(claimed);
	if (reviewRequired) {
		reasons.push(claimed === 'unknown'
			? 'Expected result is class "unknown": the behavior is not evidenced; the case stays Needs Review / Not Verified until a reviewer records what actually happens.'
			: 'Expected result is class "ai_inferred": the assertion is a suggestion, not an observation; a reviewer must confirm it.');
	} else {
		reasons.push(`Expected result is class "${claimed}": backed by cited evidence (${evidenceRefs.length} ref(s)).`);
	}

	return { ok: true, source: claimed, sourceClaimed: claimed, demoted: false, reasons, reviewRequired, evidenceRefs };
}

/**
 * Suggested review status from the expected-result class alone.
 * Uncertain classes are Needs Review / Not Verified by definition.
 */
export function reviewStatusForSource(source) {
	return REVIEW_REQUIRED_SOURCES.has(source) ? 'Pending Review' : 'Pending Review';
}

/** Does a supplied specification entry reference the cited id? */
function specMatchesReference(spec, ref) {
	const needle = String(ref ?? '').trim().toLowerCase();
	if (!needle) return false;
	const haystacks = [
		typeof spec === 'string' ? spec : null,
		spec?.id, spec?.caseNumber, spec?.requirementId, spec?.title, spec?.text,
	].map(v => String(v ?? '').trim().toLowerCase());
	return haystacks.some(hay => hay && (hay === needle || hay.includes(needle) || needle.includes(hay)));
}

/** Does a supplied specification entry match the record's title/expected text? */
function specMatchesRecord(spec, record) {
	const title = String(record?.title ?? '').trim().toLowerCase();
	const expected = String(record?.expected?.text ?? '').trim().toLowerCase();
	const haystacks = [
		typeof spec === 'string' ? spec : null,
		spec?.title, spec?.text,
	].map(v => String(v ?? '').trim().toLowerCase());
	return haystacks.some(hay => hay && ((title && (hay === title || hay.includes(title) || title.includes(hay)))
		|| (expected && (hay === expected || hay.includes(expected) || expected.includes(hay)))));
}

// ---------------------------------------------------------------------------
// 2 · Confidence scoring (transparent, evidence-derived)
// ---------------------------------------------------------------------------

const SOURCE_WEIGHTS = { requirement: 1, specification: 0.9, observed: 0.8, ai_inferred: 0.45, unknown: 0.2 };

/**
 * Score one validated record. Every term is inspectable via the rationale.
 * @param {object} record validated record (schema.js output shape)
 * @param {object} options {duplicate: {kind, similarity}|null,
 *   resolution: {tier: 'exact'|'id'|'extension'|'none'}|null,
 *   context: generation context (for constraint availability)}
 * @returns {score 0..1, class, rationale: [string]}
 */
export function scoreConfidence(record, { duplicate = null, resolution = null, context = null } = {}) {
	const reasons = [];
	let score = 0;
	let weight = 0;

	// Expectation source (weight 0.30) — the honesty anchor.
	const source = record?.expected?.source ?? 'unknown';
	const sourceWeight = SOURCE_WEIGHTS[source] ?? 0.2;
	score += 0.30 * sourceWeight;
	weight += 0.30;
	reasons.push(`Expectation source "${source}" (weight ${sourceWeight.toFixed(2)} of 0.30).`);

	// DOM evidence quality (weight 0.25) — selector resolution + reliability.
	const reliability = String(record?.contextResolved?.selectorReliability ?? record?.selectorReliability ?? '').toLowerCase();
	const reliabilityScore = reliability.startsWith('valid') ? 1 : reliability.startsWith('partial') ? 0.5 : reliability ? 0.25 : 0.25;
	const tier = resolution?.tier ?? record?.contextResolved?.tier ?? (record?.elementId ? 'id' : 'none');
	const tierScore = tier === 'exact' || tier === 'id' ? 1 : tier === 'extension' ? 0.5 : 0.25;
	score += 0.25 * reliabilityScore * tierScore;
	weight += 0.25;
	reasons.push(`Selector resolution tier "${tier}" (${tierScore}) × reliability "${reliability || 'unrecorded'}" (${reliabilityScore}).`);

	// Completeness (weight 0.20) — steps, preconditions, test data.
	const steps = Array.isArray(record?.steps) ? record.steps.length : 0;
	const preconditions = Array.isArray(record?.preconditions) ? record.preconditions.length : 0;
	const hasTestData = record?.testData !== null && record?.testData !== undefined && String(record.testData).length > 0;
	const completeness = Math.min(1, (steps >= 3 ? 0.4 : steps / 7.5) + (preconditions >= 1 ? 0.3 : 0) + (hasTestData ? 0.3 : 0));
	score += 0.20 * completeness;
	weight += 0.20;
	reasons.push(`Completeness: ${steps} step(s), ${preconditions} precondition(s), test data ${hasTestData ? 'present' : 'absent'} (${completeness.toFixed(2)} of 1).`);

	// Boundary scenarios need evidenced constraints (weight 0.15 when
	// category is boundary/dynamic-dom, folded into the base otherwise).
	const category = String(record?.category ?? '');
	let constraintScore = null;
	if (category === 'boundary' || category === 'form-validation') {
		const constraints = findConstraints(record, context);
		constraintScore = constraints ? 1 : 0;
		score += 0.15 * constraintScore;
		weight += 0.15;
		reasons.push(constraints
			? `Boundary/form category with evidenced input constraints (maxlength/min/max/pattern/required) on the target element (+0.15).`
			: 'Boundary/form category WITHOUT evidenced constraints on the target element — the expectation cannot be evidence-backed (0 of 0.15).');
	}

	// Model self-rating (weight 0.10) — weak signal, capped.
	const selfRating = Number(record?.confidenceInputs?.modelSelfRating);
	if (Number.isFinite(selfRating) && selfRating >= 0 && selfRating <= 1) {
		score += 0.10 * selfRating;
		weight += 0.10;
		reasons.push(`Model self-rating ${selfRating.toFixed(2)} (weak signal, 0.10 weight).`);
	} else {
		score += 0.10 * 0.5;
		weight += 0.10;
		reasons.push('Model self-rating absent; neutral 0.5 assumed (0.10 weight).');
	}

	// Duplicate penalty — subtracts, never adds.
	if (duplicate && duplicate.kind !== 'Unique') {
		const penalties = { 'Exact Duplicate': 0.6, 'Likely Duplicate': 0.35, 'Requires Review': 0.2, 'Related Scenario': 0.1 };
		const penalty = penalties[duplicate.kind] ?? 0.1;
		score = Math.max(0, score - penalty);
		reasons.push(`Duplicate classification "${duplicate.kind}" subtracts ${penalty}.`);
	}

	// Normalize to 0..1 against the weight actually accumulated.
	const normalized = weight > 0 ? Math.min(1, Math.max(0, score / weight)) : 0;

	const cls = confidenceClass(normalized, source);
	if (cls === 'Insufficient Evidence') {
		reasons.push('Composite score below the low threshold with an uncertain expectation source: there is insufficient evidence to trust this case without human review.');
	}

	return { score: Math.round(normalized * 100) / 100, class: cls, rationale: reasons };
}

function confidenceClass(normalized, source) {
	if (normalized < 0.30 || source === 'unknown' && normalized < 0.45) return 'Insufficient Evidence';
	if (normalized < 0.50) return 'Low';
	if (normalized < 0.75) return 'Medium';
	return 'High';
}

function findConstraints(record, context) {
	if (!context || !Array.isArray(context.pages)) return null;
	for (const page of context.pages) {
		for (const element of page.elements ?? []) {
			if (element.selector === record.selector || element.elementId === record.elementId) {
				if (element.inputConstraints && Object.keys(element.inputConstraints).length) return element.inputConstraints;
			}
		}
	}
	return null;
}

/**
 * Enforced review contract: a record is review-gated when its confidence
 * class is Low / Insufficient Evidence, OR its (validated) expectation
 * source is uncertain. This is the contract #22676 persists — it MUST be
 * applied after validateExpectedResult so demotions are not bypassed.
 */
export function forcesReview(confidenceResult, validationResult = null) {
	const cls = confidenceResult?.class;
	if (cls === 'Low' || cls === 'Insufficient Evidence') return true;
	const source = validationResult?.source ?? null;
	if (source !== null && REVIEW_REQUIRED_SOURCES.has(source)) return true;
	return false;
}

// ---------------------------------------------------------------------------
// 3 · Risk classification (execution gating)
// ---------------------------------------------------------------------------

const DESTRUCTIVE_TEXT = /\b(delete|remove|destroy|erase|log ?out|sign ?out|unsubscribe|deactivate|cancel (?:my )?(?:subscription|account|order)|pay|payment|purchase|buy|checkout|place order|confirm|submit|send|transfer|book now|reset)\b/i;
const IRREVERSIBLE_TEXT = /\b(irreversible|permanent|cannot be undone|non-?recoverable)\b/i;
const PUBLISH_TEXT = /\b(publish|deploy|go live|release to production|broadcast)\b/i;
const AUTH_TEXT = /\b(passwords?|credentials?|secrets?|tokens?|api ?keys?|sessions?)\b/i;

/**
 * Classify execution risk for one record.
 * Non-Low always requires explicit approval before execution (#22676 gate).
 * @returns {level, reasons: [string], requiresApproval: bool}
 */
export function classifyRisk(record) {
	const material = [
		record?.title,
		record?.testData,
		...(Array.isArray(record?.steps) ? record.steps : []),
		typeof record?.expected === 'string' ? record.expected : record?.expected?.text,
	].map(v => String(v ?? '')).join(' \n ');
	const reasons = [];

	if (IRREVERSIBLE_TEXT.test(material)) {
		reasons.push('Steps/expected text describe an irreversible or permanent operation.');
		return { level: 'Destructive', reasons, requiresApproval: true };
	}
	if (/\b(delete|remove|destroy|erase)\b/i.test(material)) {
		reasons.push('The scenario performs a delete-class operation (delete/remove/destroy/erase).');
		return { level: 'High', reasons, requiresApproval: true };
	}
	if (/\b(pay|payment|purchase|buy|checkout|place order|transfer)\b/i.test(material)) {
		reasons.push('The scenario performs a payment-class operation.');
		return { level: 'High', reasons, requiresApproval: true };
	}
	if (PUBLISH_TEXT.test(material)) {
		reasons.push('The scenario publishes or releases content externally.');
		return { level: 'High', reasons, requiresApproval: true };
	}
	if (DESTRUCTIVE_TEXT.test(material)) {
		reasons.push('The scenario includes a state-changing operation on the destructive-action list (submit/confirm/send/reset/logout/...).');
		return { level: 'Medium', reasons, requiresApproval: true };
	}
	if (AUTH_TEXT.test(material)) {
		reasons.push('The scenario involves authentication material (passwords, tokens, credentials) — execute with synthetic data only.');
		return { level: 'Medium', reasons, requiresApproval: true };
	}
	if (record?.riskHint && ['high', 'destructive', 'review'].includes(record.riskHint)) {
		reasons.push(`Generator flagged riskHint "${record.riskHint}" from the DOM evidence (control naming).`);
		const level = record.riskHint === 'destructive' ? 'Destructive' : record.riskHint === 'high' ? 'High' : 'Manual Review';
		return { level, reasons, requiresApproval: true };
	}
	reasons.push('No destructive, payment, publishing, or irreversible semantics detected in the scenario text.');
	return { level: 'Low', reasons, requiresApproval: false };
}

/**
 * Gate used by #22676: can this record execute without explicit approval?
 * MUST be called with the VALIDATED record (after validateExpectedResult
 * applied any demotion) and the confidence result — the gate reads the
 * validated source, not the raw claim, so demotions cannot be bypassed.
 */
export function executionAllowed(record, { validationResult = null, confidenceResult = null } = {}) {
	const risk = classifyRisk(record);
	if (risk.level !== 'Low') return false;
	const source = validationResult?.source ?? record?.expected?.source;
	if (REVIEW_REQUIRED_SOURCES.has(source)) return false;
	if (confidenceResult && (confidenceResult.class === 'Low' || confidenceResult.class === 'Insufficient Evidence')) return false;
	return true;
}
