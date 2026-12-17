/**
 * Phase 12 · #24962 — Edge candidate channels for the ONE bug-detection
 * spine.
 *
 * TWO conversions, both PURE (no I/O, no detection of their own):
 *
 *  1. `networkRuntimeIssuesToCandidates` — Phase 10N network & runtime
 *     execution reports (session.domIntelPhaseReports.networkRuntime cycles)
 *     carry `issues[]` records built by issueClassifier.buildIssueRecord
 *     (23 categories, nr- ids, honest severities). This converts each issue
 *     into a qa/findings.js candidate so the spine's
 *     collect/correlate/merge/verify/review pipeline processes it exactly
 *     like every other phase's findings. Nothing is detected here: the issue
 *     record is already a classified, masked, evidence-cited finding.
 *
 *  2. `edgeInspectionDiagnosticsToCandidates` — Edge Phase-03 DOM inspection
 *     envelopes (from the Edge inspection service) carry `diagnostics[]`
 *     passive observations (server/dom/diagnostics.js — 9 kinds). Reuses the
 *     Safari S2 KIND_POLICIES contract (safari/defect/domStructural.js):
 *     duplicate-id → defect capped medium; empty-id → observational info;
 *     missing-accessible-name → defect capped medium 'accessibility'; the
 *     six selector-quality kinds are automation-quality observations about
 *     OUR selectors — they NEVER become application-defect candidates and are
 *     returned separately.
 *
 * Honesty contract (Phase 12 prompt):
 *   - No fabricated findings: an issue/diagnostic that is absent is absent.
 *   - Informational issues never reach the issues array upstream
 *     (issueClassifier intentionally drops 401/403, CSP, cancelled), so
 *     nothing here needs to re-filter — but the mapping still validates
 *     shape and drops malformed rows rather than guessing.
 *   - The related-findings links (#24924) and #24924 correlation labels ride
 *     the candidate's data — linked, never duplicated.
 *   - Screenshot evidence refs are artifact ids only (never content).
 *   - Candidates never create bugs — the spine routes to review (Option A).
 */
import { candidate } from '../findings.js';

export const EDGE_CHANNELS_VERSION = '1.0.0';

/** QA finding categories usable by network-runtime issue candidates.
 *  Issue categories split naturally: runtime/console classes → 'console',
 *  everything network/resource/CORS/streaming → 'network'. */
const NETWORK_CATEGORY = 'network';
const CONSOLE_CATEGORY = 'console';

/** Issue categories produced by the runtime records (JS/console family). */
const RUNTIME_ISSUE_CATEGORIES = new Set([
	'uncaught-js-exception',
	'unhandled-promise-rejection',
	'console-error',
	'browser-runtime-failure',
]);

/** Capped per-cycle extraction so a runaway report can never flood the spine
 *  (the spine caps merged findings at 200 anyway — this is defense-in-depth). */
const MAX_ISSUES_PER_CYCLE = 100;
const MAX_DIAGNOSTICS_PER_ENVELOPE = 100;
const MAX_CYCLES = 10;
const MAX_ENVELOPES = 5;

/**
 * Map one classified network-runtime issue record to a QA candidate.
 * Returns null when the record is malformed — never a guessed candidate.
 */
