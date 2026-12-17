/**
 * Edge Phase 05 · comparison engine & element matching (ticket #24478).
 *
 * REUSE ONLY — the matcher itself is the shared engine
 * (server/dom/compare.js compareSnapshots: fingerprint 3-pass matching with
 * MATCH_CONFIDENCE, cross-document guard, content-hash zero-diff
 * short-circuit, ambiguous-never-forced; server/dom/fingerprint.js
 * fingerprintSnapshot: primary/secondary/hash with duplicateIds
 * degradation). This module NEVER re-implements matching.
 *
 * What it adds for the Edge track:
 *   - Pair validation for the Phase 05 comparison modes (baseline/current,
 *     previous/current, before/after, user-selected historical pairs) with
 *     honest status vocabulary COMPLETED / PARTIALLY_COMPLETED / FAILED /
 *     BLOCKED / NO_CHANGES_DETECTED.
 *   - Phase-label mapping layer (SCREAMING vocabulary) OVER the shared
 *     kebab-case change types — the underlying records are unchanged; the
 *     label is added as a separate field.
 *   - Removal honesty: an element recorded inaccessible/uninspected in a
 *     snapshot is NOT removed — matched elements that disappeared while the
 *     capture was partial carry an inaccessibility note instead.
 *   - DOM Difference Report via dom/diffReport.js buildDiffReport.
 *
 * NO_CHANGES_DETECTED is only ever produced when two valid, comparable
 * snapshots were successfully compared and produced zero changes — never
 * for skipped/failed comparisons.
 */
import { compareSnapshots, DEFAULT_COMPARE_THRESHOLDS, MATCH_CONFIDENCE } from '../dom/compare.js';
import { fingerprintSnapshot } from '../dom/fingerprint.js';
import { buildDiffReport } from '../dom/diffReport.js';

export const EDGE_SNAPSHOT_COMPARE_VERSION = '1.0.0';

/** Phase 05 §12 diff statuses. */
export const EDGE_DIFF_STATUS = Object.freeze({
	COMPLETED: 'COMPLETED',
	PARTIALLY_COMPLETED: 'PARTIALLY_COMPLETED',
	FAILED: 'FAILED',
	BLOCKED: 'BLOCKED',
	NO_CHANGES_DETECTED: 'NO_CHANGES_DETECTED',
});

/** Comparison modes (Phase 05 §5). */
export const EDGE_COMPARISON_MODES = Object.freeze([
	'baseline-current',
	'previous-current',
	'before-after-interaction',
	'before-after-navigation',
	'user-selected',
]);

/**
 * Shared kebab-case change type → Phase 05 SCREAMING label. Mapping only:
 * the shared record (changeType) stays the source of truth; the phase label
 * is added as `phaseChangeType` on the Edge change record.
 */
export const PHASE_CHANGE_LABELS = Object.freeze({
	'added': 'ELEMENT_ADDED',
	'removed': 'ELEMENT_REMOVED',
	'modified': 'ATTRIBUTE_MODIFIED',
	'attribute-change': 'ATTRIBUTE_MODIFIED',
	'class-change': 'ATTRIBUTE_MODIFIED',
	'text-change': 'TEXT_MODIFIED',
	'moved': 'ELEMENT_MOVED',
	'parent-child-change': 'ELEMENT_MOVED',
	'state-change': 'ELEMENT_STATE_CHANGED',
	'visibility-change': 'VISIBILITY_CHANGED',
	'computed-style-change': 'ATTRIBUTE_MODIFIED',
	'dimension-position-change': 'VISIBILITY_CHANGED',
	'frame-membership-change': 'FRAME_STRUCTURE_CHANGED',
	// Wrapper-synthesized labels (see removal honesty + shadow deltas):
	'reordered': 'ELEMENT_REORDERED',
	'shadow-dom-change': 'SHADOW_DOM_CHANGED',
	'document-replaced': 'DOCUMENT_REPLACED',
	'unknown-change': 'UNKNOWN_CHANGE',
});

/** Maps a shared change type to its Phase 05 label (UNKNOWN fallback). */
export function phaseLabelOf(changeType) {
	return PHASE_CHANGE_LABELS[changeType] ?? 'UNKNOWN_CHANGE';
}

/** Document identity of a snapshot (URL + frame set). */
function documentIdentityOf(snapshot) {
	const documents = snapshot?.documents ?? [];
	return {
		url: snapshot?.documentId ?? snapshot?.pageUrl ?? snapshot?.url ?? null,
		frameIds: documents.map(doc => doc.frameId).sort(),
	};
}

function sameDocumentIdentity(previous, current) {
	const a = documentIdentityOf(previous);
	const b = documentIdentityOf(current);
	if (a.url && b.url && a.url !== b.url) {
		// URL change alone is not proof of a different document (same-document
		// SPA navigations change the URL); the frame-set + compare.js guard is
		// authoritative. We only flag when the URL is an explicit different
		// documentId AND the shared engine later refuses.
		return null; // undecided — let the shared guard decide
	}
	return true;
}

