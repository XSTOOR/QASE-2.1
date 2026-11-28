/**
 * Dynamic change classification (Phase 8.6).
 *
 * The seven classes every dynamic observation maps to, with severity and
 * priority. Severity is decided by IMPACT on the user (stuck UI, broken
 * navigation, hidden content) — never by mutation counts or durations.
 * Only VERIFIED defect classes produce findings; everything else is an
 * observation.
 */

export const DYNAMIC_CLASSES = Object.freeze({
	EXPECTED_CHANGE: 'Expected Dynamic Change',
	UNEXPECTED_DOM_CHANGE: 'Unexpected DOM Change',
	ANIMATION_DEFECT: 'Animation Defect',
	RENDERING_DEFECT: 'Rendering Defect',
	PERFORMANCE_OBSERVATION: 'Performance Observation',
	INFORMATIONAL: 'Informational',
	INCONCLUSIVE: 'Inconclusive',
});

export const DYNAMIC_CLASS_LIST = Object.freeze(Object.values(DYNAMIC_CLASSES));

export const DYNAMIC_SEVERITY = Object.freeze(['Critical', 'High', 'Medium', 'Low']);

/** severity → QA candidate severity + priority ladders (Phase 7 pattern) */
const SEVERITY_MAP = Object.freeze({ Critical: 'critical', High: 'high', Medium: 'medium', Low: 'low' });
const PRIORITY_MAP = Object.freeze({ Critical: 'urgent', High: 'high', Medium: 'normal', Low: 'low' });

/**
 * Classifies ONE dynamic observation into {class, severity, priority,
 * reason, finding: boolean}.
 *
 * Inputs (all optional, evidence-based — never guessed):
 *   - source: 'mutation' | 'snapshot-diff' | 'animation' | 'rendering' |
 *             'network' | 'spa' | 'component'
 *   - expected: was this change expected by the active test step or by the
 *     noise rules (spinner, carousel, live counter → expected)?
 *   - defectKind: specific detected defect for the defect classes.
 */
export function classifyDynamicObservation({ source, expected = false, defectKind = null, details = {} } = {}) {
	const record = {
		source: source ?? 'mutation',
		dynamicClass: null,
		severity: null,
		priority: null,
		reason: null,
		finding: false,
		details,
	};

	// 1. Rendering / animation / stuck defects are defect classes by kind.
	if (source === 'rendering' && defectKind) {
		record.dynamicClass = DYNAMIC_CLASSES.RENDERING_DEFECT;
		return finalizeDefect(record, defectKind, details);
	}
	if ((source === 'animation' || source === 'network' || source === 'component') && defectKind) {
		// Stuck loading and never-appearing components are functional
		// failures of the dynamic UI — animation-defect class covers
		// stuck/never-started/incomplete animation; component and network
		// defects carry their own kind under the animation umbrella.
		record.dynamicClass = DYNAMIC_CLASSES.ANIMATION_DEFECT;
		return finalizeDefect(record, defectKind, details);
	}
	if (source === 'spa') {
		// Route changes are informational unless flagged broken.
		if (defectKind === 'broken-navigation') {
			record.dynamicClass = DYNAMIC_CLASSES.UNEXPECTED_DOM_CHANGE;
			return finalizeDefect(record, defectKind, { ...details, severityHint: 'High' });
		}
		record.dynamicClass = DYNAMIC_CLASSES.INFORMATIONAL;
		record.reason = details.reason ?? 'SPA navigation signal recorded.';
		return record;
	}

	// 2. DOM changes: expected → Expected Dynamic Change, never a finding.
	if (source === 'mutation' || source === 'snapshot-diff') {
		if (expected) {
			record.dynamicClass = DYNAMIC_CLASSES.EXPECTED_CHANGE;
			record.reason = details.reason ?? 'The change matched an expected dynamic behavior (noise rule or test-step expectation).';
			return record;
		}
		if (details.uncertain) {
			record.dynamicClass = DYNAMIC_CLASSES.INCONCLUSIVE;
			record.reason = details.reason ?? 'The change could not be attributed to an expectation with confidence — recorded, not flagged.';
			return record;
		}
		record.dynamicClass = DYNAMIC_CLASSES.UNEXPECTED_DOM_CHANGE;
		return finalizeDefect(record, defectKind ?? 'unexpected-change', details);
	}

	// 3. Slow-but-working flows are performance observations, not defects.
	if (source === 'network') {
		record.dynamicClass = DYNAMIC_CLASSES.PERFORMANCE_OBSERVATION;
		record.reason = details.reason ?? 'Response/render latency observed without a functional failure.';
		return record;
	}

	record.dynamicClass = DYNAMIC_CLASSES.INFORMATIONAL;
	record.reason = details.reason ?? 'Dynamic observation recorded.';
	return record;
}

