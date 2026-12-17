/**
 * Phase 12 · Root cause assessment records (#22879).
 *
 * The existing pipeline already produces root-cause HINTS:
 *   - qa/correlation.js · correlate() → finding.correlation.rootCause
 *     {type, confidence, hint, evidenceRefIds} when ≥2 distinct signal
 *     types corroborate a finding (hint always labeled "not verified").
 *   - qa/classify.js · environmentFailure distinction.
 *
 * This module turns those hints into a structured, auditable ROOT CAUSE
 * ASSESSMENT record with the four classes the request defines:
 *     Confirmed / Probable / Possible / Unknown
 * plus alternative explanations and correlation confidence — computed ONLY
 * from observed evidence. Rules that keep it honest:
 *
 *   - 'Confirmed' requires TECHNICAL evidence the correlation itself
 *     observed (a failure signal of a type that directly explains the
 *     symptom, ≥2 distinct corroborating types). AI-generated root cause
 *     input NEVER produces 'Confirmed' (max 'Probable').
 *   - 'Unknown' when there are no corroborating signals at all.
 *   - Alternative explanations are listed from the evidence (never
 *     invented), each labeled with what would distinguish it.
 *   - The record is advisory: it feeds bug descriptions and review; it
 *     never auto-classifies, never mutates the finding.
 */
import { redactText } from '../redact.js';

export const ROOT_CAUSE_VERSION = '1.0.0';

export const ROOT_CAUSE_CLASSES = Object.freeze(['confirmed', 'probable', 'possible', 'unknown']);

/** How strongly each signal type supports each candidate cause. */
const CAUSE_SIGNAL_SUPPORT = Object.freeze({
	api_failure: ['network', 'dom_snapshot'],
	js_exception: ['page_error', 'interaction', 'dom_snapshot', 'console'],
	dom_change_failure: ['network', 'interaction'],
	interaction_dead: ['interaction', 'console', 'page_error'],
	mixed: [],
});

const CAUSE_DESCRIPTIONS = Object.freeze({
	api_failure: 'An API/network failure best explains the symptom (failed or errored responses coinciding with the affected DOM state).',
	js_exception: 'A JavaScript exception best explains the symptom (page errors coinciding with the affected interaction or DOM state).',
	dom_change_failure: 'A DOM change driven by a failed request best explains the symptom (the request failed and the expected DOM update never happened).',
	interaction_dead: 'A dead interaction handler best explains the symptom (the interaction produced no effect, with or without console noise).',
	mixed: 'Multiple contributing signal types; no single cause is dominant.',
});

const MAX_ALTERNATIVES = 4;
const MAX_EXPLANATION_LENGTH = 400;

/**
 * Build the root cause assessment from a finding's correlation record
 * (from qa/correlation.js) and its evidence. Pure — no I/O.
 *
 * Options:
 *   - aiHint {text, source}: AI-assisted analysis input. Treated as a HINT
 *     only: it can raise 'possible' to 'probable' but NEVER to 'confirmed',
 *     and it is always labeled with its origin.
 */
export function assessRootCause({ finding, correlation = null, aiHint = null } = {}) {
	const rootCauseHint = correlation?.rootCause ?? finding?.correlation?.rootCause ?? null;
	const signalTypes = distinctSignalTypes(correlation ?? finding?.correlation);
	const evidenceRefCount = Array.isArray(correlation?.evidenceRefs)
		? correlation.evidenceRefs.length
		: (Array.isArray(finding?.evidenceRefs) ? finding.evidenceRefs.length : 0);

	if (!rootCauseHint && signalTypes.size === 0) {
		// No corroborating signals at all — Unknown with the honest reason.
		return unknownAssessment(finding, aiHint, 'No corroborating runtime, console, network, or DOM signals were correlated with this finding.');
	}

	const type = String(rootCauseHint?.type ?? 'mixed');
	const baseConfidence = Number(rootCauseHint?.confidence);
	const supporting = (CAUSE_SIGNAL_SUPPORT[type] ?? []).filter(t => signalTypes.has(t));
	const distinctSupporting = new Set(supporting).size;
	// A correlation.hint produced by qa/correlation.js guarantees ≥2 distinct
	// types consistent with its type; a mismatched/caller-built hint (the
	// wiring must always pass real correlate() output) means the claimed type
	// is NOT supported by the observed signals — treat as non-explaining.
	const hintExplains = distinctSupporting >= 1 || (supporting.length === 0 && signalTypes.size === 0);

	let rootCauseClass;
	let rationale;
	if (!hintExplains) {
		// Signals exist but none directly explains the claimed cause.
		rootCauseClass = 'unknown';
		rationale = `Correlation exists but the observed signal types (${[...signalTypes].join(', ')}) do not directly support the claimed cause '${type}'.`;
	} else if (distinctSupporting >= 2) {
		rootCauseClass = 'confirmed';
		rationale = `Correlation observed ${signalTypes.size} distinct signal type(s) (${[...signalTypes].join(', ')}) of which ${distinctSupporting} directly support '${type}': the failure mode itself is evidenced, not just the symptom.`;
	} else if (distinctSupporting === 1 && evidenceRefCount >= 2) {
		rootCauseClass = 'probable';
		rationale = `Correlation observed a directly supporting signal type ('${supporting[0]}') plus corroborating evidence (${evidenceRefCount} evidence refs); a single directly-explaining signal cannot alone confirm the cause.`;
	} else {
		rootCauseClass = 'possible';
		rationale = `Weak support: ${distinctSupporting === 1 ? `one supporting signal type ('${supporting[0]}')` : `${evidenceRefCount} evidence ref(s)`} without a second distinct type to corroborate the cause.`;
	}

	// AI hint: may lift possible → probable ONLY when at least one signal
	// type directly supports the cause (aiLiftable). A refs-only 'possible'
	// (no explaining signal type) stays 'possible' — AI input cannot
	// substitute for technical evidence. NEVER confirmed.
	const aiLiftable = rootCauseClass === 'possible' && distinctSupporting >= 1;
	let aiAssisted = null;
	if (aiHint?.text) {
		const effect = aiLiftable
			? 'raised possible → probable (AI hint, not evidence)'
			: rootCauseClass === 'unknown'
				? 'no class change — no technical evidence to support any AI hint'
				: rootCauseClass === 'possible'
					? 'no class change (refs-only support: AI hint cannot substitute for a directly-explaining signal type)'
					: 'no class change (AI hint only supports, never confirms)';
		aiAssisted = {
			source: String(aiHint.source ?? 'ai-analysis').slice(0, 64),
			text: redactText(String(aiHint.text), MAX_EXPLANATION_LENGTH),
			effect,
		};
		if (aiLiftable) {
			rootCauseClass = 'probable';
			rationale += ' An AI analysis hint is consistent with this cause; the hint supports but does not confirm (AI input never reaches confirmed).';
		}
	}

	return {
		version: ROOT_CAUSE_VERSION,
		findingId: finding?.id ?? null,
		rootCauseClass,
		type,
		description: CAUSE_DESCRIPTIONS[type] ?? CAUSE_DESCRIPTIONS.mixed,
		correlationConfidence: Number.isFinite(baseConfidence) ? Math.min(0.9, Math.max(0, baseConfidence)) : null,
		rationale: redactText(rationale, 900),
		signalTypes: [...signalTypes].slice(0, 8),
		evidenceRefIds: (rootCauseHint?.evidenceRefIds ?? []).slice(0, 20),
		alternativeExplanations: alternativeExplanations(type, signalTypes),
		aiAssisted,
		assessedAt: Date.now(),
	};
}

