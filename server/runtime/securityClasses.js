/**
 * Safari Network & Runtime Validation Engine — security observation
 * classification (Phase 10 SFN3, ticket #23331).
 *
 * Classifies the Layer-1 security evidence (mixed content, CSP/SRI
 * violations) into honest, observable-only observations:
 *
 *   mixed-content:
 *     loaded      — the insecure subresource WAS actually loaded (direct evidence)
 *     blocked     — the page refused it (absence + browser policy; indirect)
 *     upgraded    — no direct in-page evidence (upgrade-insecure-requests
 *                   happens below the page) — recorded ONLY when another
 *                   signal supports it, else 'not-observable'
 *     not-observable — no evidence either way
 *
 *   csp-or-sri-violation:
 *     enforced    — SecurityPolicyViolationEvent with disposition 'enforce'
 *     reported    — disposition 'report' (report-only mode)
 *
 * CORS: only observable evidence — a failed cross-origin fetch with a
 * TypeError and no response, or a console message the page itself logged.
 * NEVER a bypass attempt, never claimed when not observed.
 *
 * Every observation is informational by default; no security observation is
 * auto-classified as a confirmed defect without user-impact correlation.
 */
import { maskUrl } from './collector.js';

export const SECURITY_CLASSES = Object.freeze({
	MIXED_CONTENT: 'mixed-content',
	CSP_VIOLATION: 'csp-violation',
	SRI_VIOLATION: 'sri-violation',
	CORS_OBSERVATION: 'cors-observation',
});

/** All observations are honest-verdict observations, never verdicts. */
export const SECURITY_STATES = Object.freeze({
	LOADED: 'loaded',
	BLOCKED: 'blocked',
	UPGRADED: 'upgraded',
	REPORTED: 'reported',
	ENFORCED: 'enforced',
	OBSERVED: 'observed',
	NOT_OBSERVABLE: 'not-observable',
});

/**
 * Classifies raw in-page security events (collector `security` channel).
 * @param {Array} events [{ kind: 'mixed-content'|'spv', url, state, directive, disposition, statusCode, ts }]
 * @returns {{ observations: Array, summary: object, limitations: string[] }}
 */
export function classifySecurityEvents(events) {
	const observations = [];
	const summary = { mixedContentLoaded: 0, mixedContentBlocked: 0, cspViolations: 0, sriViolations: 0, corsObservations: 0, notObservable: 0 };
	const limitations = [];
	for (const event of Array.isArray(events) ? events : []) {
		if (!event || typeof event !== 'object') continue;
		const url = maskUrl(event.url ?? event.blockedUrl);
		const ts = event.ts ?? null;
		if (event.kind === 'mixed-content') {
			summary.mixedContentLoaded++;
			observations.push({
				class: SECURITY_CLASSES.MIXED_CONTENT,
				state: SECURITY_STATES.LOADED, // the collector only emits 'loaded' — direct evidence
				url,
				severity: 'low',
				informational: true, // impact (form submission, tracker) requires correlation
				ts,
				evidence: 'insecure subresource actually loaded by an https page (Resource Timing evidence)',
			});
			continue;
		}
		if (event.kind === 'spv' || (event.kind === 'csp-or-sri-violation' && event.directive)) {
			// SRI: subresource integrity failures report the integrity/`
			// require-sri-for` directives (or a blocked resource with an
			// integrity attribute); CSP: everything else with a directive.
			const directive = String(event.directive ?? '');
			const isSri = /integrity|require-sri/i.test(directive);
			const isCsp = !isSri && directive.length > 0;
			if (isSri) summary.sriViolations++;
			else if (isCsp) summary.cspViolations++;
			const disposition = String(event.disposition ?? (event.kind === 'csp-or-sri-violation' ? event.state : '') ?? '').toLowerCase();
			observations.push({
				class: isSri ? SECURITY_CLASSES.SRI_VIOLATION : SECURITY_CLASSES.CSP_VIOLATION,
				state: disposition === 'report' ? SECURITY_STATES.REPORTED : SECURITY_STATES.ENFORCED,
				url,
				directive: event.directive ?? null,
				statusCode: event.statusCode ?? null,
				severity: disposition === 'report' ? 'info' : 'low',
				informational: true,
				ts,
				evidence: `SecurityPolicyViolationEvent (${disposition || 'enforce'}) — the browser blocked or reported the resource`,
			});
			continue;
		}
	}
	if (!hasSpvSupport(events)) limitations.push('SecurityPolicyViolationEvent not exposed on this engine — CSP/SRI violations not observable in-page');
	if (!Array.isArray(events) || events.length === 0) limitations.push('no security events observed in this cycle (empty is not a pass — see coverage)');
	return { observations, summary, limitations: limitations.filter(Boolean) };
}