const HIGH_IMPACT = new Set([
	'stuck-loading',
	'stuck-no-request',
	'stuck-after-failure',
	'remains-hidden-after-successful-response',
	'remains-disabled-after-response',
	'never-appeared',
	'broken-navigation',
	'unexpected-disappearance',
	'detached-while-observed',
]);
const MEDIUM_IMPACT = new Set([
	'never-closed',
	'content-missing',
	'flicker',
	'layout-shift',
	'wrong-position',
	'partially-transitioned-end-state',
	'element-partially-visible',
	'incomplete-animation-state',
	'unexpected-change',
	'not-interactive',
]);

function finalizeDefect(record, defectKind, details) {
	record.finding = true;
	const hint = details.severityHint;
	let severity;
	if (hint && DYNAMIC_SEVERITY.includes(hint)) severity = hint;
	else if (HIGH_IMPACT.has(defectKind)) severity = 'High';
	else if (MEDIUM_IMPACT.has(defectKind)) severity = 'Medium';
	else severity = 'Low';
	record.severity = severity;
	record.priority = PRIORITY_MAP[severity];
	record.details = { ...record.details, defectKind, ...details };
	record.reason = details.reason ?? `Verified dynamic defect (${defectKind}).`;
	return record;
}

/**
 * Maps a classification record to the QA candidate input shape
 * (server/qa/findings.js). Only classifications with finding: true produce
 * a candidate; everything else returns null.
 */
export function toCandidateInput(classification, { detector = 'dynamic-engine' } = {}) {
	if (!classification?.finding) return null;
	return {
		source: detector,
		detector,
		category: categoryFor(classification),
		severity: SEVERITY_MAP[classification.severity] ?? 'medium',
		confidence: 0.9,
		title: classification.details?.title ?? `${classification.dynamicClass}: ${classification.details?.defectKind ?? 'dynamic defect'}`,
		url: classification.details?.pageUrl ?? '',
		selector: classification.details?.selector ?? null,
		expected: classification.details?.expected ?? 'The dynamic UI behavior expected by the design',
		actual: classification.details?.actual ?? classification.reason,
		evidence: classification.details?.evidence ? JSON.stringify(classification.details.evidence).slice(0, 4000) : undefined,
		artifactId: classification.details?.artifactId,
		data: {
			priority: classification.priority,
			severityLabel: classification.severity,
			dynamicClass: classification.dynamicClass,
			defectKind: classification.details?.defectKind ?? null,
			animationId: classification.details?.animationId ?? null,
			elementFingerprint: classification.details?.elementFingerprint ?? null,
			runId: classification.details?.runId ?? null,
			testStepId: classification.details?.testStepId ?? null,
		},
	};
}

function categoryFor(classification) {
	switch (classification.dynamicClass) {
		case DYNAMIC_CLASSES.RENDERING_DEFECT: return 'layout';
		case DYNAMIC_CLASSES.ANIMATION_DEFECT: return 'animation';
		case DYNAMIC_CLASSES.PERFORMANCE_OBSERVATION: return 'performance';
		case DYNAMIC_CLASSES.UNEXPECTED_DOM_CHANGE: return 'dom';
		default: return 'functional';
	}
}

export { SEVERITY_MAP as DYNAMIC_SEVERITY_MAP, PRIORITY_MAP as DYNAMIC_PRIORITY_MAP };
