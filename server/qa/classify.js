/**
 * Phase 11 B (#21821): deterministic confidence classification and severity
 * rationale for promoted findings.
 *
 * Six classes, decided ONLY from evidence the run actually recorded:
 *   verified_defect      — strong verification + no environment failure
 *   potential_defect     — weaker verification / no verification available
 *   environment_issue    — the failure tracks an environment blip (target
 *                          unreachable, base URL 4xx/5xx, browser error), not
 *                          an app defect
 *   expected_behavior    — the detector explicitly marks the observed
 *                          behavior as expected/intentional
 *   informational        — best-practice / info severity observations
 *   inconclusive         — verification in the uncertain band and no
 *                          corroborating evidence
 *
 * Classification NEVER overrides triage promotion: a dismissed candidate stays
 * dismissed; this only labels what was published. All output fields are
 * additive — a finding classified here keeps its exact prior shape.
 */
import { SEVERITIES } from './findings.js';

export const CONFIDENCE_CLASSES = Object.freeze(['verified_defect', 'potential_defect', 'environment_issue', 'expected_behavior', 'informational', 'inconclusive']);

/** Markers detectors use for behavior that is intentional, not a defect. */
const EXPECTED_MARKERS = /\b(expected|intentional|by design|best practice|recommended|advisory)\b/i;

/** Detector categories whose observations are informational by nature. */
const INFORMATIONAL_CATEGORIES = new Set(['seo', 'content', 'pwa', 'i18n']);

/** Detectors whose failures usually indicate a broken environment, not a broken app. */
const ENVIRONMENT_DETECTORS = /^(page\.(unreachable|http_error_page)|links\.(unreachable|broken_offsite)|motion\.browser_error|engine\.(unreachable|blocked))/i;

const clip = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/**
 * Classify one promoted finding. `context` is run-level evidence:
 * { targetReachable, baseHttpStatus, environmentErrors (count), runCount (runs
 * with this fingerprint), viewports (count the defect appeared on) }.
 * Returns { confidenceClass, severityRationale, processingStatus }.
 */
export function classifyFinding(finding, context = {}) {
	const confidence = Number.isFinite(finding.confidence) ? finding.confidence : 0.7;
	const verification = finding.verification && Number.isFinite(finding.verification.probability) ? finding.verification : undefined;
	const evidenceRefs = Array.isArray(finding.evidenceRefs) ? finding.evidenceRefs : [];
	const category = String(finding.category ?? '').toLowerCase();
	const detector = String(finding.detector ?? '');
	const isInfo = finding.severity === 'info' || INFORMATIONAL_CATEGORIES.has(category);
	const reproducible = (context.viewports ?? 0) >= 2 || (context.runCount ?? 0) >= 2;
	const environmentSignal = environmentFailure(finding, context);

	let confidenceClass;
	if (isExpected(finding)) confidenceClass = 'expected_behavior';
	else if (environmentSignal) confidenceClass = 'environment_issue';
	else if (isInfo) confidenceClass = 'informational';
	else if (verification && verification.probability >= 0.7) confidenceClass = 'verified_defect';
	else if (!verification) confidenceClass = confidence >= 0.75 && (evidenceRefs.length >= 2 || reproducible) ? 'verified_defect' : 'potential_defect';
	else if (verification.probability < 0.35) confidenceClass = 'inconclusive';
	else confidenceClass = 'potential_defect';

	const rationale = severityRationale(finding, { confidenceClass, verification, evidenceRefs, reproducible, environmentSignal, context });

	return {
		confidenceClass,
		severityRationale: rationale,
		processingStatus: 'completed'
	};
}

function isExpected(finding) {
	if (EXPECTED_MARKERS.test(String(finding.expected ?? ''))) return false; // "expected:" describes the desired outcome, not a marker
	return EXPECTED_MARKERS.test(String(finding.data?.expectedBehavior ?? '')) || finding.data?.expectedBehavior === true;
}

