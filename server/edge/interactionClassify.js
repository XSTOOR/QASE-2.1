/**
 * Edge DOM Phase 08 · failure classification (ticket #24493).
 *
 * 18 failure categories (Phase 08 request §4 — the Edge vocabulary, not
 * the Safari 15): each Failed step record maps to exactly one category
 * and one of the 5 severities (Critical/High/Medium/Low/Informational —
 * severity reflects user impact).
 *
 * HONESTY rules:
 *   - Automation failures are NEVER app defects (separate by
 *     construction — the vocabulary and the classifier both enforce it).
 *   - Confidence stated (high/medium/low) from evidence quality — a
 *     category never claims certainty the record does not support.
 *   - Unknown/unclassifiable records map to the last-resort category
 *     with low confidence + the raw reason — never silently dropped.
 */
import { EDGE_FAILURE_CATEGORIES, EDGE_SEVERITIES, isEdgeFailureCategory, isEdgeSeverity } from './interactionVocabulary.js';

export const EDGE_CLASSIFICATION_VERSION = '1.0.0';

const CATEGORY_SET = new Set(EDGE_FAILURE_CATEGORIES);
const SEVERITY_SET = new Set(EDGE_SEVERITIES);

/** Primary category per interaction category id (§2 mapping). */
const CATEGORY_BY_INTERACTION = {
	buttons: 'non-functional-button',
	links: 'broken-link',
	'text-inputs': 'incorrect-form-behavior',
	dropdowns: 'incorrect-form-behavior',
	'checkboxes-radios': 'unresponsive-control',
	forms: 'incorrect-form-behavior',
	keyboard: 'keyboard-inaccessible',
	'hover-focus': 'focus-behavior-defect',
	scrolling: 'scroll-visibility-defect',
	'form-errors': 'form-validation-missing',
	'disabled-controls': 'unresponsive-control',
	modals: 'dialog-handling-defect',
	'dynamic-dom': 'unexpected-dom-change',
	'drag-drop': 'drag-drop-defect',
	'file-upload': 'file-upload-defect',
	performance: 'interaction-delay',
};

/** Default severity by category — impact-based. */
const DEFAULT_SEVERITY = {
	'non-functional-button': 'High',
	'broken-link': 'High',
	'navigation-failure': 'High',
	'unresponsive-control': 'Medium',
	'incorrect-form-behavior': 'High',
	'form-validation-missing': 'Medium',
	'keyboard-inaccessible': 'Medium',
	'focus-behavior-defect': 'Low',
	'scroll-visibility-defect': 'Low',
	'dialog-handling-defect': 'Medium',
	'dynamic-dom-anomaly': 'Medium',
	'drag-drop-defect': 'Medium',
	'file-upload-defect': 'Medium',
	'interaction-delay': 'Low',
	'unexpected-dom-change': 'High',
	'element-obscured': 'Medium',
	'element-invisible': 'Medium',
	'automation-failure': 'Informational',
};

/** Never app defects. */
const NON_DEFECT_CATEGORIES = new Set(['automation-failure']);

/**
 * Classify one step record.
 *
 * @param {object} record — a step record from the run service:
 *   { status, category (interaction category id), reason, automationError,
 *     dispatched, interactionDelayMs?, domChangeVerdict?, evidence }
 * @returns {{category, severity, reason, confidence, isAppDefect,
 *   automationError?}|null} — null for non-failure statuses.
 */
