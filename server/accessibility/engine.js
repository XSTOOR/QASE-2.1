/**
 * Accessibility analysis engine (DOM Intelligence Phase 6, #22035;
 * unified full-engine, a11y plan Phase 2 #25108 + Phase 3 #25116).
 *
 * The bridge runs the FULL QA accessibility engine
 * (server/qa/accessibility — the 12-step scan: DOM inventory, static
 * record checks, native contrast, dialog semantics, axe injection,
 * keyboard walk + traps, focus indicators + modal containment, CDP AX
 * tree join, WCAG mapping, dedupe, classification) instead of the
 * Phase-6 light harvest. The COMMIT CONTRACT is unchanged: runStore
 * commit type 'accessibility-analysis' with the same payload shape
 * (a11yVersion, axeVersion, status, url, summary{violations, incomplete,
 * passes, custom, findings}, criteria, capabilities, findings[]) and the
 * same status vocabulary ('completed' / 'partially completed' / 'failed'
 * / 'skipped'). Never throws; statuses honest; degradation recorded in
 * report.capabilities.
 *
 * Phase 3 (#25116) additions, mirroring the QA executor path
 * (server/qa/executors.js EXECUTORS.accessibility):
 *   - persistScan: JSON audit record artifact ('a11y-bridge-<scanId>.json')
 *     through the artifactStore when the caller provides one, plus postgres
 *     qa_accessibility_scans rows when a repository with
 *     persistAccessibilityScan is provided.
 *   - Per-finding screenshots: one page-state shot per scan, capped by
 *     QASE_A11Y_MAX_FINDING_SHOTS (default 5, clamp 0–25), stamped into
 *     every finding's data.screenshotArtifactId — the same evidence pair
 *     the executor path produces (page state + element selectors).
 *   - Candidate routing: the scan's candidates are wrapped through
 *     qa/findings.js candidate() EXACTLY as the executor does, exposed on
 *     the returned report as report.candidates so SQA/Founder engines can
 *     publish them through their finding-commit seams. The candidate()
 *     wrap is required: without it mergeCandidates would collapse every
 *     a11y finding into one row (a11y fingerprints ride data.key with
 *     ignoreSelector, keyed by the engine's own a11y fingerprint).
 */
import { createAccessibilityEngine } from '../qa/accessibility/engine.js';
import { A11Y_VERSION, A11Y_STATUS } from './status.js';

export const DEFAULT_A11Y_OPTIONS = Object.freeze({
	// Same default + clamp as the QA executor path (executors.js).
	maxFindingShotsDefault: 5,
	maxFindingShotsClamp: 25,
});

/** Full-engine scan status → bridge status vocabulary (hyphen → space). */
function bridgeStatusOf(scan) {
	if (!scan) return A11Y_STATUS.SKIPPED;
	const raw = scan.status;
	if (raw === 'partially-completed') return A11Y_STATUS.PARTIAL;
	if (raw === 'failed' || raw === 'skipped' || raw === 'completed') return raw;
	return A11Y_STATUS.PARTIAL;
}

/** Bridge summary from the full engine's audit report counts. */
function bridgeSummaryOf(scan) {
	const counts = scan?.report?.violations ?? {};
	const summary = { violations: 0, incomplete: 0, passes: 0, custom: 0, findings: 0 };
	if (scan?.report?.counts?.findings) summary.findings = scan.report.counts.findings;
	summary.violations = (counts.verifiedViolations ?? 0) + (counts.potentialViolations ?? 0);
	summary.incomplete = (counts.byClassification?.inconclusive ?? 0);
	// Honest zero-when-unknown: the full engine reports no pass counts
	// (no conformance claims — see report.js), so 'passes' stays 0 unless
	// a future engine version provides it.
	summary.custom = (scan?.report?.detectionSources ?? []).filter(s => /custom/i.test(String(s.source))).reduce((n, s) => n + (s.count ?? 0), 0);
	return summary;
}

/** Bridge criteria map ({'4.1.2': n}) from the full report's wcagCriteria. */
function bridgeCriteriaOf(scan) {
	const out = {};
	for (const c of scan?.report?.wcagCriteria ?? []) out[String(c.sc)] = (out[String(c.sc)] ?? 0) + (c.count ?? 0);
	return out;
}

