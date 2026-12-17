/**
 * DAE F8 (#24627): Jev frontend issue detection engine — the adapter.
 *
 * JEV ALREADY EXISTS (server/jevClient.js — TypeSafe Decisions transport;
 * routed for classification/verification/escalation in qa/router.js). This
 * module EXTENDS that investment into the frontend-issue engine: it does NOT
 * create a second agent, does NOT call the network, and does NOT invent
 * findings.
 *
 * What it does (deterministic-first, per Part 10):
 *   1. Takes detector output the engines ALREADY produced (DOM/layout
 *      candidates, console/runtime failures, visual-review candidates) plus
 *      their real evidence refs.
 *   2. Maps each into the Part-10 Jev frontend JSON shape:
 *      { finding_id, category: 'frontend', title, severity, url, browser,
 *        viewport {width,height}, element {selector, tag}, expected, actual,
 *        evidence { screenshot, dom_snapshot }, recommendation }.
 *   3. Rejects any mapped finding whose evidence is missing — a finding
 *      without REAL evidence references is rejected, never passed through.
 *   4. Schema-validates through F3's validateFinding and funnels into
 *      findings.candidate (dedup via the existing fingerprint — no new dedup
 *      path) with source 'jev'.
 *
 * The JEV MODEL's role stays exactly where it already is: qa/router.js
 * routes classification/verification questions to jev-1.13 and records every
 * call. This adapter never talks to the model — mapping is deterministic.
 */
import { candidate } from './findings.js';
import { validateFinding } from './reportingSchema.js';

export const JEV_FRONTEND_SOURCE = 'jev';
export const JEV_FRONTEND_ENGINE_VERSION = '1.0.0';

/** The Part-10 severity ladder. The mapping is honest: the candidate's own
 *  severity is preserved; nothing is inflated. */
const SEVERITY_BY_LADDER = Object.freeze(['critical', 'high', 'medium', 'low', 'info']);

/** Evidence ref types this engine considers REAL evidence for a frontend
 *  issue. A candidate with none of these is rejected (spec F8 test rule). */
const EVIDENCE_TYPES = Object.freeze(['screenshot', 'dom_snapshot', 'artifact', 'dom-snapshot', 'network']);

/**
 * Map ONE engine candidate into the Part-10 Jev frontend JSON shape.
 * Returns null when the candidate has no real evidence — the caller drops it
 * and records the rejection reason.
 */
export function toJevFrontendIssue(finding, { url } = {}) {
	if (!finding || typeof finding !== 'object') return { issue: null, reason: 'not an object' };
	const evidenceRefs = Array.isArray(finding.evidenceRefs) ? finding.evidenceRefs : [];
	const artifactId = typeof finding.artifactId === 'string' && finding.artifactId ? finding.artifactId : null;
	const hasRealEvidence = evidenceRefs.some(ref => EVIDENCE_TYPES.includes(String(ref?.type ?? '').toLowerCase())) || artifactId;
	if (!hasRealEvidence) return { issue: null, reason: 'no real evidence references (screenshot/dom snapshot/artifact required)' };

	const viewportLabel = typeof finding.viewport === 'string' ? finding.viewport : '';
	const viewportMatch = /^(\d{2,5})\s*[x×]\s*(\d{2,5})/.exec(viewportLabel);
	const viewport = viewportMatch
		? { width: Number(viewportMatch[1]), height: Number(viewportMatch[2]) }
		: viewportLabel ? { label: viewportLabel } : undefined;
	const selector = typeof finding.selector === 'string' && finding.selector ? finding.selector : undefined;
	const tagOf = source => {
		if (typeof source !== 'string') return undefined;
		// First bare type token in the selector (skips .class/#id/pseudo).
		const match = /(?:^|[\s>+~])([a-z][a-z0-9-]*)/i.exec(source);
		return match?.[1]?.toLowerCase();
	};
	const element = finding.element && typeof finding.element === 'object'
		? {
			selector: typeof finding.element.selector === 'string' && finding.element.selector ? finding.element.selector : selector,
			tag: typeof finding.element.tag === 'string' && finding.element.tag ? finding.element.tag : tagOf(finding.element.selector)
		}
		: selector ? { selector, tag: tagOf(selector) } : undefined;

	const issue = {
		finding_id: String(finding.id ?? ''),
		category: 'frontend',
		title: finding.title,
		severity: SEVERITY_BY_LADDER.includes(finding.severity) ? finding.severity : 'medium',
		url: finding.url ?? url,
		browser: finding.engine ?? finding.data?.browser ?? undefined,
		viewport,
		element: element?.selector || element?.tag ? element : undefined,
		expected: finding.expected,
		actual: finding.actual,
		evidence: {
			screenshot: artifactId ?? evidenceRefs.find(ref => String(ref?.type).toLowerCase() === 'screenshot')?.id ?? undefined,
			dom_snapshot: evidenceRefs.find(ref => ['dom_snapshot', 'dom-snapshot'].includes(String(ref?.type).toLowerCase()))?.id ?? undefined,
			refs: evidenceRefs.length ? evidenceRefs.map(ref => ({ type: ref.type, id: ref.id })).slice(0, 40) : undefined
		},
		recommendation: finding.fix
	};
	// Every value derives from real execution evidence — drop the empty
	// optional blocks rather than shipping undefined/null shells.
	for (const key of ['browser', 'viewport', 'element', 'recommendation']) if (issue[key] === undefined || issue[key] === null) delete issue[key];
	return { issue, reason: null };
}

