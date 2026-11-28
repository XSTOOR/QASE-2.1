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
			potentialViolations: byClassification.potential_violation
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
		findingDetails: findings.map(f => ({
			id: f.id,
			rule: f.rule,
			title: f.title,
			classification: f.classification,
			severity: f.severity,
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