function hasSpvSupport(events) {
	// Indirect: if any spv events arrived (raw 'spv' or the converted
	// 'csp-or-sri-violation' kind), the engine supports it. Absence of events
	// alone proves nothing — the limitation text stays conditional.
	return (events ?? []).some(e => e?.kind === 'spv' || e?.kind === 'csp-or-sri-violation');
}

/**
 * CORS observation from observable evidence only: a cross-origin fetch that
 * failed with a network TypeError AND produced no response. Presence of an
 * opaque response (status 0 with cors mode) is honestly 'not-observable'
 * in-page. Never fabricates a CORS failure.
 *
 * @param {Array} failedRequests [{ url, failure, resourceType, method }]
 * @returns {Array} observations (possibly empty)
 */
export function classifyCorsFromFailures(failedRequests, { pageOrigin = null } = {}) {
	const observations = [];
	for (const request of Array.isArray(failedRequests) ? failedRequests : []) {
		if (!request?.url) continue;
		const failure = String(request.failure ?? '');
		// The in-page fetch instrumentation reports CORS failures as generic
		// TypeErrors (the browser hides the reason) — we can only observe
		// 'failed cross-origin request with no response'. That is honest
		// evidence of a POSSIBLE CORS problem, never a confirmed one.
		// Playwright/Chromium requestfailed reports net::ERR_FAILED for the
		// same browser-side refusal — included as refusal-shaped evidence.
		const looksLikeNetworkRefusal = /typeerror|networkerror|failed to fetch|load failed|net::err_failed$/i.test(failure);
		if (!looksLikeNetworkRefusal) continue;
		let crossOrigin = false;
		try {
			const parsed = new URL(request.url);
			crossOrigin = typeof location !== 'undefined' && parsed.origin !== location.origin; // Node-side: computed by the caller
		} catch { crossOrigin = false; }
		if (!crossOrigin) {
			// Node context: recompute using the caller-supplied page origin
			// (per-request pageOrigin wins, then the engine-level pageOrigin).
			const effectiveOrigin = request.pageOrigin ?? pageOrigin;
			crossOrigin = effectiveOrigin != null && originOf(effectiveOrigin) !== originOf(request.url);
		}
		if (!crossOrigin) continue;
		observations.push({
			class: SECURITY_CLASSES.CORS_OBSERVATION,
			state: SECURITY_STATES.OBSERVED,
			url: maskUrl(request.url),
			severity: 'low',
			informational: true,
			ts: request.ts ?? null,
			evidence: 'cross-origin request failed with a network-level error and no response — possible CORS (browser hides the reason; not confirmed)',
		});
	}
	return observations;
}

function originOf(url) {
	try { return new URL(url).origin; } catch { return null; }
}

/**
 * Mixed-content state resolution for a page: combines loaded evidence with
 * page protocol. Only 'loaded' and 'not-observable' are directly provable;
 * 'blocked'/'upgraded' are stated only when their supporting evidence exists.
 *
 * @param {Array} securityEvents collector security channel
 * @param {string|null} pageUrl page URL (https page can have mixed content)
 * @returns {{ state: string, evidence: string } }
 */
export function resolveMixedContentState(securityEvents, pageUrl) {
	const loaded = (securityEvents ?? []).some(e => e?.kind === 'mixed-content' && e.state === 'loaded');
	if (loaded) return { state: SECURITY_STATES.LOADED, evidence: 'insecure subresource entries on an https page' };
	const isHttps = String(pageUrl ?? '').startsWith('https://');
	if (isHttps) return { state: SECURITY_STATES.NOT_OBSERVABLE, evidence: 'no insecure subresource observed; blocked/upgraded mixed content is not distinguishable in-page' };
	return { state: SECURITY_STATES.NOT_OBSERVABLE, evidence: 'page is not https — mixed content not applicable' };
}
