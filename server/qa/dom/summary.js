/**
 * Phase 12 · T9/T10 — DOM Engine run summary.
 *
 * Aggregates the STORED dom-engine-audit records a run produced (the exact
 * records the executor persists as `dom-engine-*.json` artifacts) into one
 * bounded summary object. Counts are read from the records' own `metrics`
 * and `modules` — never recomputed, never averaged, never invented.
 *
 * HONESTY CONTRACT
 * - No audits → returns null (DOM Engine off, disabled or nothing persisted):
 *   callers omit the DOM section entirely — reports stay byte-identical.
 * - A page's module statuses are what the orchestrator recorded; failures and
 *   skips are listed, never hidden.
 */

/** Bounded per-page row. Every number comes from the audit record itself. */
function pageRow(entry) {
	const record = entry.record;
	return {
		url: record.url,
		scenarioId: record.scenarioId,
		status: record.status,
		moduleIds: record.moduleIds ?? [],
		modules: record.modules ?? {},
		reasons: Object.keys(record.reasons ?? {}).length ? record.reasons : undefined,
		metrics: record.metrics ?? {},
		durationMs: record.durationMs ?? undefined,
		artifactId: entry.artifactId ?? undefined
	};
}

/**
 * @param {Array<{record: object, artifactId?: string}>} audits the run's
 *   persisted dom-engine-audit records (record = parsed JSON body)
 * @param {string[]} [coverageReasons] honest reasons from coverage derivation
 * @param {string[]} [moduleIds] the module ids coverage derived for this run
 * @returns {object|null} null when nothing ran; else a bounded summary
 */
export function buildDomSummary({ audits = [], coverageReasons = [], moduleIds = [] } = {}) {
	if (!Array.isArray(audits) || audits.length === 0) return null;
	const rows = [];
	const seen = new Set();
	let statusCounts = {};
	const moduleStatusCounts = {};
	for (const entry of audits) {
		const record = entry?.record;
		if (!record || record.kind !== 'dom-engine-audit') continue;
		if (seen.has(record.scenarioId + '|' + record.url)) continue;
		seen.add(record.scenarioId + '|' + record.url);
		if (rows.length < 30) rows.push(pageRow(entry));
		statusCounts[record.status] = (statusCounts[record.status] ?? 0) + 1;
		for (const [id, status] of Object.entries(record.modules ?? {})) {
			const key = `${id}:${status}`;
			moduleStatusCounts[key] = (moduleStatusCounts[key] ?? 0) + 1;
		}
	}
	if (rows.length === 0) return null;
	const pages = rows.length;
	// Structure counts come from the snapshot module's own metrics — the real
	// numbers captureSnapshot reported at run time. Pages where the snapshot
	// module did not complete contribute 0 (their statuses are listed above).
	const snapshotMetrics = row => (row.metrics?.snapshot ?? {});
	const elements = rows.reduce((sum, row) => sum + (snapshotMetrics(row).elementCount ?? 0), 0);
	const interactive = rows.reduce((sum, row) => sum + (snapshotMetrics(row).interactiveCount ?? 0), 0);
	const forms = rows.reduce((sum, row) => sum + (snapshotMetrics(row).formCount ?? 0), 0);
	// Top tags across pages, bounded to 10, from real histograms only.
	const tagTotals = {};
	for (const row of rows) {
		for (const [tag, count] of Object.entries(snapshotMetrics(row).tagHistogram ?? {})) {
			tagTotals[tag] = (tagTotals[tag] ?? 0) + count;
		}
	}
	const topTags = Object.fromEntries(Object.entries(tagTotals).sort((a, b) => b[1] - a[1]).slice(0, 10));
	return {
		pages,
		statusCounts,
		moduleStatusCounts,
		moduleIds: moduleIds.length ? moduleIds : [...new Set(rows.flatMap(row => row.moduleIds))],
		...(coverageReasons.length ? { coverageReasons } : {}),
		structure: { elements, interactive, forms, topTags },
		rows
	};
}
