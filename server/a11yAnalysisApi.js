/**
 * Accessibility Analysis Engine (Phase 07.D): read-only REST surface for
 * accessibility scans, scoped per QA run — the same pattern and
 * session-scoping contract as the Phase 06 layout-analysis routes.
 *
 * Routes (all under /api/sessions/:id, owner-gated via requireSession):
 *   GET /api/sessions/:id/a11y-analysis — the run's accessibility scans:
 *        scan meta (id, url, step, status, axe version, tags, counts,
 *        comparison, reasons, duration) + findings detail (rule,
 *        classification, severity, WCAG, element, evidence, remediation,
 *        screenshot artifact). Postgres mode reads the migration-053 tables
 *        through the repository; local mode surfaces what the run actually
 *        stored in its activity stream / committed report — nothing
 *        fabricated.
 *
 * Honest-reporting rules:
 *   - every finding keeps its classification + severity verbatim (spec
 *     labels are display-only aliases applied in the UI, never here)
 *   - NO_CONFORMANCE_CLAIM: the route surfaces scans, never a WCAG
 *     conformance verdict
 *   - findings without screenshots say so (no screenshot field), findings
 *     from capped runs keep their selectors/DOM evidence
 */
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 200;

function boundedLimit(raw) {
	const number = Number(raw);
	if (!Number.isFinite(number) || number <= 0) return DEFAULT_LIMIT;
	return Math.min(MAX_LIMIT, Math.floor(number));
}

/**
 * Local-mode extraction: a11y scan records from the session's activity
 * stream. The executor persists each scan as a JSON artifact
 * (a11y-<step>-<scanId>.json) and (postgres) qa_accessibility_scans rows;
 * local runs surface the audit records stored on the run.
 *
 * Phase 4 (#25127): TWO real local-mode sources previously unread:
 *   1. Committed 'accessibility-analysis' activities — the accessibility
 *      bridge (SQA/Founder/QA-bridge mode) commits one per scan via
 *      runStore.commit(session, 'accessibility-analysis', {scanId, status,
 *      url, summary, findings, ...}). The store flattens payload fields
 *      inline onto the activity record.
 *   2. session.a11yAnalysis / session.accessibilityAnalysis keys — the
 *      bridge also stashes the latest report on the session (Phase 3 wrote
 *      accessibilityAnalysis with candidate-shaped findings; both keys are
 *      read defensively, array or object).
 * The legacy 'a11y-analysis' activity branch is kept as a defensive reader
 * for any store that writes it. No rows are fabricated: a run with no a11y
 * records returns [].
 *
 * REAL local-mode sources (in write order):
 *   1. session.a11yScans — the QA executor hook's stash (qa/engine.js
 *      onA11yScan). The local store's commit() never appends activities, so
 *      this session key is where executor scans actually live.
 *   2. session.accessibilityAnalysis — the bridge's latest report stash
 *      (Phase 3/#25116, extended with scan identity in #25127).
 */
function a11yScansFromSession(session) {
	// exported for tests (#25127) — internal helper contract
	const scans = [];
	const sources = [
		...(Array.isArray(session?.activities) ? session.activities : []),
	];
	for (const activity of sources) {
		if (activity?.type === 'a11y-analysis' && activity?.payload) {
			scans.push(activity.payload);
		} else if (activity?.type === 'a11y-analysis') {
			const { type, id, runId, ...payload } = activity ?? {};
			if (payload.scanId || payload.report) scans.push(payload);
		}
	}
	// Phase 4 (#25127): the accessibility bridge's committed scan payloads.
	// Inline (store-flattened) or wrapped (activity.inspection), newest last.
	for (const activity of sources) {
		if (activity?.type !== 'accessibility-analysis') continue;
		const payload = activity?.payload ?? (() => {
			const { type, id, runId, ts, ...rest } = activity ?? {};
			return rest;
		})();
		// Dedupe by scanId: the commit fires once per bridge scan, but a
		// store that replays both shapes would surface the scan twice.
		const scanId = payload?.scanId ?? null;
		if (scanId && scans.some(scan => scan?.scanId === scanId)) continue;
		if (payload?.status || payload?.findings || payload?.report) scans.push(payload);
	}
	// Phase 4 (#25127, review fix): the executor-stash path — the real local
	// store contract. qa/engine.js's onA11yScan hook writes session.a11yScans
	// (bounded, newest last) because the local store's commit() broadcasts on
	// the run bus but never appends session.activities. This is the path QA
	// executor scans actually reach the route through.
	if (Array.isArray(session?.a11yScans)) {
		for (const scan of session.a11yScans) {
			if (!scan || typeof scan !== 'object') continue;
			const scanId = scan.scanId ?? null;
			if (scanId && scans.some(existing => existing?.scanId === scanId)) continue;
			if (scan.scanStatus || scan.findings || scan.url) scans.push(scan);
		}
	}
	// Session-key fallbacks (latest report, bridge-stashed). Rows WITH a
	// scanId are definitive bridge reports: additive with the executor
	// stash, deduped by scanId (Phase 7 #25221 — a QA session can carry the
	// bridge commit alongside executor scans; dropping it was a merge gap).
	// Anonymous (scanId-less) partials are only surfaced when nothing with
	// a scanId exists, so they never masquerade as a scan row.
	const anonymousAllowed = !scans.length || !scans.some(scan => scan?.scanId);
	for (const key of ['a11yAnalysis', 'accessibilityAnalysis']) {
		const stored = session?.[key];
		if (!stored) continue;
		const rows = Array.isArray(stored) ? stored : [stored];
		for (const row of rows) {
			if (!row || typeof row !== 'object') continue;
			if (row?.scanId) {
				if (scans.some(scan => scan?.scanId === row.scanId)) continue;
				if (row?.status || row?.findings || row?.report) scans.push(row);
			} else if (anonymousAllowed) {
				if (row?.status || row?.findings || row?.report) {
					scans.push({ ...row, scanId: null });
				}
			}
		}
	}
	return scans;
}

