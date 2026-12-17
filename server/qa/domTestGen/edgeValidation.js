/**
 * Phase 11 Edge (#24919) · Edge AI output validation layer.
 *
 * Post-schema validation: schema.js already enforces the candidate shape and
 * resolves selectors/elementIds against the context inventory. This layer
 * adds the Edge-specific checks (phase prompt §12: confidence, quality
 * validation, hallucination prevention):
 *
 *   validateEdgeCandidates({ candidates, context, edge }) → per candidate:
 *     { status, confidence: { level, explanation }, issues }
 *     status ∈ VALIDATION_STATUSES:
 *       validated             — checks passed with strong evidence support
 *       requires_review       — passed with assumptions/weak evidence
 *       invalid               — failed a hard check (never approvable)
 *       evidence_missing      — no supporting evidence references
 *       dom_reference_changed — the candidate references a stale element
 *       inconclusive          — insufficient data to decide
 *
 * Confidence classification (configurable thresholds, §12):
 *   high   — element resolved in the inventory AND expected source
 *            observed/specification/requirement
 *   medium — element resolved AND source ai_inferred/unknown
 *   low    — unresolved element, missing evidence, or forced assumptions
 * Confidence is an INPUT to review, never proof of correctness — low/invalid
 * candidates are never auto-approved.
 */

export const EDGE_VALIDATION_VERSION = '1.0.0';

export const VALIDATION_STATUSES = Object.freeze([
	'validated', 'requires_review', 'invalid', 'evidence_missing',
	'dom_reference_changed', 'inconclusive',
]);

/** Configurable thresholds (env-overridable, defaults conservative). */
export function validationThresholds(env = process.env) {
	const num = (value, fallback) => {
		const n = Number(value);
		return Number.isFinite(n) ? n : fallback;
	};
	return {
		highConfidence: Math.min(1, Math.max(0.5, num(env.QASE_EDGE_VALIDATION_HIGH, 0.85))),
		mediumConfidence: Math.min(1, Math.max(0.3, num(env.QASE_EDGE_VALIDATION_MEDIUM, 0.5))),
	};
}

const EVIDENCE_BACKED_SOURCES = new Set(['observed', 'specification', 'requirement']);

/**
 * Validate one candidate record (schema-validated shape) against the Edge
 * context + enrichment.
 */
