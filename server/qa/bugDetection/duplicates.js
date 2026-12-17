/**
 * Phase 12 · 6-class duplicate labeling over the existing scoring (#22878).
 *
 * The SCORING stays in qa/dedupe.js (matchFinding/linkFinding) — this module
 * only translates a matchResult into the Phase 12 label taxonomy:
 *
 *   Exact Duplicate        score >= 0.95 (fingerprint equality)
 *   Likely Duplicate       score >= 0.80 (same-element family)
 *   Related Finding        0.60 – 0.72
 *   Similar Symptom        0.30 – <0.60 (templated text, different element —
 *                          the existing guard that never lets templated
 *                          symptoms reach duplicate level)
 *   Unique                 < 0.60 with no stored match at all
 *   Requires Manual Review 0.72 – 0.80 uncertainty band (never auto-merged)
 *
 * Labels are advisory for the review queue; they NEVER delete, overwrite,
 * or merge anything (qa/dedupe.js already guarantees append-only linking).
 */
import { matchFinding, linkFinding } from '../dedupe.js';

export const DUPLICATE_LABELS = Object.freeze(['Exact Duplicate', 'Likely Duplicate', 'Related Finding', 'Similar Symptom', 'Unique', 'Requires Manual Review']);

const THRESHOLDS = Object.freeze({ exact: 0.95, likely: 0.80, related: 0.72, relatedFloor: 0.60, symptomFloor: 0.30 });

/** Classify one match report (from qa/dedupe.js matchFinding) into a label. */
export function classifyDuplicate(matchResult) {
	const best = matchResult?.matches?.[0];
	const score = Number(best?.matchScore);
	if (!best || !Number.isFinite(score) || score < THRESHOLDS.symptomFloor) {
		// No stored row reached even the symptom floor, or degenerate input —
		// the candidate is Unique (matchFinding only lists rows that matched
		// at all, so this is mostly the 'new' status path).
		return 'Unique';
	}
	if (score >= THRESHOLDS.exact) return 'Exact Duplicate';
	if (score >= THRESHOLDS.likely) return 'Likely Duplicate';
	if (score >= THRESHOLDS.related) {
		// 0.72–0.80 is the uncertainty band → manual review, never auto-merge.
		return 'Requires Manual Review';
	}
	if (score >= THRESHOLDS.relatedFloor) return 'Related Finding';
	return 'Similar Symptom';
}

/** Which review queue action a label implies (advisory only). */
export const RECOMMENDED_ACTION = Object.freeze({
	'Exact Duplicate': 'Skip creating a new record; append the occurrence to the existing finding/bug (never delete).',
	'Likely Duplicate': 'Keep the finding, mark for human review; do not merge automatically.',
	'Related Finding': 'Keep separate and linked; same cluster, likely distinct defect or shared root cause.',
	'Similar Symptom': 'Keep separate; templated symptom on a different element/page is not a duplicate.',
	'Unique': 'Normal processing — no existing record matches.',
	'Requires Manual Review': 'Uncertain overlap band (0.72–0.80); a human decides whether it is a duplicate.',
});

/**
 * Run duplicate detection (existing machinery) AND return the 6-class label
 * with the existing reference, similarity, matched attributes, differences,
 * and recommended action. Reporting only — no mutation of stored records.
 */
export function detectDuplicates({ finding, existingFindings = [], existingBugs = [], limit = 50 } = {}) {
	const matchResult = matchFinding(finding, { findings: existingFindings, bugs: existingBugs, limit });
	const label = classifyDuplicate(matchResult);
	const best = matchResult?.matches?.[0] ?? null;
	const report = {
		label,
		status: matchResult?.status ?? 'new',
		recommendedAction: RECOMMENDED_ACTION[label],
		matches: (matchResult?.matches ?? []).slice(0, 5).map(match => {
			const stored = match.kind === 'bug' ? existingBugs.find(b => (b.bugNumber ?? b.number) === match.bugNumber) : existingFindings.find(f => f.id === match.id);
			return {
				kind: match.kind,
				id: match.id ?? null,
				bugNumber: match.bugNumber ?? null,
				runId: match.runId ?? null,
				title: match.title,
				matchScore: match.matchScore,
				matchedAttributes: match.matchedOn,
				label: classifyDuplicate({ status: 'matched', matches: [match] }),
				differences: stored ? differencesVs(finding, stored) : [],
			};
		}),
	};
	if (!best) report.reason = 'No stored finding or bug matched this candidate.';
	return report;
}

function differencesVs(newFinding, stored) {
	const differences = [];
	if (pathOnly(newFinding?.url) && pathOnly(stored?.url) && pathOnly(newFinding.url) !== pathOnly(stored.url)) differences.push(`URL: ${pathOnly(newFinding.url)} vs ${pathOnly(stored.url)}`);
	if (String(newFinding?.selector ?? '') && String(stored?.selector ?? '') && String(newFinding.selector).toLowerCase() !== String(stored.selector).toLowerCase()) differences.push('Selector differs');
	if (String(newFinding?.category ?? '') !== String(stored?.category ?? '')) differences.push(`Category: ${newFinding?.category ?? 'none'} vs ${stored?.category ?? 'none'}`);
	if (String(newFinding?.severity ?? '') !== String(stored?.severity ?? '')) differences.push(`Severity: ${newFinding?.severity ?? 'none'} vs ${stored?.severity ?? 'none'}`);
	return differences.slice(0, 6);
}

function pathOnly(url) {
	try { return new URL(String(url)).pathname; } catch { return null; }
}

/**
 * Occurrence-keeping link for EXACT duplicates only (existing linkFinding —
 * append-only, never deletes the original). Returns the patch + occurrence
 * for the caller to persist; every other label gets { skipped: true, label }.
 */
export function linkExactDuplicate({ finding, existingFindings = [], existingBugs = [] } = {}) {
	const matchResult = matchFinding(finding, { findings: existingFindings, bugs: existingBugs });
	const label = classifyDuplicate(matchResult);
	if (label !== 'Exact Duplicate') return { skipped: true, label, reason: `Label '${label}' — auto-linking is reserved for Exact Duplicates.` };
	const best = matchResult.matches[0];
	const original = best.kind === 'bug'
		? existingBugs.find(b => (b.bugNumber ?? b.number) === best.bugNumber)
		: existingFindings.find(f => f.id === best.id);
	if (!original) return { skipped: true, label, reason: 'Original record not found in provided lists.' };
	const { occurrence, patch } = linkFinding(finding, original, best);
	return { skipped: false, label, occurrence, patch, originalId: original.id, originalKind: best.kind, bugNumber: best.bugNumber ?? null };
}
