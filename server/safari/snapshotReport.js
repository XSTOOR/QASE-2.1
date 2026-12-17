/**
 * Safari DOM Snapshot & Change Detection — Phase 05 · difference report
 * (ticket #23807).
 *
 * Wraps dom/diffReport.js::buildDiffReport, adding the Safari context
 * fields: previous/current snapshot info (ids, sequence numbers, timestamps,
 * statuses), session/execution IDs, page URL, element counts, per-category
 * counts, filtered count (from the filter's exclusion history), potential-
 * defect count, and unsupported-inspection count (from the snapshot's
 * restriction records). Element-level changes ride the classified change
 * stream with per-change evidence.
 */
import { buildDiffReport, DIFF_REPORT_VERSION } from '../dom/diffReport.js';
import { createSafariLogger } from './logging.js';

export const SAFARI_DIFF_REPORT_VERSION = `safari-${DIFF_REPORT_VERSION}`;

export function buildSafariDiffReport(comparison, context = {}) {
	const base = buildDiffReport(comparison, context);
	const { filter = null, classification = null, restrictions = [] } = context;
	const filteredCount = filter?.summary?.filtered ?? 0;
	const excludedByRule = filter?.counts ?? {};
	const excludedHistory = (filter?.filtered ?? []).map(entry => ({
		rule: entry.rule,
		reason: entry.reason,
		changeType: entry.change?.changeType ?? null,
		element: entry.change?.fingerprint?.primary ?? null,
	}));

	// Category counts from the classifier (nine-category vocabulary).
	const categories = classification?.categories ?? null;
	const potentialDefects = (classification?.classification?.changes ?? []).filter(change => change.category === 'potential-defect');
	const securityRelevant = (classification?.classification?.changes ?? []).filter(change => change.category === 'security-relevant');

	// Unsupported inspection: restriction records on the CURRENT snapshot.
	const unsupportedInspections = Array.isArray(restrictions) ? restrictions.map(restriction => ({
		contextId: restriction.contextId ?? null,
		reason: restriction.reason ?? restriction.reasonText ?? 'inspection restricted',
	})) : [];

	const report = {
		...base,
		reportVersion: SAFARI_DIFF_REPORT_VERSION,
		engine: 'safari-webdriver',
		browser: 'Safari',
		identity: {
			sessionId: context.sessionId ?? null,
			executionId: context.executionId ?? null,
			runId: context.runId ?? null,
			projectId: context.projectId ?? null,
		},
		snapshotPair: {
			previous: snapshotInfoOf(context.previousSnapshot),
			current: snapshotInfoOf(context.currentSnapshot),
		},
		elementCounts: {
			previous: totalElementsOf(context.previousSnapshot),
			current: totalElementsOf(context.currentSnapshot),
		},
		filtering: {
			enabled: Boolean(filter),
			filteredCount,
			excludedByRule,
			exclusionHistory: excludedHistory,
			note: filteredCount > 0 ? `${filteredCount} change(s) filtered by configured rules — recorded in the exclusion history, never dropped silently` : null,
		},
		categories,
		potentialDefectCount: potentialDefects.length,
		securityRelevantCount: securityRelevant.length,
		unsupportedInspectionCount: unsupportedInspections.length,
		unsupportedInspections,
		potentialDefects: potentialDefects.map(change => ({
			changeId: change.changeId,
			element: change.fingerprint?.primary ?? null,
			category: change.category,
			classification: change.classification,
			reason: change.classificationReason,
			confidence: change.confidence,
		})),
		timestamps: {
			previousCapturedAt: context.previousSnapshot?.capturedAt ?? context.previousSnapshot?.timestamp ?? null,
			currentCapturedAt: context.currentSnapshot?.capturedAt ?? context.currentSnapshot?.timestamp ?? null,
			comparedAt: new Date().toISOString(),
		},
	};
	return Object.freeze(report);
}

function snapshotInfoOf(snapshot) {
	if (!snapshot) return null;
	return {
		snapshotId: snapshot.snapshotId ?? null,
		sequenceNumber: snapshot.sequenceNumber ?? null,
		status: snapshot.snapshotStatus ?? null,
		capturedAt: snapshot.capturedAt ?? snapshot.timestamp ?? null,
		pageUrl: snapshot.pageUrl ?? null,
		documents: (snapshot.documents ?? []).length,
	};
}

function totalElementsOf(snapshot) {
	if (!snapshot?.documents) return 0;
	return snapshot.documents.reduce((sum, document) => sum + (document.elements?.length ?? 0), 0);
}

export { createSafariLogger };
