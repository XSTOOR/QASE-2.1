/**
 * Structured accessibility audit report (Phase 6, §4).
 *
 * One report per scan: scan id, element counts, violation counts by
 * classification and severity, WCAG criteria cited, detection sources,
 * scan status (+reasons for anything not 'completed'), timestamp, duration.
 * Per-finding detail rides on the findings array; this module builds the
 * aggregate + the per-finding detail rows (both sanitized shapes).
 *
 * NO conformance claims: every report embeds NO_CONFORMANCE_CLAIM.
 */
/**
 * NO conformance claims: every report embeds this disclaimer (Req 12: no
 * full-conformance statements, ever).
 */
const NO_CONFORMANCE_CLAIM = {
	disclaimer: 'These results identify potential accessibility issues at the time of scanning. They are NOT a certification of WCAG conformance: coverage is limited to the checks implemented and the page state observed during the scan.'
};

/** Principle number → name, for report rows that carry numeric principles. */
const PRINCIPLE_NAMES = { 1: 'perceivable', 2: 'operable', 3: 'understandable', 4: 'robust' };

const CLASSES = ['verified_violation', 'potential_violation', 'best_practice', 'informational', 'inconclusive'];
const SEVERITIES = ['critical', 'high', 'medium', 'low'];

/**
 * Phase 07.A — spec-label display aliases.
 *
 * The Phase 07 spec vocabulary for finding categories:
 *   Automatically Detected Violation · Potential Accessibility Issue ·
 *   Manual Review Required · Accessibility Recommendation ·
 *   Unsupported or Not Tested.
 * And for severity: Critical · Serious · Moderate · Minor · Informational.
 *
 * These are DISPLAY aliases only. The internal classification and severity
 * values (verified_violation / potential_violation / …, critical / high / …)
 * are persisted and compared everywhere and are NEVER renamed — the alias is
 * carried alongside on each finding's data block for UI surfaces.
 * Aliases for internal values outside the map fall back to the internal
 * value itself (honest, never invented).
 */
export const SPEC_CLASSIFICATION_LABELS = Object.freeze({
	verified_violation: 'Automatically Detected Violation',
	potential_violation: 'Potential Accessibility Issue',
	inconclusive: 'Manual Review Required',
	best_practice: 'Accessibility Recommendation',
	informational: 'Accessibility Recommendation'
});
export const SPEC_SEVERITY_LABELS = Object.freeze({
	critical: 'Critical',
	high: 'Serious',
	medium: 'Moderate',
	low: 'Minor'
});
/** 'Unsupported or Not Tested' is not a classification of a finding — it is
 * the label for checks that could not run; scan-level reasons carry it. */
export const SPEC_NOT_TESTED_LABEL = 'Unsupported or Not Tested';

/** Display alias for a classification value (spec vocabulary, display only). */
export function specClassificationLabel(classification) {
	return SPEC_CLASSIFICATION_LABELS[classification] ?? classification;
}

/** Display alias for a severity value (spec vocabulary, display only). */
export function specSeverityLabel(severity) {
	return SPEC_SEVERITY_LABELS[severity] ?? (severity === 'informational' ? 'Informational' : severity);
}

/** Attaches spec-label aliases to a finding's data block (display only). */
export function withSpecLabels(finding) {
	if (!finding || typeof finding !== 'object') return finding;
	const data = finding.data ? { ...finding.data } : {};
	data.specClassification = specClassificationLabel(finding.classification);
	data.specSeverity = specSeverityLabel(finding.severity);
	return { ...finding, data };
}

/**
 * @param {object} input from the engine: scanId, url, stepId, runId,
 *   projectId, checks (name → {status, issues}), findings (classified),
 *   evidence, treeCounts, domRecordCount, signature, durationMs, failed?
 */
