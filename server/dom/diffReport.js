/**
 * Structured DOM difference reports (Phase 4.3).
 *
 * Every field from the Phase 4 field table, human-readable summary lines,
 * and per-change detail rows. Machine-checkable completeness (a test
 * enumerates the fields). No classification here marks a test failed.
 */
import { redactAttributes, isSensitiveAttributeName } from './properties.js';
import { createOperationalLogger } from '../operationalLogger.js';

const logger = createOperationalLogger({ component: 'dom-snapshot' });

export const DIFF_REPORT_VERSION = '1.0.0';

/** The prompt's field table, machine-checkable. */
export const DIFF_REPORT_FIELDS = Object.freeze([
	'projectId', 'runId', 'pageUrl', 'testStep', 'previousSnapshotId', 'currentSnapshotId',
	'timestamp', 'changeCounts', 'categoryCounts', 'classificationCounts',
	'comparisonStatus', 'summaryLines', 'changes',
]);

export function buildDiffReport(comparison, context = {}) {
	// Classified changes (Phase 4.3) carry per-change classification; when
	// the caller provides a classification result, its annotated change list
	// is authoritative. Raw changes fall back to 'uncertain' per-change.
	const classification = comparison?.classification ?? null;
	const changes = classification?.changes ?? comparison?.changes ?? [];
	const counts = comparison?.counts ?? {};
	const classifiedCounts = classification?.counts ?? { expected: 0, unexpected: 0, informational: 0, uncertain: 0 };

	const categoryCounts = {
		added: counts.added ?? 0,
		removed: counts.removed ?? 0,
		modified: (counts['attribute-change'] ?? 0) + (counts['class-change'] ?? 0) + (counts.modified ?? 0),
		moved: counts.moved ?? 0,
		'text-changes': counts['text-change'] ?? 0,
		'attribute-changes': counts['attribute-change'] ?? 0,
		'class-changes': counts['class-change'] ?? 0,
		'style-changes': counts['computed-style-change'] ?? 0,
		'visibility-changes': counts['visibility-change'] ?? 0,
		'layout-changes': counts['dimension-position-change'] ?? 0,
		'hierarchy-changes': counts['parent-child-change'] ?? 0,
		'frame-changes': counts['frame-membership-change'] ?? 0,
	};

	const report = {
		diffReportVersion: DIFF_REPORT_VERSION,
		projectId: context.projectId ?? null,
		runId: context.runId ?? null,
		pageUrl: context.pageUrl ?? null,
		testStep: context.testStep ?? null,
		previousSnapshotId: comparison?.previousSnapshotId ?? null,
		currentSnapshotId: comparison?.currentSnapshotId ?? null,
		timestamp: new Date().toISOString(),
		changeCounts: Object.freeze({ total: counts.total ?? changes.length, ...categoryCounts }),
		categoryCounts: Object.freeze(categoryCounts),
		classificationCounts: Object.freeze({ ...classifiedCounts }),
		comparisonStatus: comparison?.status ?? 'failed',
		summaryLines: Object.freeze(summaryLines(categoryCounts, classifiedCounts, comparison?.reason)),
		changes: Object.freeze(changes.map(changeDetail)),
		animationMotion: Object.freeze(comparison?.animationMotion ?? []),
		reason: comparison?.reason ?? null,
		shortCircuited: comparison?.shortCircuited ?? false,
	};
	return Object.freeze(report);
}

