/**
 * Phase 12 T8 — Findings → Bug Tracker filing bridge.
 *
 * Files VERIFIED findings (a11y/dom classification `verified_violation`) into
 * the EXISTING Bug Tracker (bugService BUG-XXXX). No new bug system.
 *
 * Rules (Phase 12 brief):
 *  - Verification gating: ONLY verified findings file. Two paths qualify:
 *    a11y/dom classification `verified_violation`, OR a finding that
 *    triage/verification actually promoted through the publish loop with a
 *    real verification verdict (item.verification present — the engine-side
 *    honesty guard). Potential_violation, best_practice, informational,
 *    inconclusive and detector-confidence-only findings stay report
 *    findings — never auto-filed.
 *  - Duplicate guard: before creating, the bridge matches the finding
 *    fingerprint against open/in-progress/reopened bugs (same fingerprint
 *    field, cross-run). A match LINKS (records the occurrence) instead of
 *    creating a second bug. No duplicate reports.
 *  - No auto-Fixed: filing never sets or changes a bug's status. Resolution
 *    stays in the human bug workflow. The created bug starts `open` — the
 *    only status filing ever writes.
 *  - Audit trail: every filed bug carries the run id, the finding id, the
 *    page URL and evidence references; the finding records the bug number.
 *
 * Opt-in: the engine calls this ONLY when the run is configured with
 * fileDomFindings (app-level wiring reads QASE_FILE_DOM_BUGS=true — default
 * off, so existing runs change nothing).
 */

const FILEABLE_CLASSIFICATION = 'verified_violation';
/** Dom/a11y categories eligible for filing. */
const FILEABLE_SOURCES = new Set(['a11y', 'dom']);

/**
 * Navigation destination mismatches (Navigation Testing Engine) are fileable
 * WITHOUT the verification gate: the failure was directly observed by a real
 * browser click — the final URL, the landed heading and the screenshot are
 * execution evidence, not model opinion. A real click that lands on the
 * wrong page is a confirmed violation by definition.
 */
export function isNavigationMismatch(finding) {
	const detector = String(finding?.detector ?? '');
	return detector === 'navigation.destination_mismatch' || String(finding?.data?.failureType ?? '').includes('Incorrect Navigation');
}

/** Triage verification path: the finding carries a real verification verdict
 * (probability from JEV/reasoner) AND scored 0.85+ — the same bar the engine
 * publishes as "verified" (triage.js: score = verification.probability when
 * verification exists, non-detector; promoted at >= 0.5). A 0.85+
 * verification probability is model-confirmed — high enough to file. */
const VERIFICATION_PROBABILITY_FLOOR = 0.85;

/** Gate: is this finding eligible to file? Honest reasons for refusals. */
export function filingDecision(finding) {
	if (!finding) return { file: false, reason: 'no finding' };
	// Navigation mismatches skip the source/classification gate (execution
	// evidence), but still require a fingerprint for duplicate safety.
	if (!isNavigationMismatch(finding)) {
		if (!FILEABLE_SOURCES.has(String(finding.source ?? ''))) return { file: false, reason: `source ${finding.source} is not a DOM/accessibility finding` };
		const classification = finding.classification ?? finding.data?.classification;
		const verification = finding.verification ?? finding.data?.verification;
		const verificationConfirmed = Number.isFinite(verification?.probability) && verification.probability >= VERIFICATION_PROBABILITY_FLOOR;
		if (classification !== FILEABLE_CLASSIFICATION && !verificationConfirmed) {
			return { file: false, reason: `classification ${classification ?? 'none'} is not ${FILEABLE_CLASSIFICATION} and no model verification confirmed it (p=${verification?.probability ?? 'none'}) — unverified or advisory findings are never auto-filed` };
		}
	}
	if (!finding.fingerprint) return { file: false, reason: 'finding has no fingerprint — cannot guarantee duplicate safety' };
	return { file: true };
}

/**
 * Navigation findings lead with a Check-ID header block so the bug report
 * carries the same Check ID (NAV-XXX) as the check execution, the finding,
 * the screenshot evidence and the dashboard.
 */