function environmentFailure(finding, context) {
	if (ENVIRONMENT_DETECTORS.test(String(finding.detector ?? ''))) return true;
	if (context.targetReachable === false) return true;
	// The APP's own base URL failing is an environment blip, not an app defect:
	// 4xx (misrouted target) or 5xx (backend down) both count.
	const baseStatus = Number(context.baseHttpStatus);
	if (Number.isFinite(baseStatus) && baseStatus >= 400) return true;
	if (Number(context.environmentErrors ?? 0) > 0 && categoryTracksEnvironment(String(finding.category ?? ''))) return true;
	return false;
}

const categoryTracksEnvironment = category => category === 'network' || category === 'performance' || category === 'console';

function severityRationale(finding, { confidenceClass, verification, evidenceRefs, reproducible, environmentSignal, context }) {
	const impact = impactOf(finding, context);
	const repro = reproducible ? 'reproduced' : verification ? 'intermittent' : 'once';
	const workaround = workaroundOf(finding);
	return {
		businessImpact: clip(impact.business, 300),
		userImpact: clip(impact.user, 300),
		affectedWorkflows: clip(impact.workflow, 120),
		reproducibility: repro,
		workaround,
		reason: clip(reasonFor(finding, { confidenceClass, verification, evidenceRefs, reproducible, environmentSignal }), 400)
	};
}

function impactOf(finding, context) {
	const severity = SEVERITIES.includes(finding.severity) ? finding.severity : 'medium';
	const where = clip(String(finding.url ?? 'the site'), 80);
	const what = clip(String(finding.title ?? finding.actual ?? 'a defect'), 80);
	const business = {
		critical: `Blocks the primary workflow on ${where}: users cannot complete "${what}". Revenue-facing and trust-critical.`,
		high: `Degrades a core workflow on ${where}: "${what}" fails for users, with no clean workaround path.`,
		medium: `Affects a supporting workflow on ${where}: "${what}" works partially or only for some users.`,
		low: `A polish issue on ${where}: "${what}" is noticeable but does not block users.`,
		info: `An observation on ${where}: "${what}" is advisory only.`
	}[severity];
	const user = {
		critical: 'Users are stopped from completing the affected task at all.',
		high: 'Users hit the failure regularly and must retry or use a workaround.',
		medium: 'Users see wrong or degraded output but can continue.',
		low: 'Users may notice a cosmetic or minor inconsistency.',
		info: 'No direct user impact recorded.'
	}[severity];
	const workflow = `${context.workflows ?? clip(String(finding.category ?? 'general'), 60)} · ${where}`;
	return { business, user, workflow };
}

function workaroundOf(finding) {
	const fix = String(finding.fix ?? '');
	const actual = String(finding.actual ?? '');
	if (/workaround|retry|refresh|reload|re-?login/i.test(actual)) return 'partial';
	if (fix && /no workaround|cannot work around|blocked/i.test(fix + actual)) return 'none';
	return 'unknown';
}

function reasonFor(finding, { confidenceClass, verification, evidenceRefs, reproducible, environmentSignal }) {
	const parts = [];
	if (verification) parts.push(`verifier ${verification.by ?? 'model'} probability ${verification.probability}`);
	else parts.push('no verifier verdict');
	parts.push(`detector confidence ${finding.confidence ?? 0.7}`);
	if (evidenceRefs.length) parts.push(`${evidenceRefs.length} corroborating evidence ref(s)`);
	if (reproducible) parts.push('reproduced across viewports/runs');
	if (environmentSignal) parts.push('environment failure detected');
	return `${confidenceClass}: ${parts.join('; ')}.`;
}

/**
 * Severity floor (documented rule, applied post-classification by the engine):
 * a verified defect with no workaround on a core-workflow category is never
 * graded below `medium`. Returns the floor severity or undefined.
 */
export function severityFloor({ confidenceClass, workaround, category }) {
	if (confidenceClass !== 'verified_defect') return undefined;
	if (workaround === 'full') return undefined;
	const core = ['functional', 'forms', 'navigation', 'api', 'network', 'security', 'accessibility'].includes(String(category ?? '').toLowerCase());
	if (!core) return undefined;
	return workaround === 'none' ? 'high' : 'medium';
}
