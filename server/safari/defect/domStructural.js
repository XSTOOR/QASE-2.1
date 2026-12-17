/**
 * Safari DOM Bug Detection and Evidence Engine — Phase 12 S2 (#23501).
 *
 * Structural DOM defect detection: converts the inspection pipeline's
 * PASSIVE diagnostics (server/dom/diagnostics.js — 9 observation kinds,
 * record-only by design) into QA defect CANDIDATES, gated by the prompt's
 * anti-over-reporting rules:
 *
 *   - not every empty element is a defect
 *   - not every hidden element is defective
 *   - not every duplicate ID is critical — impact evaluation required
 *   - no expected-element defect without an approved expectation oracle
 *   - snapshot diffs only against approved baselines
 *
 * All candidates are shaped as qa/findings.js candidates (the same shape
 * every phase emits) so they flow through the ONE spine (S1) unchanged.
 * Nothing here creates bugs, publishes, or modifies the page.
 */
import { candidate } from '../../qa/findings.js';
import {
	SAFARI_DEFECT_CATEGORIES,
} from './safariDefectConstants.js';

export const DOM_STRUCTURAL_VERSION = '1.0.0';

/** The 9 diagnostic kinds diagnostics.js can emit. */
export const DIAGNOSTIC_KINDS = Object.freeze([
	'duplicate-id',
	'empty-id',
	'missing-accessible-name',
	'invalid-selector',
	'ambiguous-selector',
	'unstable-selector-status',
	'shadow-selector-unsupported',
	'unstable-selector-dependency',
	'not-uniquely-identifiable',
]);

/**
 * KIND_POLICIES — how each diagnostic kind becomes (or does NOT become) a
 * defect candidate. The diagnostics layer assigns severities for ELEMENT
 * identification quality; those are NOT application-defect severities.
 * The prompt's rules decide:
 *   - 'defect'      → real candidate at the diagnostic's severity (capped)
 *   - 'observational' → Informational candidate (needs investigation, not a defect)
 *   - 'automation-quality' → NOT an application defect — test-infrastructure
 *     quality issue routed to the automation bucket, never a bug report.
 */
const KIND_POLICIES = Object.freeze({
	'duplicate-id': { class: 'defect', severityCap: 'medium', category: 'dom-structural' },
	'empty-id': { class: 'observational', category: 'dom-structural' },
	'missing-accessible-name': { class: 'defect', severityCap: 'medium', category: 'accessibility' },
	'invalid-selector': { class: 'automation-quality', category: null },
	'ambiguous-selector': { class: 'automation-quality', category: null },
	'unstable-selector-status': { class: 'automation-quality', category: null },
	'shadow-selector-unsupported': { class: 'automation-quality', category: null },
	'unstable-selector-dependency': { class: 'automation-quality', category: null },
	'not-uniquely-identifiable': { class: 'automation-quality', category: null },
});

const SEVERITY_RANK = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };

/**
 * The QA findings layer has its OWN frozen category vocabulary
 * (qa/findings.js CATEGORIES — functional, navigation, forms, layout, …).
 * The Safari 12-category vocabulary lives on the finding's ADDITIVE
 * safariDefect field (stamped by the S1 engine). This mapping routes each
 * QA-level category honestly; the Safari category is derived at stamp time.
 */
const QA_CATEGORY = Object.freeze({
	'dom-structural': 'dom',
	'accessibility': 'accessibility',
	'dynamic-dom': 'dom',
	'css-layout': 'layout',
	'interactive-element': 'functional',
});

function capSeverity(severity, cap) {
	if (SEVERITY_RANK[severity] < SEVERITY_RANK[cap]) return cap;
	return severity;
}

/**
 * Converts inspection diagnostics into defect candidates.
 *
 * Anti-over-reporting:
 *   - duplicate-id severity is CAPPED at medium (the diagnostic layer's
 *     'high' reflects identification risk, not user impact; a functional
 *     impact must be observed elsewhere — correlation — to escalate).
 *   - empty-id / unstable-selector* / ambiguous / not-uniquely-identifiable
 *     are automation-quality observations about OUR selectors, never
 *     application defects — they are returned separately.
 *   - missing-accessible-name routes to the accessibility category (it is
 *     a genuine a11y defect), capped at medium.
 *
 * @param {Array} diagnostics  observations from identificationDiagnostics()
 * @param {object} context      { pageUrl, runId } for candidate shaping
 * @returns {{ candidates: Array, automationObservations: Array, rejected: Array }}
 */