/**
 * Fold a Part-10 issue back into the findings.candidate shape with the jev
 * source and dedup-compatible identity. The fingerprint comes from the
 * EXISTING fingerprint() inside candidate() — the same defect across
 * viewports/engines collapses exactly as every other detector does.
 */
export function toCandidate(issue, { capturedAt, pageTitle } = {}) {
	return candidate({
		id: issue.finding_id || undefined,
		source: JEV_FRONTEND_SOURCE,
		detector: 'jev.frontend',
		category: 'functional',
		severity: SEVERITY_BY_LADDER.includes(issue.severity) ? issue.severity : 'medium',
		confidence: 0.9,
		title: issue.title,
		url: issue.url,
		viewport: issue.viewport?.width ? `${issue.viewport.width}x${issue.viewport.height}` : issue.viewport?.label,
		selector: issue.element?.selector,
		expected: issue.expected,
		actual: issue.actual,
		evidence: issue.evidence?.refs ? `Evidence refs: ${issue.evidence.refs.map(ref => `${ref.type}:${ref.id}`).join(', ')}` : undefined,
		fix: issue.recommendation,
		artifactId: issue.evidence?.screenshot ?? undefined,
		capturedAt,
		pageTitle,
		data: {
			jevFrontend: true,
			jevEngineVersion: JEV_FRONTEND_ENGINE_VERSION,
			browser: issue.browser,
			elementTag: issue.element?.tag
		},
		evidenceRefs: issue.evidence?.refs,
		element: issue.element ? { selector: issue.element.selector, tag: issue.element.tag } : undefined,
		fingerprint: undefined
	});
}

/**
 * The engine entry point: map a batch of engine-produced findings into Jev
 * frontend issues, enforce the evidence rule, schema-validate, and return
 * findings.candidate-shaped rows ready for the funnel.
 *
 * Rejections are ALWAYS reported (never silent): { rejections: [{ id, reason }] }.
 */
export function buildJevFrontendFindings(findings, { url, capturedAt, pageTitle, context } = {}) {
	const rows = [];
	const rejections = [];
	for (const finding of Array.isArray(findings) ? findings : []) {
		const { issue, reason } = toJevFrontendIssue(finding, { url });
		if (!issue) { rejections.push({ id: finding?.id ?? 'unknown', reason }); continue; }
		// Schema-validate the mapped issue (F3 validators) BEFORE promoting it,
		// and promote the VALIDATED copy itself — normalization/truncation
		// from the validator rides the candidate, never a shadow copy.
		const schema = validateFinding(toCandidate(issue, { capturedAt, pageTitle }), { context });
		if (!schema.ok) {
			const detail = (schema.errors ?? []).map(error => `${error.path}: ${error.message}`).join('; ').slice(0, 300) || 'no detail';
			rejections.push({ id: issue.finding_id || 'unknown', reason: `schema validation failed: ${detail}` });
			continue;
		}
		rows.push(schema.value);
	}
	return { candidates: rows, rejections };
}
