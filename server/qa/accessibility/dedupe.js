/**
 * Duplicate finding detection & consolidation (Phase 6, Requirement 14).
 *
 * Fingerprint = projectId | page URL | DOM element fingerprint | rule |
 * WCAG SC set | defect description. Two findings with the same fingerprint
 * are the SAME defect observed twice and are merged with ALL sources
 * preserved, occurrence history accumulated, strongest evidence kept, most
 * severe classification wins — never a silent drop.
 *
 * NOTE on cross-source merging: the RULE id is part of the fingerprint, and
 * each source emits its own rule ids (axe: 'axe.button-name'; custom:
 * 'images.alt_missing'), so an axe finding and a custom finding about the
 * same element are separate fingerprints by design — consolidating them
 * would fabricate an equivalence the sources never asserted. Cross-source
 * dedup happens at the QA layer via the fingerprint key when both sources
 * agree on the defect (see finding.js toCandidateInput + findings.js
 * mergeCandidates), where dedupe is required to prevent duplicate bug
 * reports. axe's OWN duplicate observations (same rule, same selector) do
 * merge here, accumulating occurrences.
 */
import { createHash } from 'node:crypto';

const SEVERITY_ORDER = { critical: 0, high: 1, medium: 2, low: 3 };
const CLASS_ORDER = { verified_violation: 0, potential_violation: 1, best_practice: 2, informational: 3, inconclusive: 4 };

const text = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/**
 * The duplicate-detection key per Req 14.
 * projectId + page URL + DOM element fingerprint + rule + WCAG SC + defect
 * description (title). Everything is lowercased/collapsed for stability.
 */
export function a11yFindingFingerprint(finding, projectId = '') {
	const rule = text(finding?.rule ?? finding?.data?.ruleId, 120).toLowerCase();
	const scSet = (finding?.wcag ?? []).map(c => c.sc).sort().join(',');
	const key = [
		text(projectId, 80),
		text(finding?.url, 2000),
		domFingerprintOf(finding),
		rule,
		scSet,
		text(finding?.title, 200).toLowerCase()
	].join('|');
	return createHash('sha256').update(key).digest('hex').slice(0, 24);
}

function domFingerprintOf(finding) {
	const e = finding.elementMapping?.element;
	if (!e) {
		// Unmapped finding: use per-node identity carried in data so N
		// DISTINCT elements stay N findings instead of collapsing into one.
		// (a) axe findings carry per-node selectors — use them.
		// (b) Edge/Safari pure analyzers without a join index carry the
		//     element's href (links) — same rule + same href is one issue.
		// Only a finding with neither a mapped element, NOR selectors, NOR
		// an element identity datum is 'unmapped'.
		const selectors = finding?.data?.selectors;
		if (Array.isArray(selectors) && selectors.length > 0) {
			return ['sel', selectors.join('>>')].join('|');
		}
		if (typeof finding?.data?.href === 'string' && finding.data.href !== '') {
			return ['href', finding.data.href].join('|');
		}
		return 'unmapped';
	}
	return [e.tag, e.role ?? '', text(e.accessibleName, 60).toLowerCase(), e.cssSelector?.slice(0, 160) ?? '', e.frameRef ?? 'main'].join('|');
}

/**
 * Merge two classifications: verified beats potential beats advisory.
 */
function mergeClassification(a, b) {
	return (CLASS_ORDER[a] ?? 4) <= (CLASS_ORDER[b] ?? 4) ? a : b;
}

function mergeSeverity(a, b) {
	return (SEVERITY_ORDER[a] ?? 2) <= (SEVERITY_ORDER[b] ?? 2) ? a : b;
}

/**
 * Consolidate a list of normalized findings (a11yFinding shape) within a scan.
 * @param {Array} findings
 * @param {object} opts { projectId } for the fingerprint scope.
 * @returns {Array} merged findings; each carries data.sources (union),
 *   data.occurrences (total), data.occurrenceHistory (rule→count map),
 *   data.dedupeMergedFrom (rule ids that folded into this finding).
 */