export async function runAccessibilityAnalysis({ session, runStore, page, env = process.env, signal, artifactStore = null, repository = null, options = {} } = {}) {
	const url = typeof page?.url === 'function' ? page.url() : session?.targetUrl ?? null;
	// Bridge-shaped report on the RETURN value (call sites: sqa/founder/qa
	// engines + domIntel.phaseCompleted('accessibility', …) read status,
	// findings, summary, url). Same shape as the Phase-6 engine produced,
	// plus report.candidates (Phase 3).
	const report = {
		version: A11Y_VERSION,
		url,
		status: A11Y_STATUS.COMPLETED,
		startedAt: Date.now(),
		completedAt: null,
		axeVersion: null,
		capabilities: {},
		summary: { violations: 0, incomplete: 0, passes: 0, custom: 0, findings: 0 },
		records: [],
		findings: [],
		candidates: [],
	};

	try {
		if (signal?.aborted) { report.status = A11Y_STATUS.SKIPPED; return finalizeReport(report); }
		if (!page?.evaluate) {
			report.status = A11Y_STATUS.FAILED;
			report.error = 'page.evaluate unavailable — no page to analyze';
			await commitReport(runStore, session, report);
			return finalizeReport(report);
		}

		// Per-finding screenshot budget — same default + clamp as the QA
		// executor path (executors.js). QASE_A11Y_MAX_FINDING_SHOTS.
		const shotsRaw = Number(env?.QASE_A11Y_MAX_FINDING_SHOTS ?? DEFAULT_A11Y_OPTIONS.maxFindingShotsDefault);
		const maxFindingShots = Math.max(0, Math.min(DEFAULT_A11Y_OPTIONS.maxFindingShotsClamp, Number.isFinite(shotsRaw) ? shotsRaw : DEFAULT_A11Y_OPTIONS.maxFindingShotsDefault));

		// persistScan: the executor's JSON audit record path, adapted to the
		// bridge (document artifact through the run's artifactStore). The
		// bridge label stays honest about which path produced the record.
		// NOTE: artifactStore.save may be sync (local store returns a plain
		// object) OR async (postgres) — wrap in Promise.resolve before any
		// .catch so a sync store does not throw (review WARN 1, #25116).
		const saveArtifact = async (payload) => {
			try {
				return await Promise.resolve(artifactStore.save(session, payload));
			} catch { return null; }
		};
		const persistScan = artifactStore && typeof artifactStore.save === 'function' && !page.isClosed?.()
			? async scan => {
				const name = `a11y-bridge-${String(scan.scanId ?? 'scan').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 60)}.json`;
				const saved = await saveArtifact({
					type: 'document',
					fileName: name,
					bytes: Buffer.from(JSON.stringify(scan.report ?? scan, null, 2), 'utf8'),
					label: `Accessibility audit (bridge) ${scan.scanId ?? ''} on ${safePath(scan.url)}: ${scan.status ?? 'unknown'}`,
				});
				return saved?.artifactId ?? null;
			}
			: null;

		const engine = createAccessibilityEngine({
			// Scan identity: associate with the run that produced it.
			projectId: session?.drytisIntegration?.project?.id ?? '',
			runId: session?.id ?? '',
			env,
			persistScan,
		});

		const scan = await engine.scan(page, { url });

		report.status = bridgeStatusOf(scan);
		report.axeVersion = scan?.axeVersion ?? null;
		report.summary = bridgeSummaryOf(scan);
		report.criteria = bridgeCriteriaOf(scan);
		// Phase 4 (#25127): scan identity + timing on the report — the session
		// stash and the committed activity payload project these (publicA11yScan
		// + the Phase 5 report section read scanId/status/durationMs/ruleTags).
		// Re-applied after a5366f7 (the Phase 4 report-object fields were lost
		// in the teammate's branch commit). Nulls stay null — nothing invented.
		report.scanId = scan?.scanId ?? null;
		report.durationMs = scan?.durationMs ?? 0;
		report.stepId = scan?.stepId ?? 'bridge-cycle';
		report.ruleTags = scan?.ruleTags ?? [];
		report.timestamp = scan?.report?.timestamp ?? new Date().toISOString();
		if (persistScan) report.auditArtifactId = await persistScanForReport(scan, persistScan).catch(() => null) ?? null;

		// Per-finding screenshots (executor parity): one page-state shot per
		// scan, stamped into every finding's data.screenshotArtifactId. The
		// shot shows the page as scanned; element selectors in the audit
		// record are the element-scoped half of the evidence pair.
		let scanShotArtifactId = null;
		const scanFindings = scan?.findings ?? [];
		if (maxFindingShots > 0 && scanFindings.length > 0 && artifactStore?.save && !page.isClosed?.()) {
			const shotBytes = await page.screenshot({ type: 'jpeg', quality: 60 }).catch(() => undefined);
			if (shotBytes) {
				const saved = await saveArtifact({
					type: 'screenshot',
					fileName: 'evidence.jpg',
					bytes: shotBytes,
					label: `Accessibility scan (bridge) ${scan?.scanId ?? ''} on ${safePath(url)}: ${scanFindings.length} finding(s) page state`,
				});
				if (saved?.artifactId) {
					scanShotArtifactId = saved.artifactId;
					for (const finding of scanFindings) {
						if (finding?.data) finding.data.screenshotArtifactId = scanShotArtifactId;
					}
				}
			}
		}
		if (scanFindings.length > 0 && !scanShotArtifactId) {
			report.screenshotNote = `${scanFindings.length} finding(s) without a per-finding screenshot (cap ${maxFindingShots} reached, capture failed or no artifact store) — element selectors and DOM evidence remain in the audit record.`;
		}

		// Phase 07.B parity: postgres persistence (migration 053). Degrades to
		// an honest note — the scan still counts, it is just not stored.
		if (repository?.persistAccessibilityScan && session?.id) {
			try {
				const persisted = await repository.persistAccessibilityScan({
					runId: session.id,
					payload: {
						scanId: scan?.scanId,
						url,
						stepId: 'bridge-cycle',
						scanStatus: scan?.status,
						axeVersion: scan?.axeVersion ?? null,
						ruleTags: scan?.ruleTags ?? [],
						counts: scan?.report?.counts ?? {},
						reasons: scan?.report?.reasons ?? [],
						durationMs: scan?.durationMs ?? 0,
						timestamp: scan?.report?.timestamp ?? new Date().toISOString(),
						findings: scanFindings,
						report: scan?.report ?? null,
					},
				});
				report.postgresScan = persisted?.inserted === 0
					? { inserted: false, reason: 'duplicate scanId — no second row' }
					: { inserted: Boolean(persisted?.inserted) };
			} catch (persistError) {
				report.postgresScan = { inserted: false, reason: String(persistError?.message ?? persistError).slice(0, 160) };
			}
		}

		// Capabilities: per-check status map, honestly derived from the scan
		// (Phase-6 shape was {customChecks, axe, focusProbe}; the unified
		// shape lists each full-engine check with its status+reason).
		for (const [name, check] of Object.entries(scan?.checks ?? {})) {
			report.capabilities[name] = check?.status ?? 'unknown';
			if (check?.issues?.length) {
				const reasons = check.issues.slice(0, 2).map(i => String(i?.reason ?? i?.check ?? '')).filter(Boolean).slice(0, 2);
				if (reasons.length) report.capabilities[name] = `${check.status}: ${reasons.join('; ').slice(0, 140)}`;
			}
		}
		if (scan?.reason) report.reasons = [String(scan.reason).slice(0, 200)];

		// Candidate routing (Phase 3): the executor's exact wrap. candidate()
		// normalizes + computes the QA fingerprint (keyed on data.key = the
		// engine's a11y fingerprint, selector excluded via ignoreSelector) —
		// the same dedupe semantics as the QA path, so bridge candidates and
		// executor candidates for the same defect are identical keys.
		const { candidate } = await import('../qa/findings.js');
		report.candidates = (scan?.candidates ?? []).map(item => candidate(item));

		// Bridge-shaped findings: the full engine's findings are richer, but
		// the commit row keeps the Phase-6 compact projection (fingerprint,
		// title, severity, selector, url, rule, criteria, screenshot ids).
		report.findings = scanFindings.map(f => ({
			fingerprint: f?.id ?? f?.data?.a11yFingerprint ?? null,
			title: f?.title ?? f?.rule ?? 'accessibility finding',
			severity: f?.severity ?? 'medium',
			selector: f?.element?.cssSelector ?? undefined,
			url: f?.url ?? url,
			data: { rule: f?.rule, criteria: (f?.wcag ?? []).map(c => `${c.version} ${c.sc}`), classification: f?.classification },
			screenshotArtifactId: f?.data?.screenshotArtifactId ?? null,
		}));

		await commitReport(runStore, session, report);
		return finalizeReport(report);
	} catch (error) {
		report.status = A11Y_STATUS.FAILED;
		report.error = String(error?.message ?? error).slice(0, 300);
		try { await commitReport(runStore, session, report); } catch { /* honest failure recorded */ }
		return finalizeReport(report);
	}
}