export { a11yScansFromSession };

export function createA11yAnalysisRoutes({ services, repository = null, onError }) {
	return (app) => {
		/** Owner-scoped session lookup — same contract as every run route. */
		async function requireSession(request, response) {
			const session = await services.runs.get(request.params.id);
			if (!session) {
				response.status(404).json({ error: 'No such session.' });
				return undefined;
			}
			return session;
		}

		app.get('/api/sessions/:id/a11y-analysis', async (request, response) => {
			try {
				const session = await requireSession(request, response);
				if (!session) return;
				const limit = boundedLimit(request.query?.limit);
				let scans = [];
				if (repository?.listAccessibilityScans) {
					// Postgres mode (migration 053): scan rows + finding rows.
					const rows = await repository.listAccessibilityScans({ runId: session.id, limit });
					const findingRows = await repository.listAccessibilityFindings({ runId: session.id, limit: limit * 5 }).catch(() => []);
					const byScan = new Map();
					for (const row of rows) byScan.set(row.scanId, { ...row, findings: [] });
					for (const finding of (findingRows ?? [])) {
						const scan = byScan.get(finding.scanId);
						if (scan) scan.findings.push(finding);
					}
					scans = [...byScan.values()];
				} else {
					scans = a11yScansFromSession(session);
				}
				scans = Array.isArray(scans) ? scans.slice(0, limit) : [];
				response.set('Cache-Control', 'no-store').json({
					scans: scans.map(scan => publicA11yScan(scan)).filter(Boolean),
				});
			} catch (error) {
				onError(request, response, error);
			}
		});
	};
}

/** Projects a stored scan + findings to their public, UI-safe fields. */
function publicA11yScan(scan) {
	if (!scan || typeof scan !== 'object') return null;
	const findings = Array.isArray(scan.findings) ? scan.findings.slice(0, 200).map(publicA11yFinding).filter(Boolean) : [];
	return {
		scanId: scan.scanId ?? scan.id ?? null,
		pageUrl: scan.pageUrl ?? scan.url ?? null,
		testStep: scan.testStep ?? scan.stepId ?? null,
		scanStatus: scan.scanStatus ?? scan.status ?? null,
		axeVersion: scan.axeVersion ?? null,
		ruleTags: Array.isArray(scan.ruleTags) ? scan.ruleTags : [],
		counts: scan.counts ?? {},
		comparison: scan.comparison ?? {},
		reasons: Array.isArray(scan.reasons) ? scan.reasons.slice(0, 20) : [],
		durationMs: scan.durationMs ?? 0,
		scannedAt: scan.scannedAt ?? scan.timestamp ?? null,
		findings,
		// Local-mode payload carries the full audit report; keep the summary
		// only (violations counts + disclaimer) — the route is read-only.
		summary: scan.report?.violations ?? null,
		noConformanceClaim: true,
	};
}

function publicA11yFinding(finding) {
	if (!finding || typeof finding !== 'object') return null;
	const wcag = Array.isArray(finding.wcag) ? finding.wcag.map(c => ({
		version: c.version ?? null, sc: c.sc ?? null, level: c.level ?? null, title: c.title ?? null,
	})) : [];
	return {
		findingId: finding.findingId ?? finding.id ?? null,
		rule: finding.rule ?? finding.data?.ruleId ?? null,
		classification: finding.classification ?? 'inconclusive',
		severity: finding.severity ?? 'medium',
		severityReason: finding.severityReason ?? null,
		wcag,
		detectionSources: Array.isArray(finding.detectionSources) ? finding.detectionSources
			: (Array.isArray(finding.data?.sources) ? finding.data.sources : []),
		element: finding.element ? {
			tag: finding.element.tag ?? finding.htmlTag ?? null,
			role: finding.element.role ?? finding.accessibleRole ?? null,
			accessibleName: finding.element.accessibleName ?? finding.accessibleName ?? null,
			selector: finding.element.cssSelector ?? finding.selector ?? null,
			fingerprint: finding.element.domFingerprint ?? finding.elementFingerprint ?? null,
		} : {
			tag: finding.htmlTag ?? null,
			role: finding.accessibleRole ?? null,
			accessibleName: finding.accessibleName ?? null,
			selector: finding.selector ?? null,
			fingerprint: finding.elementFingerprint ?? null,
		},
		evidence: finding.evidence?.evidence ?? finding.evidence ?? null,
		title: finding.evidence?.title ?? finding.title ?? null,
		actual: finding.evidence?.actual ?? finding.actual ?? null,
		expected: finding.evidence?.expected ?? finding.expected ?? null,
		remediation: finding.remediation ?? finding.fix ?? null,
		screenshotArtifactId: finding.screenshotArtifactId
			?? finding.evidence?.screenshotArtifactId
			?? finding.data?.screenshotArtifactId ?? null,
		comparisonStatus: finding.comparisonStatus ?? 'present',
	};
}