function issueToCandidate(issue, { runId = null } = {}) {
	if (!issue || typeof issue !== 'object') return null;
	if (!issue.fingerprint || !issue.title) return null;

	const category = RUNTIME_ISSUE_CATEGORIES.has(issue.category) ? CONSOLE_CATEGORY : NETWORK_CATEGORY;

	return candidate({
		id: issue.id ?? undefined,
		detector: `network-runtime:${issue.category ?? 'issue'}`,
		category,
		severity: issue.severity,
		confidence: 0.9, // deterministic classifier output — the confidence the classification itself carries
		engine: 'edge',
		title: issue.title,
		url: issue.requestUrl ?? issue.pageUrl ?? undefined,
		selector: issue.selector ?? undefined,
		expected: issue.expected,
		actual: issue.actual,
		fix: issue.remediation ?? undefined,
		artifactId: issue.screenshotRef ?? undefined,
	data: {
		issueCategory: issue.category,
		issueFingerprint: issue.fingerprint,
		issueOccurrences: Number.isFinite(issue.occurrences) ? issue.occurrences : 1,
		// Screenshot evidence in the shared evidenceRefs shape (the spine's
		// evidenceRefsOf() reads data.evidenceRefs) — artifact IDS only,
		// never content.
		...(issue.screenshotRef ? { evidenceRefs: [{ type: 'artifact', id: String(issue.screenshotRef).slice(0, 64), ref: 'network-runtime issue screenshot' }] } : {}),
		...(issue.method ? { method: issue.method } : {}),
			...(Number.isFinite(issue.status) ? { status: issue.status } : {}),
			...(issue.resourceType ? { resourceType: issue.resourceType } : {}),
			...(issue.failureReason ? { failureReason: issue.failureReason } : {}),
			...(issue.relatedRequestId ? { requestId: issue.relatedRequestId } : {}),
			// #24924: correlation outcome — linked DOM findings + label ride
			// the candidate data (linked, never duplicated).
			...(Array.isArray(issue.relatedFindings) && issue.relatedFindings.length ? { relatedFindings: issue.relatedFindings.slice(0, 10) } : {}),
			...(issue.correlation ? { correlationLabel: issue.correlation } : {}),
			...(issue.relatedInteractionId ? { relatedInteractionId: issue.relatedInteractionId } : {}),
		...(issue.browser?.name || issue.browser?.version
			? { browser: issue.browser.name ?? undefined, browserVersion: issue.browser.version ?? undefined }
			: {}),
		...(issue.browser?.os ? { platform: issue.browser.os } : {}),
		// Real engine fact: the networkRuntime cycle ALWAYS runs on a real
		// dedicated Microsoft Edge page (#24926), so every issue the
		// classifier emitted genuinely happened on the Edge engine. This is
		// the engine dimension — a REAL fact of where the issue was
		// observed, not a compatibility verdict (which is never set here).
		engine: 'edge',
		...(runId ? { runId } : {}),
			// Network failures (for the spine's evidenceRefs harvester):
			// the issue IS the failing request.
			...(issue.requestUrl ? { networkFailures: [{ url: issue.requestUrl, status: Number.isFinite(issue.status) ? issue.status : null }] } : {}),
		},
	});
}

/**
 * Convert network & runtime execution report cycles into QA candidates.
 *
 * @param {Array} cycles session.domIntelPhaseReports.networkRuntime entries
 * @param {object} context { runId }
 * @returns {{ candidates, cycles, skipped, rejected }}
 *   candidates — QA-candidate-shaped rows for the spine
 *   skipped — cycles with no usable issues (honest count, no fabrication)
 *   rejected — malformed rows dropped (kind + reason, never content)
 */
export function networkRuntimeIssuesToCandidates(cycles = [], { runId = null } = {}) {
	const result = { candidates: [], cycles: 0, skipped: 0, rejected: [] };
	if (!Array.isArray(cycles)) return result;

	for (const cycle of cycles.slice(0, MAX_CYCLES)) {
		if (!cycle || typeof cycle !== 'object') { result.skipped++; continue; }
		// Honest-failure stubs (engine-unavailable) carry no issues — skipped.
		const issues = Array.isArray(cycle.issues) ? cycle.issues : null;
		if (!issues || !issues.length) { result.skipped++; continue; }
		result.cycles++;
		for (const issue of issues.slice(0, MAX_ISSUES_PER_CYCLE)) {
			const item = issueToCandidate(issue, { runId });
			if (item) result.candidates.push(item);
			else result.rejected.push({ id: issue?.id ?? null, reason: 'issue record missing fingerprint or title — never guessed' });
		}
	}
	return result;
}