function changeDetail(change) {
	const detail = {
		changeType: change.changeType,
		category: categoryOf(change.changeType),
		fingerprint: change.fingerprint ? {
			primary: change.fingerprint.primary ?? null,
			hash: change.fingerprint.hash ?? null,
		} : null,
		cssSelector: change.fingerprint?.primary ?? (change?.newValue?.attributes?.id ? `#${change.newValue.attributes.id}` : null),
		xpathSelector: xpathOf(change),
		previousState: redactState(change.previousValue),
		currentState: redactState(change.newValue),
		changedProperties: change.changedProperties ?? [],
		details: redactDetails(change.details),
		parentReference: change.previousValue?.parentIndex ?? change.newValue?.parentIndex ?? null,
		frameId: change.frameId ?? null,
		previousSnapshotId: change.previousSnapshotId ?? null,
		currentSnapshotId: change.currentSnapshotId ?? null,
		relatedTestStep: change.relatedTestStep ?? null,
		classification: change.classification ?? 'uncertain',
		classificationReason: change.classificationRule?.reason ?? 'No classification applied (report built pre-classification).',
		matchConfidence: change.matchConfidence ?? 'low',
		appliedRules: change.appliedRules ?? [],
		possibleMatch: change.possibleMatch ?? null,
	};
	return Object.freeze(detail);
}

function categoryOf(changeType) {
	const map = {
		'added': 'added', 'removed': 'removed', 'modified': 'modified', 'moved': 'moved',
		'text-change': 'text', 'attribute-change': 'attribute', 'class-change': 'class',
		'computed-style-change': 'computed-style', 'visibility-change': 'visibility',
		'dimension-position-change': 'layout', 'parent-child-change': 'hierarchy',
		'frame-membership-change': 'frame',
	};
	return map[changeType] ?? changeType;
}

function xpathOf(change) {
	const id = change?.newValue?.attributes?.id ?? change?.previousValue?.attributes?.id;
	const tag = String(change?.newValue?.nodeName ?? change?.previousValue?.nodeName ?? change?.fingerprint?.primary ?? 'element').replace(/[^A-Za-z]/g, '');
	if (id) return `//${tag || '*'}[@id="${id}"]`;
	return null;
}

function redactState(state) {
	if (state === null || state === undefined) return null;
	if (typeof state !== 'object') return state;
	if (state.attributes) {
		return { ...state, attributes: redactAttributes(state.attributes) };
	}
	return state;
}

/** Redacts every previousValue/newValue pair inside change detail rows. */
function redactDetails(details) {
	if (!Array.isArray(details)) return details ?? null;
	return details.map(detail => {
		if (!detail || typeof detail !== 'object') return detail;
		const redacted = { ...detail };
		if (isSensitiveAttributeName(String(detail.attributeName ?? ''))) {
			redacted.previousValue = detail.previousValue === undefined ? undefined : '••••••••';
			redacted.newValue = detail.newValue === undefined ? undefined : '••••••••';
		}
		return redacted;
	});
}

function summaryLines(categoryCounts, classificationCounts, reason) {
	const lines = [];
	if (reason) lines.push(`Comparison note: ${reason}`);
	const pairs = [
		['added', 'added'],
		['removed', 'removed'],
		['modified', 'modified'],
		['moved', 'moved'],
	];
	for (const [label, key] of pairs) {
		if (categoryCounts[key]) lines.push(`${categoryCounts[key]} element(s) ${label}.`);
	}
	const subPairs = [
		['text changes', 'text-changes'],
		['attribute changes', 'attribute-changes'],
		['class changes', 'class-changes'],
		['style changes', 'style-changes'],
		['visibility changes', 'visibility-changes'],
		['layout changes', 'layout-changes'],
		['hierarchy changes', 'hierarchy-changes'],
		['frame changes', 'frame-changes'],
	];
	for (const [label, key] of subPairs) {
		if (categoryCounts[key]) lines.push(`${categoryCounts[key]} ${label}.`);
	}
	if (classificationCounts.expected || classificationCounts.unexpected || classificationCounts.informational || classificationCounts.uncertain) {
		lines.push(`Classification: ${classificationCounts.expected ?? 0} expected, ${classificationCounts.unexpected ?? 0} unexpected, ${classificationCounts.informational ?? 0} informational, ${classificationCounts.uncertain ?? 0} uncertain.`);
	}
	if (!lines.length) lines.push('No DOM differences detected between the snapshots.');
	return lines;
}