async function persistScanForReport(scan, persistScan) {
	// The engine already invoked persistScan once (during scan()). Its return
	// value IS the artifact id — re-run it would duplicate the artifact, so we
	// surface what the scan itself recorded instead (Phase 3 #25116: was
	// unconditionally null — dead code; now honest: null only when the engine
	// path stored nothing / failed, which the auditArtifactId field reflects).
	try {
		const artifactId = scan?.report?.auditArtifactId ?? scan?.auditArtifactId ?? null;
		if (artifactId) return artifactId;
		return persistScan ? (await persistScan(scan)) ?? null : null;
	} catch {
		return null;
	}
}

function safePath(url) {
	try { return new URL(String(url ?? '')).pathname || '/'; } catch { return String(url ?? '').slice(0, 80); }
}

function finalizeReport(report) {
	report.completedAt = Date.now();
	return report;
}

async function commitReport(runStore, session, report) {
	if (!runStore?.commit) return;
	try {
		await runStore.commit(session, 'accessibility-analysis', {
			a11yVersion: A11Y_VERSION,
			// Phase 4 (#25127): scan identity + timing on the committed
			// activity payload — the local-mode a11y-analysis route projects
			// these through publicA11yScan (scanId, status, durationMs,
			// ruleTags, timestamp). Nulls stay null.
			scanId: report.scanId ?? null,
			durationMs: report.durationMs ?? 0,
			ruleTags: Array.isArray(report.ruleTags) ? report.ruleTags : [],
			timestamp: new Date(report.completedAt ?? Date.now()).toISOString(),
			// Round-2 residual WARN fix: the partial-scan reason line the
			// report section renders (and publicA11yScan projects).
			reasons: Array.isArray(report.reasons) ? report.reasons.slice(0, 5).map(r => String(r ?? '').slice(0, 200)).filter(Boolean) : [],
			axeVersion: report.axeVersion,
			status: report.status,
			url: report.url,
			summary: report.summary,
			criteria: report.criteria ?? {},
			capabilities: report.capabilities,
			findings: report.findings?.map(({ fingerprint, title, severity, selector, url, data, screenshotArtifactId }) => ({ fingerprint, title, severity, selector, url, rule: data?.rule, criteria: data?.criteria, screenshotArtifactId: screenshotArtifactId ?? null })),
		});
		// Phase 3 (#25116): dead-key fix — domIntelligence/bugDetection.js
		// latestCommitted(session, 'accessibilityAnalysis') reads this session
		// key, but nothing ever wrote it (the bridge only committed the
		// 'accessibility-analysis' activity). Keep the latest committed report
		// on the session so the a11y-engine channel is live. Additive and
		// bounded: last report only.
		//
		// WARN-2 fix (review #25116): the findings stored here are the
		// CANDIDATE rows (QA candidate shape with data.key = the engine's a11y
		// fingerprint + ignoreSelector), NOT the compact projection above —
		// the compact shape has no data.key, so the spine's mergeCandidates
		// would hash it by title and DOUBLE-COUNT every defect next to the
		// a11y-bridge channel's rows for the same scan. Storing candidates
		// means both channels carry the identical merge key and collapse to
		// one row per defect. Callers reading the compact projection use the
		// committed activity payload, not this session key.
		if (session && typeof session === 'object' && Array.isArray(report.candidates)) {
			// Phase 4 (#25127, review fix): scan identity + timing ALSO on the
			// session stash — the local-mode a11y-analysis route reads this
			// fallback when the run has no persisted activity rows, and
			// publicA11yScan projects scanId/durationMs/timestamp/ruleTags
			// from the scan record. Re-applied after a5366f7; also consumed by
			// the Phase 5 report section (reportSection.js).
			session.accessibilityAnalysis = {
				scanId: report.scanId ?? null,
				durationMs: report.durationMs ?? 0,
				ruleTags: Array.isArray(report.ruleTags) ? report.ruleTags : [],
				timestamp: new Date(report.completedAt ?? Date.now()).toISOString(),
				reasons: Array.isArray(report.reasons) ? report.reasons.slice(0, 5).map(r => String(r ?? '').slice(0, 200)).filter(Boolean) : [],
				status: report.status,
				url: report.url,
				summary: report.summary,
				findings: report.candidates,
				ts: Date.now()
			};
		}
	} catch { /* best-effort persistence */ }
}

export { A11Y_VERSION, A11Y_STATUS };