/**
 * KIND_POLICIES for Edge DOM inspection diagnostics — the SAME contract the
 * Safari S2 converter (safari/defect/domStructural.js) applies, mirrored here
 * so the Edge channel is self-contained (no cross-track import that would
 * couple Edge behavior to Safari's evolution). Comment-for-comment the
 * Safari semantics:
 *   - 'defect'        → real candidate at the diagnostic's severity (capped)
 *   - 'observational' → Informational candidate (investigation, not a defect)
 *   - 'automation-quality' → NOT an application defect — returned separately.
 */
const DIAGNOSTIC_KIND_POLICIES = Object.freeze({
	'duplicate-id': { class: 'defect', severityCap: 'medium', category: 'dom' },
	'empty-id': { class: 'observational', category: 'dom' },
	'missing-accessible-name': { class: 'defect', severityCap: 'medium', category: 'accessibility' },
	'invalid-selector': { class: 'automation-quality', category: null },
	'ambiguous-selector': { class: 'automation-quality', category: null },
	'unstable-selector-status': { class: 'automation-quality', category: null },
	'shadow-selector-unsupported': { class: 'automation-quality', category: null },
	'unstable-selector-dependency': { class: 'automation-quality', category: null },
	'not-uniquely-identifiable': { class: 'automation-quality', category: null },
});

const SEVERITY_RANK = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };

function capSeverity(severity, cap) {
	if (SEVERITY_RANK[severity] < SEVERITY_RANK[cap]) return cap;
	return severity;
}

function diagnosticTitle(observation) {
	switch (observation?.kind) {
		case 'duplicate-id': return `Duplicate HTML id ${observation.selector || ''}`.trim();
		case 'empty-id': return `Empty id attribute on ${observation.selector || 'element'}`;
		case 'missing-accessible-name': return `Interactive element without accessible name (${observation.selector || 'element'})`;
		default: return `DOM structural observation (${observation?.kind ?? 'unknown'})`;
	}
}

/**
 * Convert Edge Phase-03 inspection envelopes into QA candidates.
 * Envelope shape: runDomInspectionForEdge output — { inspectionId, pageUrl,
 * diagnostics[], edge: {provenance, browserName, browserVersion, ...} }.
 *
 * @param {Array} envelopes Edge inspection envelopes
 * @param {object} context { runId }
 * @returns {{ candidates, automationObservations, rejected, envelopes, skipped }}
 */