/** Partial-capture inspection coverage of a snapshot (honest removal guard). */
function inaccessibleElementKeys(snapshot) {
	// A partial capture records truncationMetadata + limit-reason counts; the
	// elements list is what WAS inspected. Elements beyond the limit were
	// never recorded — removal cannot be claimed for them, so a partial
	// previous snapshot adds an annotation on every removal instead.
	return snapshot?.snapshotStatus === 'partially completed';
}

/**
 * Compares two Edge snapshots with the shared matcher.
 *
 * @param {object} options
 *   - previous, current: snapshot records (edge/snapshotService output or
 *     storage retrieval)
 *   - mode: one of EDGE_COMPARISON_MODES (default 'previous-current')
 *   - noiseRules, thresholds, cache: passed through to compareSnapshots
 *   - context: { projectId, runId, pageUrl, testStep, checkpoint } for the
 *     diff report
 * @returns comparison result with edgeComparisonVersion, status
 *   (EDGE_DIFF_STATUS), phase-labeled changes, diff report, honest reasons.
 */
export function compareEdgeSnapshots({ previous, current, mode = 'previous-current', noiseRules = null, thresholds = null, cache = null, context = {} } = {}) {
	const startedAt = Date.now();
	if (!previous || !current) {
		return {
			edgeComparisonVersion: EDGE_SNAPSHOT_COMPARE_VERSION,
			mode,
			status: EDGE_DIFF_STATUS.FAILED,
			reason: 'Comparison needs two snapshot records.',
			previousSnapshotId: previous?.snapshotId ?? null,
			currentSnapshotId: current?.snapshotId ?? null,
			changes: [],
			diffReport: null,
		};
	}

	// Fingerprint both sides (shared bulk path — primary/secondary/hash with
	// duplicateIds degradation). Non-mutating: returns fingerprinted copies.
	const previousFingerprinted = fingerprintSnapshot(previous);
	const currentFingerprinted = fingerprintSnapshot(current);

	const comparison = compareSnapshots(previousFingerprinted, currentFingerprinted, {
		noiseRules,
		thresholds: thresholds ?? DEFAULT_COMPARE_THRESHOLDS,
		cache,
	});

	const durationMs = Date.now() - startedAt;
	const previousSnapshotId = previous.snapshotId ?? null;
	const currentSnapshotId = current.snapshotId ?? null;

	// Shared guard: unrelated documents → honest BLOCKED (never a forced diff).
	if (comparison.status === 'skipped') {
		return {
			edgeComparisonVersion: EDGE_SNAPSHOT_COMPARE_VERSION,
			mode,
			status: EDGE_DIFF_STATUS.BLOCKED,
			reason: comparison.reason ?? 'the two snapshots cover different documents; refusing to fabricate a diff',
			previousSnapshotId,
			currentSnapshotId,
			changes: [],
			counts: comparison.counts ?? null,
			diffReport: buildDiffReport(comparison, context),
			documentIdentity: { previous: documentIdentityOf(previous), current: documentIdentityOf(current) },
			durationMs,
		};
	}
	if (comparison.status === 'failed') {
		return {
			edgeComparisonVersion: EDGE_SNAPSHOT_COMPARE_VERSION,
			mode,
			status: EDGE_DIFF_STATUS.FAILED,
			reason: comparison.reason ?? 'the shared comparison engine failed on this pair',
			previousSnapshotId,
			currentSnapshotId,
			changes: [],
			counts: comparison.counts ?? null,
			diffReport: null,
			durationMs,
		};
	}

	// Phase-label mapping + removal honesty. The shared change records are
	// wrapped (spread) — never rewritten.
	const previousPartial = inaccessibleElementKeys(previous);
	const changes = (comparison.changes ?? []).map(change => {
		const wrapped = { ...change, phaseChangeType: phaseLabelOf(change.changeType) };
		if (previousPartial && change.changeType === 'removed') {
			wrapped.removalUncertain = true;
			wrapped.removalNote = 'The previous snapshot was partial (limit/truncation); this element may have been beyond the inspected window rather than removed.';
		}
		return wrapped;
	});

	// Frame-structure delta (wrapper-level, honest): the shared matcher only
	// iterates PREVIOUS documents, so a brand-new frame's elements never
	// surface as per-element added records. Instead of fabricating them, the
	// wrapper reports the frame-set delta as one FRAME_STRUCTURE_CHANGED
	// record plus a frameStructure summary block.
	const previousFrames = new Set((previous.documents ?? []).map(doc => doc.frameId));
	const currentFrames = new Set((current.documents ?? []).map(doc => doc.frameId));
	const newFrames = [...currentFrames].filter(frameId => !previousFrames.has(frameId));
	const removedFrames = [...previousFrames].filter(frameId => !currentFrames.has(frameId));
	if (newFrames.length || removedFrames.length) {
		changes.push({
			changeType: 'frame-membership-change',
			phaseChangeType: 'FRAME_STRUCTURE_CHANGED',
			changedProperties: ['frameId'],
			previousValue: { frames: [...previousFrames] },
			newValue: { frames: [...currentFrames] },
			details: [
				...newFrames.map(frameId => ({ attributeName: 'frameId', previousValue: null, newValue: frameId })),
				...removedFrames.map(frameId => ({ attributeName: 'frameId', previousValue: frameId, newValue: null })),
			],
			note: 'Frame-set delta reported structurally; the elements of a brand-new frame are not diffed into existence (no fabricated per-element records).',
			previousSnapshotId,
			currentSnapshotId,
			matchConfidence: 'high',
		});
	}
	const frameStructure = { newFrames: newFrames.length, removedFrames: removedFrames.length, previous: previousFrames.size, current: currentFrames.size };

	// Honest NO_CHANGES_DETECTED — only for a successful comparison of two
	// valid comparable snapshots that produced zero changes.
	const total = comparison.counts?.total ?? changes.length;
	let status;
	if (total === 0) {
		status = EDGE_DIFF_STATUS.NO_CHANGES_DETECTED;
	} else if (previous.snapshotStatus === 'partially completed' || current.snapshotStatus === 'partially completed') {
		// A partial capture limits matching coverage → honest partial diff.
		status = EDGE_DIFF_STATUS.PARTIALLY_COMPLETED;
	} else {
		status = EDGE_DIFF_STATUS.COMPLETED;
	}

	const diffReport = buildDiffReport({ ...comparison, changes }, context);

	// Wrapper-level summary counts in phase vocabulary (§12).
	const phaseCounts = {};
	for (const change of changes) {
		const label = change.phaseChangeType;
		phaseCounts[label] = (phaseCounts[label] ?? 0) + 1;
	}

	return {
		edgeComparisonVersion: EDGE_SNAPSHOT_COMPARE_VERSION,
		mode,
		status,
		previousSnapshotId,
		currentSnapshotId,
		frameCount: frameStructure.current,
		frameStructure,
		// Underlying shared status + mode (honest provenance, never rewritten).
		sharedComparison: {
			status: comparison.status,
			comparisonMode: comparison.comparisonMode ?? 'full',
			cachedSkipped: comparison.cachedSkipped ?? 0,
			shortCircuited: comparison.shortCircuited ?? false,
		},
		reason: status === EDGE_DIFF_STATUS.NO_CHANGES_DETECTED
			? 'Two valid comparable snapshots were successfully compared and no DOM differences were detected.'
			: (comparison.reason ?? null),
		changes,
		counts: comparison.counts ?? null,
		phaseCounts,
		ambiguous: comparison.ambiguous ?? [],
		cache: comparison.cache ?? null,
		diffReport,
		durationMs,
	};
}