export function diagnosticsToCandidates(diagnostics, { pageUrl = null, runId = null, page = null } = {}) {
	const candidates = [];
	const automationObservations = [];
	const rejected = [];
	for (const observation of Array.isArray(diagnostics) ? diagnostics : []) {
		const policy = KIND_POLICIES[observation?.kind];
		if (!policy) { rejected.push({ kind: observation?.kind, reason: 'Unknown diagnostic kind — not routed (never guessed).' }); continue; }
		if (policy.class === 'automation-quality') {
			automationObservations.push({
				kind: observation.kind, selector: observation.selector, elementIds: observation.elementIds,
				reason: `Automation-quality observation (not an application defect): ${observation.reason}`,
			});
			continue;
		}
		const severity = policy.class === 'defect'
			? capSeverity(observation.severity, policy.severityCap)
			: 'info';
		const item = candidate({
			id: `domstruct-${observation.kind}-${(observation.elementIds ?? []).join('-') || 'page'}`,
			title: titleFor(observation),
			severity,
			category: QA_CATEGORY[policy.category] ?? policy.category,
			selector: observation.selector,
			occurrences: undefined,
			data: {
				defectKind: observation.kind,
				elementIds: (observation.elementIds ?? []).slice(0, 12),
				reason: observation.reason,
				observationClass: policy.class,
				...(pageUrl ? { pageUrl } : {}),
				...(runId ? { runId } : {}),
				...(page ? { page } : {}),
			},
			expected: null, // No expectation oracle — candidate only (never auto-confirmed)
			url: pageUrl,
		});
		if (item) candidates.push(item);
		else rejected.push({ kind: observation.kind, reason: 'Candidate shaping rejected the observation (missing required fields).' });
	}
	return { candidates, automationObservations, rejected };
}

function titleFor(observation) {
	switch (observation?.kind) {
		case 'duplicate-id': return `Duplicate HTML id "${observation.selector}"`;
		case 'empty-id': return `Empty id attribute on ${observation.selector || 'element'}`;
		case 'missing-accessible-name': return `Interactive element without accessible name (${observation.selector || 'element'})`;
		default: return `DOM structural observation (${observation?.kind})`;
	}
}

/**
 * Expected-elements detector — the ONLY way "missing expected element"
 * becomes a candidate: an oracle (approved test case expectation, page
 * baseline, or requirement record) names elements that MUST exist.
 * Without an oracle, this returns an honest no-op (the prompt's mandatory
 * rule: do not invent expected behavior).
 *
 * The oracle shape (per the functional engine's expectedSource gate):
 *   { source: 'approved' | 'reviewed' | 'baseline', elements: [{ selector, description? }] }
 * 'baseline' oracles compare against the LATEST snapshot fingerprint
 * inventory — a validated baseline in the prompt's vocabulary.
 *
 * @param {Array} records   inspection element records (with cssSelector)
 * @param {object|null} oracle expectation oracle, null = no detection
 * @param {object} context  { pageUrl, runId }
 */