function unknownAssessment(finding, aiHint, reason) {
	return {
		version: ROOT_CAUSE_VERSION,
		findingId: finding?.id ?? null,
		rootCauseClass: 'unknown',
		type: null,
		description: 'The cause could not be assessed from the available evidence.',
		correlationConfidence: null,
		rationale: redactText(reason, 900),
		signalTypes: [],
		evidenceRefIds: [],
		alternativeExplanations: noCorrelationAlternatives(),
		aiAssisted: aiHint?.text ? {
			source: String(aiHint.source ?? 'ai-analysis').slice(0, 64),
			text: redactText(String(aiHint.text), MAX_EXPLANATION_LENGTH),
			effect: 'no class change — no technical evidence to support any AI hint',
		} : null,
		assessedAt: Date.now(),
	};
}

/**
 * Alternative explanations from the OBSERVED signal mix — each with the
 * observation that would distinguish it. Never invented: only signal types
 * actually present are considered.
 */
function alternativeExplanations(primaryType, signalTypes) {
	const alternatives = [];
	const has = t => signalTypes.has(t);
	const push = (type, distinguishing) => {
		if (alternatives.length >= MAX_ALTERNATIVES) return;
		alternatives.push({
			type,
			description: CAUSE_DESCRIPTIONS[type],
			distinguishingObservation: distinguishing,
		});
	};

	if (primaryType !== 'api_failure' && has('network')) {
		push('api_failure', 'A failed or 5xx/4xx response for the affected action in the network log would confirm an API-side cause.');
	}
	if (primaryType !== 'js_exception' && (has('page_error') || has('console'))) {
		push('js_exception', 'A stack trace in the console/page-error evidence matching the affected handler would confirm a JS exception cause.');
	}
	if (primaryType !== 'dom_change_failure' && (has('dom_snapshot') && has('network'))) {
		push('dom_change_failure', 'A DOM snapshot diff showing the expected update never applied, together with the failed request, would confirm a DOM-change cause.');
	}
	if (primaryType !== 'environment_issue' && has('network')) {
		alternatives.push({
			type: 'environment_issue',
			description: 'An environment or third-party failure (unreachable host, DNS, certificate, third-party API) rather than an application defect.',
			distinguishingObservation: 'The same request succeeding from another network/host, or the target being unreachable for all requests, would indicate environment rather than application.',
		});
	}
	return alternatives.slice(0, MAX_ALTERNATIVES);
}

function noCorrelationAlternatives() {
	return [{
		type: 'environment_issue',
		description: 'An environment or third-party failure rather than an application defect.',
		distinguishingObservation: 'No signals were correlated at all, so any cause — including environment — remains unassessed.',
	}];
}

function distinctSignalTypes(correlation) {
	const types = new Set();
	if (Array.isArray(correlation?.evidenceRefs)) {
		for (const ref of correlation.evidenceRefs) {
			if (ref?.type) types.add(String(ref.type));
		}
	}
	return types;
}

/** Human label for reports: title-case the class. */
export function rootCauseLabel(rootCauseClass) {
	const labels = { confirmed: 'Confirmed', probable: 'Probable', possible: 'Possible', unknown: 'Unknown' };
	return labels[String(rootCauseClass)] ?? 'Unknown';
}
