/**
 * Dynamic change classification (Phase 8.6, extended Phase 09 D).
 *
 * The dynamic-class vocabulary every observation maps to, with severity and
 * priority. Severity is decided by IMPACT on the user (stuck UI, broken
 * navigation, hidden content) — never by mutation counts or durations.
 * Only VERIFIED defect classes produce findings; everything else is an
 * observation.
 *
 * Phase 09 D (#22753): the original 7 classes were extended with 7
 * honesty-specific categories so defect kinds stop being lumped under
 * broad umbrellas. The spec's summary line said "7 → 11 categories" while
 * its own enumeration lists 7 additions (net 14); the implemented
 * vocabulary is the full enumeration. The original 7 values remain
 * unchanged and readable — persisted rows stay valid.
 *
 * New classes:
 *   - Unexpected Element Disappearance: sustained unexpected removal from
 *     visibility (previously lumped into Unexpected DOM Change).
 *   - Animation Timeout: declared animation/transition never started within
 *     the timeout window (previously "incomplete-animation-state" under
 *     Animation Defect).
 *   - UI Stability Timeout: the end state never quieted / never reached.
 *   - Stuck Loading Indicator: busy state with no in-flight request.
 *   - Incomplete Dynamic Content: missing/delayed/partial lazy content.
 *   - Requires Verification: the observation could not be classified as
 *     defect or expected with the available evidence (previously the
 *     implicit "uncertain" Inconclusive path; now a first-class class).
 *   - Unsupported/Not Tested: honest capability gap — the detector did not
 *     run or the capability does not exist in this browser engine.
 *
 * The 8-status finding lifecycle (Detected → Potential Issue → Requires
 * Verification → Verified Defect, plus honest terminal states) is derived
 * per record by findingLifecycle.js and stamped as classification.
 * findingLifecycle (back-compat: absent on old persisted rows).
 */
import { deriveInitialLifecycle, FINDING_LIFECYCLE } from './findingLifecycle.js';

export const DYNAMIC_CLASSES = Object.freeze({
	EXPECTED_CHANGE: 'Expected Dynamic Change',
	UNEXPECTED_DOM_CHANGE: 'Unexpected DOM Change',
	ANIMATION_DEFECT: 'Animation Defect',
	RENDERING_DEFECT: 'Rendering Defect',
	PERFORMANCE_OBSERVATION: 'Performance Observation',
	INFORMATIONAL: 'Informational',
	INCONCLUSIVE: 'Inconclusive',
	// Phase 09 D additions (taxonomy gap-fill).
	UNEXPECTED_DISAPPEARANCE: 'Unexpected Element Disappearance',
	ANIMATION_TIMEOUT: 'Animation Timeout',
	UI_STABILITY_TIMEOUT: 'UI Stability Timeout',
	STUCK_LOADING_INDICATOR: 'Stuck Loading Indicator',
	INCOMPLETE_DYNAMIC_CONTENT: 'Incomplete Dynamic Content',
	REQUIRES_VERIFICATION: 'Requires Verification',
	UNSUPPORTED_NOT_TESTED: 'Unsupported/Not Tested',
});

export const DYNAMIC_CLASS_LIST = Object.freeze(Object.values(DYNAMIC_CLASSES));

export const DYNAMIC_SEVERITY = Object.freeze(['Critical', 'High', 'Medium', 'Low', 'Informational']);

/** severity → QA candidate severity + priority ladders (Phase 7 pattern).
 *  Phase 09 Edge (#24365): Informational severity maps to QA candidate
 *  severity 'info' (never a defect priority — informational observations
 *  are non-blocking by definition). */
const SEVERITY_MAP = Object.freeze({ Critical: 'critical', High: 'high', Medium: 'medium', Low: 'low', Informational: 'info' });
const PRIORITY_MAP = Object.freeze({ Critical: 'urgent', High: 'high', Medium: 'normal', Low: 'low', Informational: 'low' });