/**
 * Shadow DOM delta detection (Phase 05 §6 wrapper): compares the Phase 04
 * shadow inspection sections of two snapshot-adjacent inspection payloads
 * (frameCount/shadowRootCount already ride snapshot records). Given two
 * shadow inspection results (edge/shadowInspection output), produces
 * SHADOW_DOM_CHANGED change records for hosts whose element counts or root
 * structure changed. This is a pure wrapper — it never re-inspects.
 */
export function shadowDeltaChanges({ previousShadow, currentShadow, previousSnapshotId = null, currentSnapshotId = null } = {}) {
	if (!previousShadow || !currentShadow) return [];
	const previousHosts = new Map((previousShadow.hosts ?? []).map(host => [host.hostSelector ?? host.hostPath ?? JSON.stringify(host), host]));
	const currentHosts = new Map((currentShadow.hosts ?? []).map(host => [host.hostSelector ?? host.hostPath ?? JSON.stringify(host), host]));
	const changes = [];
	for (const [key, host] of currentHosts) {
		const previousHost = previousHosts.get(key);
		if (!previousHost) continue; // brand-new hosts surface via element added
		const previousCount = previousHost.elementCount ?? previousHost.count ?? null;
		const currentCount = host.elementCount ?? host.count ?? null;
		if (previousCount !== null && currentCount !== null && previousCount !== currentCount) {
			changes.push({
				changeType: 'shadow-dom-change',
				phaseChangeType: 'SHADOW_DOM_CHANGED',
				host: key,
				previousValue: { elementCount: previousCount },
				newValue: { elementCount: currentCount },
				previousSnapshotId,
				currentSnapshotId,
				matchConfidence: 'medium',
			});
		}
	}
	// Closed-root boundary changes: the count of inaccessible closed roots is
	// itself honest change information.
	const previousClosed = previousShadow.closedRootCount ?? previousShadow.counts?.closedRoots ?? 0;
	const currentClosed = currentShadow.closedRootCount ?? currentShadow.counts?.closedRoots ?? 0;
	if (previousClosed !== currentClosed) {
		changes.push({
			changeType: 'shadow-dom-change',
			phaseChangeType: 'SHADOW_DOM_CHANGED',
			host: 'closed-shadow-boundaries',
			previousValue: { closedRoots: previousClosed },
			newValue: { closedRoots: currentClosed },
			note: 'Closed shadow roots are never bypassed; only the count of inaccessible boundaries is compared.',
			previousSnapshotId,
			currentSnapshotId,
			matchConfidence: 'high',
		});
	}
	return changes;
}