export function edgeInspectionDiagnosticsToCandidates(envelopes = [], { runId = null } = {}) {
	const result = { candidates: [], automationObservations: [], rejected: [], envelopes: 0, skipped: 0 };
	if (!Array.isArray(envelopes)) return result;

	for (const envelope of envelopes.slice(0, MAX_ENVELOPES)) {
		if (!envelope || typeof envelope !== 'object') { result.skipped++; continue; }
		const diagnostics = Array.isArray(envelope.diagnostics) ? envelope.diagnostics : null;
		if (!diagnostics || !diagnostics.length) { result.skipped++; continue; }
		// Only completed / partially-completed inspections carry trustworthy
		// diagnostics; failed ones are skipped (honest, never fabricated).
		const status = envelope.status?.inspectionStatus ?? 'completed';
		if (status === 'failed' || status === 'inspection_failed' || status === 'cancelled') { result.skipped++; continue; }
		result.envelopes++;

		const pageUrl = envelope.pageUrl ?? null;
		const edge = envelope.edge ?? {};
		for (const observation of diagnostics.slice(0, MAX_DIAGNOSTICS_PER_ENVELOPE)) {
			const policy = DIAGNOSTIC_KIND_POLICIES[observation?.kind];
			if (!policy) { result.rejected.push({ kind: observation?.kind, reason: 'Unknown diagnostic kind — not routed (never guessed).' }); continue; }
			if (policy.class === 'automation-quality') {
				result.automationObservations.push({
					kind: observation.kind, selector: observation.selector, elementIds: observation.elementIds,
					reason: `Automation-quality observation (not an application defect): ${observation.reason ?? ''}`,
				});
				continue;
			}
			const severity = policy.class === 'defect'
				? capSeverity(observation.severity, policy.severityCap)
				: 'info';
			const item = candidate({
				id: `edgedom-${observation.kind}-${(observation.elementIds ?? []).join('-') || 'page'}-${envelope.inspectionId ?? ''}`,
				detector: `edge-dom-inspection:${observation.kind}`,
				category: policy.category,
				severity,
				confidence: 0.8,
				engine: 'edge',
				title: diagnosticTitle(observation),
				url: pageUrl ?? undefined,
				selector: observation.selector ?? undefined,
				expected: null, // no expectation oracle — candidate only (never auto-confirmed)
				actual: observation.reason ?? undefined,
				steps: [],
				data: {
					defectKind: observation.kind,
					elementIds: (observation.elementIds ?? []).slice(0, 12),
					reason: observation.reason,
					observationClass: policy.class,
					...(pageUrl ? { pageUrl } : {}),
					...(runId ? { runId } : {}),
					// Edge provenance — real facts from the envelope, never invented.
					...(edge.provenance ? { edgeProvenance: edge.provenance } : {}),
					...(edge.browserName ? { browser: edge.browserName } : {}),
					...(edge.browserVersion ? { browserVersion: edge.browserVersion } : {}),
			// Real engine fact: Edge inspection envelopes are produced ONLY by
			// runDomInspectionForEdge on a real Edge page (provenance-gated
			// upstream). The engine dimension records where the diagnostic was
			// observed — never a compatibility verdict.
			engine: 'edge',
					...(envelope.inspectionId ? { inspectionId: envelope.inspectionId } : {}),
				},
			});
			if (item) result.candidates.push(item);
			else result.rejected.push({ kind: observation.kind, reason: 'Candidate shaping rejected the observation (missing required fields).' });
		}
	}
	return result;
}

/**
 * HARVEST helper for the wiring layer: given a session, produce the additive
 * domIntelPhaseReports entries the spine's phaseOutputsFromSession reads.
 * Only non-empty channels are produced — a session without these reports
 * behaves exactly as before (additive contract).
 *
 * Edge inspection envelopes come from the caller (options.edgeInspections,
 * a provider function or array) because the Edge service holds them in its
 * own ring buffers, not on the session.
 */
export function harvestEdgeChannels(session, { edgeInspections = null, runId = null } = {}) {
	const reports = session?.domIntelPhaseReports ?? {};
	const channels = {};

	const networkCycles = Array.isArray(reports.networkRuntime) ? reports.networkRuntime : [];
	if (networkCycles.length) {
		const network = networkRuntimeIssuesToCandidates(networkCycles, { runId: runId ?? session?.id ?? null });
		if (network.candidates.length) channels.networkRuntimeCandidates = [{ findings: network.candidates, counts: { candidates: network.candidates.length, skipped: network.skipped, rejected: network.rejected.length } }];
	}

	let envelopes = [];
	if (typeof edgeInspections === 'function') {
		const provided = edgeInspections(session);
		if (Array.isArray(provided)) envelopes = provided;
	} else if (Array.isArray(edgeInspections)) {
		envelopes = edgeInspections;
	}
	if (envelopes.length) {
		const edgeDom = edgeInspectionDiagnosticsToCandidates(envelopes, { runId: runId ?? session?.id ?? null });
		if (edgeDom.candidates.length) channels.edgeDomCandidates = [{ findings: edgeDom.candidates, counts: { candidates: edgeDom.candidates.length, automationObservations: edgeDom.automationObservations.length, rejected: edgeDom.rejected.length } }];
	}

	return channels;
}