/**
 * Classifies ONE dynamic observation into {class, severity, priority,
 * reason, finding, findingLifecycle, unsupported, details}.
 *
 * Inputs (all optional, evidence-based — never guessed):
 *   - source: 'mutation' | 'snapshot-diff' | 'animation' | 'rendering' |
 *             'network' | 'spa' | 'component'
 *   - expected: was this change expected by the active test step or by the
 *     noise rules (spinner, carousel, live counter → expected)?
 *   - defectKind: specific detected defect for the defect classes.
 *   - unsupported (Phase 09 D): the detector could not run in this
 *     browser/capability context — class becomes Unsupported/Not Tested,
 *     never a finding, never a fabricated verdict.
 */
export function classifyDynamicObservation({ source, expected = false, defectKind = null, unsupported = false, details = {} } = {}) {
	const record = {
		source: source ?? 'mutation',
		dynamicClass: null,
		severity: null,
		priority: null,
		reason: null,
		finding: false,
		unsupported: false,
		findingLifecycle: null,
		details,
	};

	// 0. Phase 09 D: honest unsupported / not-tested capability gaps.
	if (unsupported === true) {
		record.dynamicClass = DYNAMIC_CLASSES.UNSUPPORTED_NOT_TESTED;
		record.unsupported = true;
		record.reason = details.reason ?? 'The detector could not run in this browser/capability context — recorded honestly, not tested.';
		record.findingLifecycle = FINDING_LIFECYCLE.UNSUPPORTED;
		return record;
	}

	// 1. Rendering / animation / stuck defects are defect classes by kind.
	if (source === 'rendering' && defectKind) {
		// Phase 09 D: sustained unexpected disappearance carries its own class.
		if (defectKind === 'unexpected-disappearance') {
			record.dynamicClass = DYNAMIC_CLASSES.UNEXPECTED_DISAPPEARANCE;
			return finalizeDefect(record, defectKind, details);
		}
		record.dynamicClass = DYNAMIC_CLASSES.RENDERING_DEFECT;
		return finalizeDefect(record, defectKind, details);
	}
	if ((source === 'animation' || source === 'network' || source === 'component') && defectKind) {
		// #24955: honest non-finding — a transition/animation that RAN and
		// was canceled by the app is a completed animation lifecycle event,
		// not a defect. The deliberate-disappear pattern (opacity fades, then
		// display:none interrupts the last ms) legitimately reports
		// canceled-by-app; flagging it would make the PASSIVE engine find
		// defects on working pages. Actual disappearance defects are found by
		// the render sampler (unexpected-disappearance), not here.
		if (source === 'animation' && (details.animationState === 'canceled-by-app' || defectKind === 'animation-canceled')) {
			record.dynamicClass = DYNAMIC_CLASSES.INFORMATIONAL;
			record.reason = details.reason ?? `Animation ${details.animationId ?? ''} canceled by the application — completed lifecycle, not a defect.`;
			record.findingLifecycle = deriveInitialLifecycle(record);
			return record;
		}
		// #24955: a component verdict of 'skipped' (interactive component
		// never exercised during the passive window — no trigger dispatched)
		// is an honest non-finding observation, never a defect. Without this
		// the skipped status fell through to the Animation Defect branch.
		if (source === 'component' && defectKind === 'skipped') {
			record.dynamicClass = DYNAMIC_CLASSES.INFORMATIONAL;
			record.reason = details.reason ?? 'Component not exercised — verdict unavailable.';
			record.findingLifecycle = deriveInitialLifecycle(record);
			return record;
		}
		// Stuck loading and never-appearing components are functional
		// failures of the dynamic UI. Phase 09 D splits the umbrella:
		//   - stuck-loading family → Stuck Loading Indicator
		//   - never-started animations → Animation Timeout
		//   - lazy-content missing/failed → Incomplete Dynamic Content
		//   - everything else stays under Animation Defect with its kind.
		if (defectKind === 'stuck-loading' || defectKind === 'stuck-no-request' || defectKind === 'stuck-after-failure') {
			record.dynamicClass = DYNAMIC_CLASSES.STUCK_LOADING_INDICATOR;
			return finalizeDefect(record, defectKind, details);
		}
		if (defectKind === 'lazy-content-missing' || defectKind === 'lazy-content-failed') {
			record.dynamicClass = DYNAMIC_CLASSES.INCOMPLETE_DYNAMIC_CONTENT;
			return finalizeDefect(record, defectKind, details);
		}
		if (details.animationState === 'never-started' || defectKind === 'never-started') {
			record.dynamicClass = DYNAMIC_CLASSES.ANIMATION_TIMEOUT;
			return finalizeDefect(record, defectKind, details);
		}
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
		record.findingLifecycle = deriveInitialLifecycle(record);
		return record;
	}

	// 2. DOM changes: expected → Expected Dynamic Change, never a finding.
	if (source === 'mutation' || source === 'snapshot-diff') {
		if (expected) {
			record.dynamicClass = DYNAMIC_CLASSES.EXPECTED_CHANGE;
			record.reason = details.reason ?? 'The change matched an expected dynamic behavior (noise rule or test-step expectation).';
			record.findingLifecycle = deriveInitialLifecycle(record);
			return record;
		}
		if (details.uncertain) {
			// Phase 09 D: the honest uncertain path — could not be attributed to
			// an expectation with confidence. Previously Inconclusive, now
			// first-class Requires Verification (Inconclusive stays valid for
			// legacy compatibility and genuine ambiguity inputs).
			record.dynamicClass = details.requiresVerification === false
				? DYNAMIC_CLASSES.INCONCLUSIVE
				: DYNAMIC_CLASSES.REQUIRES_VERIFICATION;
			record.reason = details.reason ?? 'The change could not be attributed to an expectation with confidence — recorded, not flagged.';
			record.findingLifecycle = FINDING_LIFECYCLE.REQUIRES_VERIFICATION;
			return record;
		}
		record.dynamicClass = DYNAMIC_CLASSES.UNEXPECTED_DOM_CHANGE;
		return finalizeDefect(record, defectKind ?? 'unexpected-change', details);
	}

	// 3. Slow-but-working flows are performance observations, not defects.
	if (source === 'network') {
		record.dynamicClass = DYNAMIC_CLASSES.PERFORMANCE_OBSERVATION;
		record.reason = details.reason ?? 'Response/render latency observed without a functional failure.';
		record.findingLifecycle = deriveInitialLifecycle(record);
		return record;
	}

	record.dynamicClass = DYNAMIC_CLASSES.INFORMATIONAL;
	record.reason = details.reason ?? 'Dynamic observation recorded.';
	record.findingLifecycle = deriveInitialLifecycle(record);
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
	// Phase 09 D: the new lazy-content and stability kinds map to Medium.
	'lazy-content-missing',
	'lazy-content-failed',
	'lazy-content-partial',
	'lazy-content-delayed',
	'ui-stability-timeout',
	'animation-timeout',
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
	record.findingLifecycle = deriveInitialLifecycle(record);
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
		// The dynamic engine stores the stored artifact id under
		// `details.evidenceRef` (see engine.js) — resolve BOTH spellings so a
		// real saved screenshot always reaches the finding. Empty strings
		// resolve to null: a blank ref is absence, not an artifact id
		// (#24914 — no fabricated/unusable ids on findings).
		artifactId: classification.details?.artifactId || classification.details?.evidenceRef || null,
		data: {
			priority: classification.priority,
			severityLabel: classification.severity,
			dynamicClass: classification.dynamicClass,
			defectKind: classification.details?.defectKind ?? null,
			// Phase 09 D: the lifecycle status travels with the candidate.
			findingLifecycle: classification.findingLifecycle ?? null,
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
		case DYNAMIC_CLASSES.ANIMATION_TIMEOUT: return 'animation';
		case DYNAMIC_CLASSES.PERFORMANCE_OBSERVATION: return 'performance';
		case DYNAMIC_CLASSES.UNEXPECTED_DOM_CHANGE: return 'dom';
		case DYNAMIC_CLASSES.UNEXPECTED_DISAPPEARANCE: return 'dom';
		case DYNAMIC_CLASSES.STUCK_LOADING_INDICATOR: return 'functional';
		case DYNAMIC_CLASSES.INCOMPLETE_DYNAMIC_CONTENT: return 'functional';
		case DYNAMIC_CLASSES.UI_STABILITY_TIMEOUT: return 'layout';
		default: return 'functional';
	}
}

export { SEVERITY_MAP as DYNAMIC_SEVERITY_MAP, PRIORITY_MAP as DYNAMIC_PRIORITY_MAP };