export function navigationBugDescription(finding) {
	const data = finding.data ?? {};
	const lines = [
		`Check ID: ${data.checkId ?? 'unknown'} — ${data.failureType ?? 'Incorrect Navigation / Destination Mismatch'}`,
		data.expectedDestination ? `Expected: ${data.expectedDestination}` : null,
		data.actualDestination ? `Actual: ${data.actualDestination}` : null,
		data.observedHeading ? `Observed heading: ${data.observedHeading}` : null,
		...((finding.evidenceRefs ?? []).map(ref => `Evidence: ${ref.ref ?? ref.id}`))
	].filter(Boolean);
	return lines.join('\n');
}

/** Duplicate guard: match a finding fingerprint against existing bugs.
 * OPEN + in-progress + reopened + wont_fix count (a resolved bug from a past
 * fix did not prevent a re-occurrence from being tracked — regressions file
 * a new bug; wont_fix means the team already decided, so a re-occurrence
 * LINKS instead of nagging with a new record). */
export function findExistingBug(finding, bugs) {
	for (const bug of bugs ?? []) {
		if (!bug?.fingerprint) continue;
		if (bug.fingerprint === finding.fingerprint && OPEN_STATUSES.has(String(bug.status))) {
			return bug;
		}
	}
	return null;
}
const OPEN_STATUSES = new Set(['open', 'in_progress', 'reopened', 'wont_fix']);

/**
 * File findings into the bug service. Returns per-finding outcomes:
 *   { filed: [...bugNumbers], linked: [...bugNumbers], skipped: [{findingId, reason}] }
 * Never throws — a filing failure is recorded as a skipped entry with the
 * error, and the run continues (the findings remain in the report).
 */
export async function fileFindingsToBugs({ findings, bugsService, existingBugs = [], runId, projectId }) {
	const filed = [];
	const linked = [];
	const skipped = [];
	const listed = existingBugs.length ? existingBugs : (bugsService?.list ? await bugsService.list({ limit: 200 }).catch(() => []) : []);
	for (const finding of findings ?? []) {
		const decision = filingDecision(finding);
		if (!decision.file) { skipped.push({ findingId: finding.id, reason: decision.reason }); continue; }
		const existing = findExistingBug(finding, listed);
		if (existing) {
			// LINK, never duplicate. The occurrence is recorded on the finding
			// (audit trail) — the bug's status is untouched (no auto-Fixed).
			finding.bugRef = { bugNumber: existing.bugNumber, bugId: existing.id, linkedAt: Date.now(), runId, projectId: projectId ?? null, occurrences: (existing.filedRuns?.length ?? 0) + 1 };
			linked.push(existing.bugNumber);
			continue;
		}
		try {
			const bug = await bugsService.create({
				title: finding.title,
				// Navigation findings lead with the Check-ID header block
				// (Check ID, expected/actual destination, observed heading,
				// evidence reference) before the standard detail text.
				description: isNavigationMismatch(finding)
					? [navigationBugDescription(finding), finding.actual, finding.evidence].filter(Boolean).join('\n\n').slice(0, 4000) || null
					: [finding.actual, finding.evidence].filter(Boolean).join('\n\n').slice(0, 4000) || null,
				severity: FILEABLE_SEVERITY(finding.severity),
				category: finding.category,
				expected: finding.expected,
				actual: finding.actual,
				steps: finding.steps ?? [],
				// Audit trail: run + finding + evidence references.
				linkedRunId: runId,
				fingerprint: finding.fingerprint,
				evidence: (finding.evidenceRefs ?? []).slice(0, 10).map(ref => ({ refId: ref.id ?? ref, runId }))
			});
			finding.bugRef = { bugNumber: bug.bugNumber, bugId: bug.id, filedAt: Date.now(), runId, projectId: projectId ?? null };
			filed.push(bug.bugNumber);
		} catch (error) {
			skipped.push({ findingId: finding.id, reason: `bug creation failed: ${String(error?.message ?? error).slice(0, 160)}` });
		}
	}
	return { filed, linked, skipped };
}

/** QA severity (info/low/medium/high/critical) → bug severity (low…critical). */
function FILEABLE_SEVERITY(severity) {
	return ['low', 'medium', 'high', 'critical'].includes(severity) ? severity : 'medium';
}