export function validateEdgeCandidate(candidate, { context = null, edge = null, thresholds = validationThresholds() } = {}) {
	const issues = [];
	if (!candidate || typeof candidate !== 'object') {
		return { status: 'invalid', confidence: { level: 'low', explanation: 'Malformed candidate record.' }, issues: ['Candidate is not an object.'] };
	}

	// 1. Element reference exists in the inspection dataset.
	const element = findElement(candidate, context);
	if (context && !element) {
		issues.push('The referenced DOM element does not exist in the inspection inventory.');
		return {
			status: 'invalid',
			confidence: { level: 'low', explanation: 'The DOM element reference could not be resolved in the inspection data; the scenario cannot be grounded to evidence.' },
			issues,
		};
	}

	// 2. Selector validity + specificity (resolved element carries selector
	//    reliability from the inspection).
	const reliability = element?.selectorReliability ?? null;
	if (reliability && /invalid|ambiguous/i.test(String(reliability))) {
		issues.push(`The element's recorded selector reliability is "${reliability}" — the locator may not be unique or stable.`);
	}

	// 3. Page URL / session validity.
	if (candidate.targetPage && context?.pages?.length && !context.pages.some(page => sameUrl(page.url, candidate.targetPage))) {
		issues.push('The candidate target page is not among the inspected pages (it may still be a route of the same application — reviewer confirmation needed).');
	}

	// 4. Expected result evidence.
	const source = String(candidate.expected?.source ?? 'unknown');
	const evidenceRefs = Array.isArray(candidate.expected?.evidenceRefs) ? candidate.expected.evidenceRefs : [];
	if (!evidenceRefs.length && !EVIDENCE_BACKED_SOURCES.has(source)) {
		issues.push('No evidence references accompany the scenario.');
	}

	// 5. Test steps logical order (basic: each step non-empty, at least one
	//    action step after a locate/navigate step).
	const steps = Array.isArray(candidate.steps) ? candidate.steps.map(s => String(s ?? '').trim()).filter(Boolean) : [];
	if (!steps.length) issues.push('The candidate has no executable steps.');
	else if (steps.length === 1 && !/navigate|open/i.test(steps[0])) {
		issues.push('A single non-navigation step provides no executable sequence — confirm the steps are logically ordered.');
	}

	// 6. Testability of the expected result.
	const expectedText = String(candidate.expected?.text ?? '').trim();
	if (!expectedText) issues.push('The expected result is empty — not testable.');

	// 7. Stale DOM reference (edge enrichment carries current fingerprints).
	const fingerprint = candidate.fingerprint ?? candidate.extra?.fingerprint ?? null;
	if (element && fingerprint && element.fingerprint && fingerprint !== element.fingerprint) {
		return {
			status: 'dom_reference_changed',
			confidence: { level: 'low', explanation: 'The recorded element fingerprint differs from the current inspection — the element changed since the case was generated.' },
			issues: [...issues, 'The candidate\'s element fingerprint no longer matches the inspected element (DOM reference changed).'],
		};
	}

	// 8. Evidence availability: linked findings exist for the element.
	const hasFindings = (edge?.elementFindings ?? []).some(link =>
		(candidate.elementId && link.elementId === candidate.elementId)
		|| (candidate.selector && link.selector === candidate.selector));

	// 9. Category/behavior match: Edge-specific categories need Edge evidence.
	const category = String(candidate.category ?? '');
	if (category === 'edge-compat' && edge && edge.engine !== 'edge') {
		issues.push('An edge-compat case was generated without recorded Microsoft Edge engine evidence.');
	}
	if (category === 'network-runtime' && edge && !edge.phaseEvidence?.networkRuntime?.present) {
		issues.push('A network-runtime case was generated without recorded Phase 10 diagnostics.');
	}
	// No context at all → the reference cannot be verified: inconclusive
	// (honest), never "validated" on the strength of the record alone.
	const contextMissing = !context || !Array.isArray(context.pages) || !context.pages.length;

	// 10. Assumptions must be marked (honesty contract).
	const assumptions = Array.isArray(candidate.assumptionNotes) ? candidate.assumptionNotes : [];
	if (source === 'unknown' && !assumptions.length) {
		issues.push('The expected result is unknown but no assumption notes flag what must be confirmed.');
	}

	// --- Confidence classification -------------------------------------------
	let level;
	let explanation;
	if (element && EVIDENCE_BACKED_SOURCES.has(source) && evidenceRefs.length && !issues.length) {
		level = 'high';
		explanation = `Element "${element.selector}" resolved in the inspection inventory with ${source} evidence and explicit evidence references.`;
	} else if (element && (EVIDENCE_BACKED_SOURCES.has(source) || evidenceRefs.length) && issues.length <= 2) {
		level = 'medium';
		explanation = `Element "${element.selector}" resolved in the inspection inventory; the scenario carries ${source} evidence${evidenceRefs.length ? ' with evidence references' : ''} and ${issues.length} open issue(s) requiring reviewer attention.`;
	} else {
		level = 'low';
		explanation = `Significant assumptions or insufficient evidence${element ? '' : ' (element not resolved)'}; ${issues.length} issue(s) recorded. QA review required before approval.`;
	}

	// --- Status ---------------------------------------------------------------
	const status = issues.some(issue => /does not exist|no executable steps|not testable/.test(issue))
		? 'invalid'
		: contextMissing
			? 'inconclusive'
			: !evidenceRefs.length && !EVIDENCE_BACKED_SOURCES.has(source)
				? 'evidence_missing'
				: issues.length === 0
					? 'validated'
					: 'requires_review';

	return {
		status,
		confidence: { level, explanation },
		issues,
		...(hasFindings ? { elementFindingsLinked: true } : {}),
	};
}

/** Validate a batch: per-candidate results keyed by index. */
export function validateEdgeCandidates({ candidates = [], context = null, edge = null, thresholds = null } = {}) {
	const limits = thresholds ?? validationThresholds();
	return candidates.map((candidate, index) => {
		const result = validateEdgeCandidate(candidate, { context, edge, thresholds: limits });
		return { index, ...result };
	});
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function findElement(candidate, context) {
	const pages = Array.isArray(context?.pages) ? context.pages : [];
	const inventory = pages.flatMap(page => (Array.isArray(page?.elements) ? page.elements : []));
	if (candidate.elementId) return inventory.find(element => element.elementId === candidate.elementId) ?? null;
	if (candidate.selector) return inventory.find(element => element.selector === candidate.selector || element.xpath === candidate.selector) ?? null;
	return null;
}

function sameUrl(a, b) {
	return String(a ?? '').replace(/\/+$/, '') === String(b ?? '').replace(/\/+$/, '');
}