export function consolidateFindings(findings, { projectId = '' } = {}) {
	const byFingerprint = new Map();
	const out = [];
	for (const finding of findings ?? []) {
		if (!finding) continue;
		const fp = a11yFindingFingerprint(finding, projectId);
		const existing = byFingerprint.get(fp);
		if (!existing) {
			const history = {};
			history[finding.rule] = 1;
			const merged = {
				...finding,
				data: {
					...finding.data,
					sources: [...new Set(finding.data?.sources ?? ['custom'])],
					occurrences: 1,
					occurrenceHistory: history,
					dedupeMergedFrom: [finding.rule]
				}
			};
			byFingerprint.set(fp, merged);
			out.push(merged);
			continue;
		}

		// Same defect seen again (same or another source/rule).
		existing.data.occurrences = (existing.data.occurrences ?? 1) + 1;
		const rule = finding.rule;
		existing.data.occurrenceHistory[rule] = (existing.data.occurrenceHistory[rule] ?? 0) + 1;
		for (const source of finding.data?.sources ?? ['custom']) {
			if (!existing.data.sources.includes(source)) existing.data.sources.push(source);
		}
		if (!existing.data.dedupeMergedFrom.includes(rule)) existing.data.dedupeMergedFrom.push(rule);
		// Classification: the strongest observed class wins (a finding verified
		// by behavior stays verified even if a duplicate reports potential).
		existing.classification = mergeClassification(existing.classification, finding.classification);
		// Severity: most severe wins; a recorded reason is kept.
		const mergedSeverity = mergeSeverity(existing.severity, finding.severity);
		if (mergedSeverity !== existing.severity) {
			existing.severity = mergedSeverity;
			existing.severityReason = existing.severityReason ?? finding.severityReason ?? null;
		}
		// Evidence: keep the longest (most informative) sanitized evidence.
		if (String(finding.evidence ?? '').length > String(existing.evidence ?? '').length) {
			existing.evidence = finding.evidence;
		}
		// WCAG: union of criteria, deduped by version+sc.
		if (finding.wcag?.length) {
			const seen = new Set(existing.wcag.map(c => `${c.version}:${c.sc}`));
			for (const c of finding.wcag) {
				if (!seen.has(`${c.version}:${c.sc}`)) { existing.wcag.push({ ...c }); seen.add(`${c.version}:${c.sc}`); }
			}
		}
		// Element mapping: prefer a mapped element over an unmapped one.
		if (!existing.elementMapping?.element && finding.elementMapping?.element) {
			existing.elementMapping = finding.elementMapping;
			existing.element = finding.elementMapping.element;
			existing.mappingStatus = finding.mappingStatus;
		}
	}
	return out;
}

/**
 * Cross-source duplicate check used before feeding the QA bug workflow:
 * a verified_violation already reported for the same fingerprint in a
 * previous scan/run must NOT produce a duplicate bug report — instead the
 * existing report's resolution status is what matters.
 *
 * @param {Array} findings current scan findings
 * @param {Map|Array} knownFingerprints previously REPORTED fingerprints
 *   (Map fp → { status } or iterable of fps)
 * @returns {Array} the findings that need a NEW bug report; the rest are
 *   returned in `alreadyReported` via the second array of the result.
 */
export function selectUnreported(findings, knownFingerprints, { projectId = '' } = {}) {
	const known = knownFingerprints instanceof Map ? knownFingerprints : new Map([...knownFingerprints ?? []].map(fp => [fp, { status: 'reported' }]));
	const toReport = [];
	const alreadyReported = [];
	for (const finding of findings ?? []) {
		const fp = a11yFindingFingerprint(finding, projectId);
		const prior = known.get(fp);
		if (prior) alreadyReported.push({ finding, fingerprint: fp, priorStatus: prior.status ?? 'reported' });
		else toReport.push(finding);
	}
	return { toReport, alreadyReported };
}