export function buildAuditReport(input = {}) {
	const findings = input.findings ?? [];
	const failed = input.failed;

	const byClassification = Object.fromEntries(CLASSES.map(c => [c, 0]));
	const bySeverity = Object.fromEntries(SEVERITIES.map(s => [s, 0]));
	const byWcag = new Map();     // 'version:sc' → count
	const bySource = new Map();  // source → count
	const unmappedWcagCount = findings.filter(f => (f.wcag ?? []).length === 0).length;
	const unmappedElementCount = findings.filter(f => !f.elementMapping?.element).length;

	for (const finding of findings) {
		if (byClassification[finding.classification] !== undefined) byClassification[finding.classification]++;
		else byClassification.inconclusive++;
		if (bySeverity[finding.severity] !== undefined) bySeverity[finding.severity]++;
		for (const c of finding.wcag ?? []) {
			const key = `${c.version}:${c.sc}`;
			byWcag.set(key, (byWcag.get(key) ?? 0) + 1);
		}
		for (const source of finding.data?.sources ?? []) {
			bySource.set(source, (bySource.get(source) ?? 0) + 1);
		}
	}

	const checkStatuses = Object.values(input.checks ?? {});
	const scanStatus = failed
		? 'failed'
		: checkStatuses.some(c => c.status === 'failed') ? 'failed'
			: checkStatuses.some(c => c.status === 'partially-completed') ? 'partially-completed'
				: checkStatuses.some(c => c.status === 'completed') ? 'completed' : 'skipped';

	const reasons = failed ? [failed]
		: checkStatuses.filter(c => c.status === 'partially-completed' || c.status === 'failed' || c.status === 'skipped')
			.flatMap(c => (c.issues ?? []).map(i => `${c.status}: ${String(i.reason ?? i.check).slice(0, 140)}`));

	return {
		scanId: input.scanId,
		runId: input.runId ?? '',
		projectId: input.projectId ?? '',
		url: input.url ?? '',
		stepId: input.stepId ?? null,
		timestamp: new Date().toISOString(),
		durationMs: input.durationMs ?? 0,
		status: scanStatus,
		reasons: reasons.length ? reasons.slice(0, 20) : undefined,

		// --- element counts ---
		counts: {
			axTreeNodes: input.treeCounts?.normalizedNodes ?? 0,
			ariaSnapshotNodes: input.treeCounts?.snapshotNodes ?? 0,
			domRecords: input.domRecordCount ?? 0,
			findings: findings.length
		},

		// --- violation counts by class and severity ---
		violations: {
			byClassification: byClassification,
			bySeverity: bySeverity,
			verifiedViolations: byClassification.verified_violation,
			potentialViolations: byClassification.potential_violation,
			// Phase 07.A: spec-vocabulary display counts (aliases of the above).
			bySpecClassification: Object.fromEntries(Object.entries(byClassification).map(([c, n]) => [specClassificationLabel(c), (Object.fromEntries(Object.entries(byClassification).map(([c2, n2]) => [specClassificationLabel(c2), n2])))[specClassificationLabel(c)] ?? n])),
			bySpecSeverity: Object.fromEntries(SEVERITIES.map(s => [specSeverityLabel(s), bySeverity[s]]))
		},

		// --- WCAG criteria cited (with metadata; honest unknowns) ---
		wcagCriteria: [...byWcag.entries()]
			.sort((a, b) => b[1] - a[1])
			.map(([key, count]) => {
				const [version, sc] = key.split(':');
				// Metadata comes from the finding's own criterion tuples
				// (curated or axe-tag sourced); unknown fields stay null.
				const sample = findings.flatMap(f => f.wcag ?? []).find(c => c.version === version && c.sc === sc) ?? {};
				return { version, sc, count, title: sample.title ?? null, level: sample.level ?? null, principle: typeof sample.principle === 'number' ? PRINCIPLE_NAMES[sample.principle] ?? null : sample.principle ?? null };
			}),
		findingsWithoutWcagMapping: unmappedWcagCount,

		// --- detection sources ---
		detectionSources: [...bySource.entries()].sort((a, b) => b[1] - a[1]).map(([source, count]) => ({ source, count })),
		findingsWithoutElementMapping: unmappedElementCount,

		// --- per-finding detail (ids + the fields a report consumer needs;
		//     full payloads live on the findings array itself) ---
		// Phase 07.A: each detail row also carries the spec-vocabulary display
		// aliases (specClassification / specSeverity) — internal values stay.
		findingDetails: findings.map(f => ({
			id: f.id,
			rule: f.rule,
			title: f.title,
			classification: f.classification,
			specClassification: specClassificationLabel(f.classification),
			severity: f.severity,
			specSeverity: specSeverityLabel(f.severity),
			severityReason: f.severityReason ?? null,
			wcag: (f.wcag ?? []).map(c => `${c.version} ${c.sc}`),
			sources: f.data?.sources ?? [],
			occurrences: f.data?.occurrences ?? 1,
			element: f.elementMapping?.element ?? null,
			mappingStatus: f.mappingStatus ?? 'unmapped',
			evidence: f.evidence,
			url: f.url
		})).sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity)),

		signature: input.signature ?? null,
		disclaimer: NO_CONFORMANCE_CLAIM.disclaimer
	};
}