export function classifyEdgeInteractionFailure(record) {
	const status = record?.status;
	if (status !== 'Failed') return null; // only Failed steps are defect candidates

	const reason = String(record?.reason ?? 'unclassified interaction failure');
	const automationError = record?.automationError ?? null;

	// 1. Automation failures — separate by construction.
	if (automationError || status === 'Inconclusive' && record?.automationError) {
		return {
			category: 'automation-failure',
			severity: automationError === 'disconnected' ? 'Critical' : 'Informational',
			reason: `${reason}${automationError ? ` (automation error kind: ${automationError})` : ''}`,
			confidence: automationError ? 'high' : 'medium',
			isAppDefect: false,
			...(automationError ? { automationError } : {}),
		};
	}

	// 2. Interaction-delay (performance §2.16) — latency, not page load.
	if (record?.interactionDelayMs != null && record.interactionDelayMs > (record?.delayThresholdMs ?? Infinity)) {
		return {
			category: 'interaction-delay',
			severity: severityForDelay(record.interactionDelayMs, record?.delayThresholdMs),
			reason: `${reason} — interaction latency ${record.interactionDelayMs}ms exceeded the configured threshold ${record?.delayThresholdMs}ms.`,
			confidence: 'high',
			isAppDefect: true,
		};
	}

	// 3. Interaction-category-driven primary category.
	const typed = CATEGORY_BY_INTERACTION[record?.category];
	if (typed) {
		return {
			category: typed,
			severity: DEFAULT_SEVERITY[typed] ?? 'Medium',
			reason,
			confidence: 'medium',
			isAppDefect: true,
		};
	}

	// 4. Reason-shape rules (evidence text drives category).
	if (/navigation|url|redirect|destination/i.test(reason)) {
		return { category: 'navigation-failure', severity: 'High', reason, confidence: 'high', isAppDefect: true };
	}
	if (/obscured|intercepts pointer|other element would receive/i.test(reason)) {
		return { category: 'element-obscured', severity: 'Medium', reason, confidence: 'high', isAppDefect: true };
	}
	if (/not visible|hidden|zero-size|display: ?none/i.test(reason)) {
		return { category: 'element-invisible', severity: 'Medium', reason, confidence: 'high', isAppDefect: true };
	}
	if (/DOM change|mutation|dynamic/i.test(reason)) {
		return { category: 'unexpected-dom-change', severity: 'High', reason, confidence: 'medium', isAppDefect: true };
	}
	if (/broken link|404|not found|status 4|status 5/i.test(reason)) {
		return { category: 'broken-link', severity: 'High', reason, confidence: 'medium', isAppDefect: true };
	}

	// 5. Last resort — never dropped, low confidence.
	return {
		category: 'dynamic-dom-anomaly',
		severity: 'Medium',
		reason: `${reason} — unclassified interaction failure retained with low confidence.`,
		confidence: 'low',
		isAppDefect: true,
	};
}

function severityForDelay(delayMs, thresholdMs) {
	if (thresholdMs && delayMs > thresholdMs * 3) return 'High';
	if (thresholdMs && delayMs > thresholdMs * 2) return 'Medium';
	return 'Low';
}

/**
 * Run-summary rollup: counts by category and severity, app-defect vs
 * automation split — honest zeros when there are no failures.
 */
export function summarizeEdgeClassifications(classifications = []) {
	const byCategory = {};
	const bySeverity = {};
	let appDefects = 0;
	let automationFailures = 0;
	for (const classification of classifications) {
		if (!classification) continue;
		byCategory[classification.category] = (byCategory[classification.category] ?? 0) + 1;
		bySeverity[classification.severity] = (bySeverity[classification.severity] ?? 0) + 1;
		if (classification.isAppDefect) appDefects += 1;
		else automationFailures += 1;
	}
	return { byCategory, bySeverity, appDefects, automationFailures, total: classifications.filter(Boolean).length };
}

/** Classifier service wrapper. */
export function createEdgeInteractionClassifier({ logger } = {}) {
	const log = logger ?? { event: () => {}, warn: () => {} };
	return {
		classify: (record) => {
			const classification = classifyEdgeInteractionFailure(record);
			if (classification) log.event('edge-classify.classified', 'initialized', { category: classification.category, severity: classification.severity });
			return classification;
		},
		summarize: summarizeEdgeClassifications,
		categories: EDGE_FAILURE_CATEGORIES,
		severities: EDGE_SEVERITIES,
		isCategory: isEdgeFailureCategory,
		isSeverity: isEdgeSeverity,
	};
}

export { CATEGORY_SET, SEVERITY_SET };