export function detectMissingExpectedElements(records, oracle, { pageUrl = null, runId = null } = {}) {
	const result = { candidates: [], skipped: { reason: null, expected: 0, checked: 0 } };
	if (!oracle || !['approved', 'reviewed', 'baseline'].includes(oracle.source)) {
		result.skipped.reason = oracle
			? `Oracle source "${oracle.source}" is not trusted (approved/reviewed/baseline only) — no missing-element detection without an approved expectation.`
			: 'No expectation oracle provided — DOM observation alone cannot establish that an element is expected (mandatory rule: never invent expected behavior).';
		return result;
	}
	const expectedElements = Array.isArray(oracle.elements) ? oracle.elements.filter(e => e?.selector) : [];
	result.skipped.expected = expectedElements.length;
	if (!expectedElements.length) {
		result.skipped.reason = 'Oracle carries no expected elements.';
		return result;
	}
	const selectors = new Set((Array.isArray(records) ? records : []).map(r => String(r?.cssSelector ?? '').trim()).filter(Boolean));
	for (const expected of expectedElements) {
		result.skipped.checked++;
		if (selectors.has(String(expected.selector).trim())) continue;
		result.candidates.push(candidate({
			id: `missing-expected-${String(expected.selector).replace(/[^a-z0-9_-]/gi, '-').slice(0, 60)}`,
			title: `Expected element missing: ${expected.description ?? expected.selector}`,
			severity: 'medium',
			category: QA_CATEGORY['dom-structural'],
			selector: expected.selector,
			occurrences: undefined,
			data: {
				defectKind: 'missing-expected-element',
				expectedSource: oracle.source,
				expectedSelector: expected.selector,
				reason: `The ${oracle.source} oracle expects element ${expected.selector} on this page, but the Safari DOM inspection did not find it.`,
				...(pageUrl ? { pageUrl } : {}),
				...(runId ? { runId } : {}),
			},
			url: pageUrl,
		}));
	}
	return result;
}

/**
 * Snapshot-diff defects from compare.js's 12 change types — BASELINE-GATED.
 * Without an approved baseline comparison (baselineComparison: true, or an
 * explicit baseline oracle), changes are the dynamic engine's observations,
 * never structural defects (expected async rendering rule).
 *
 * Volatile changes (text churn from clocks/ads per noise rules) are
 * excluded when the comparison already applied noise rules; unmatched
 * elements are honest 'not-verifiable' records, not defects.
 */
export function snapshotDiffToCandidates(diffResult, { baselineApproved = false, pageUrl = null, runId = null } = {}) {
	const candidates = [];
	const observations = [];
	const changes = Array.isArray(diffResult?.changes) ? diffResult.changes : [];
	if (!baselineApproved) {
		return {
			candidates,
			observations: changes.slice(0, 50).map(change => ({ changeType: change?.type, selector: change?.selector, reason: 'Snapshot change recorded as dynamic-engine observation — not evaluated as a structural defect without an approved baseline (async rendering is expected by default).' })),
			skipped: { reason: 'No approved baseline — snapshot changes are not structural defects.', changes: changes.length },
		};
	}
	for (const change of changes) {
		const type = change?.type;
		if (type === 'removed') {
			candidates.push(candidate({
				id: `snap-removed-${(change.selector ?? 'el').replace(/[^a-z0-9_-]/gi, '-').slice(0, 60)}`,
				title: `Unexpected element removal: ${change.selector ?? 'element'}`,
				severity: 'medium',
				category: QA_CATEGORY['dynamic-dom'],
				selector: change.selector,
				occurrences: undefined,
				data: {
					defectKind: 'unexpected-removal',
					changeType: type,
					baselineApproved: true,
					reason: 'The element was present in the approved baseline snapshot but removed in the current DOM.',
					...(pageUrl ? { pageUrl } : {}),
				},
				url: pageUrl,
			}));
		} else if (type === 'modified' || type === 'attribute-change' || type === 'state-change') {
			candidates.push(candidate({
				id: `snap-mod-${(change.selector ?? 'el').replace(/[^a-z0-9_-]/gi, '-').slice(0, 60)}`,
				title: `Unexpected ${type.replace('-', ' ')}: ${change.selector ?? 'element'}`,
				severity: 'low',
				category: QA_CATEGORY['dynamic-dom'],
				selector: change.selector,
				occurrences: undefined,
				data: {
					defectKind: 'unexpected-change',
					changeType: type,
					baselineApproved: true,
					reason: `The approved baseline recorded a different value for this element (${change.reason ?? 'change recorded'}).`,
					...(pageUrl ? { pageUrl } : {}),
				},
				url: pageUrl,
			}));
		} else {
			observations.push({ changeType: type, selector: change.selector, reason: `Change type ${type} recorded against the baseline — evaluated by the dynamic engine's own classification, not a standalone structural defect.` });
		}
	}
	return { candidates, observations, skipped: null };
}
