/**
 * Safari DOM Intelligence Engine — Phase 08 · failure classification
 * (ticket #24036; Prompt 08 §4 15 failure categories × 5 severities).
 *
 * 15 categories (Prompt §4):
 *   1  Locator                    — target resolution failed / ambiguous
 *   2  Element Visibility         — hidden / obscured target
 *   3  Click                      — click dispatch or effect failure
 *   4  Navigation                 — navigation did (not) happen, redirects
 *   5  Input                      — text input behavior failure
 *   6  Selection                  — dropdown / option behavior failure
 *   7  Form                       — form submission failure
 *   8  Validation                 — form validation behavior failure
 *   9  Keyboard                   — keyboard interaction failure
 *   10 Focus                      — focus/blur behavior failure
 *   11 Scroll                     — scroll behavior failure
 *   12 State                      — element state (disabled/checked/value)
 *   13 Synchronization            — wait condition timeout
 *   14 Browser Automation         — WebDriver/driver/infrastructure
 *   15 Interaction-Effect         — dispatched but no observed effect
 *
 * Severities (impact-based): Critical / High / Medium / Low /
 * Informational.
 *
 * HONESTY rules:
 *   - Browser Automation failures are NEVER app defects (separate by
 *     construction, Prompt rule: automation failure never counts as an
 *     application defect).
 *   - Confidence is stated (high/medium/low) from the evidence quality —
 *     a category never claims certainty the record does not support.
 *   - Unknown/unclassifiable records map to Interaction-Effect with low
 *     confidence + the raw reason — never silently dropped.
 */

/** The 15 failure categories (stable order, prompt §4). */
export const SAFARI_INTERACTION_FAILURE_CATEGORIES = Object.freeze([
	'Locator',
	'Element Visibility',
	'Click',
	'Navigation',
	'Input',
	'Selection',
	'Form',
	'Validation',
	'Keyboard',
	'Focus',
	'Scroll',
	'State',
	'Synchronization',
	'Browser Automation',
	'Interaction-Effect',
]);

/** The 5 severities. */
export const SAFARI_INTERACTION_SEVERITIES = Object.freeze([
	'Critical', 'High', 'Medium', 'Low', 'Informational',
]);

const CATEGORY_SET = new Set(SAFARI_INTERACTION_FAILURE_CATEGORIES);
const SEVERITY_SET = new Set(SAFARI_INTERACTION_SEVERITIES);

export function isFailureCategory(category) { return CATEGORY_SET.has(category); }
export function isSeverity(severity) { return SEVERITY_SET.has(severity); }

/** Map a step's interactionType → primary candidate category. */
const TYPE_CATEGORY = {
	button: 'Click',
	link: 'Navigation',
	input: 'Input',
	textarea: 'Input',
	select: 'Selection',
	checkbox: 'State',
	radio: 'State',
	'submit-form': 'Form',
	'form-submit': 'Form',
	key: 'Keyboard',
	keyboard: 'Keyboard',
	hover: 'Focus',
	focus: 'Focus',
	scroll: 'Scroll',
	'scroll-window': 'Scroll',
	'disabled-control': 'State',
	'readonly-input': 'Input',
	'form-validation-messages': 'Validation',
};

/** Default severity by category (impact-based; refined by record shape). */
const CATEGORY_DEFAULT_SEVERITY = {
	Locator: 'Medium',
	'Element Visibility': 'Medium',
	Click: 'High',
	Navigation: 'High',
	Input: 'Medium',
	Selection: 'Medium',
	Form: 'High',
	Validation: 'Medium',
	Keyboard: 'Medium',
	Focus: 'Low',
	Scroll: 'Low',
	State: 'Medium',
	Synchronization: 'Medium',
	'Browser Automation': 'High',
	'Interaction-Effect': 'High',
};

/**
 * Classify one step record into { category, severity, reason, confidence }.
 *
 * @param {object} record — a domain/validation step record
 * @returns {{category, severity, reason, confidence, isAppDefect, automationError?}}
 */
export function classifyInteractionFailure(record) {
	const status = record?.status ?? null;
	const interactionType = record?.interactionType ?? null;
	const automationError = record?.automationError ?? null;
	const reason = String(record?.reason ?? record?.actionNote ?? 'unclassified interaction failure');
	const waitStatus = record?.waitResult?.status ?? null;

	// Passed/Skipped/Needs Review are not failures — null result (the
	// caller only classifies Failed/Error records; guard anyway).
	if (status === 'Passed' || status === 'Skipped' || status === 'Needs Review' || status === 'Blocked') {
		return null;
	}

	// 1. Browser Automation — separate by construction, NEVER an app defect.
	if (status === 'Error' || automationError) {
		return {
			category: 'Browser Automation',
			severity: automationError === 'disconnected' ? 'Critical' : 'High',
			reason: `${reason}${automationError ? ` (automation error kind: ${automationError})` : ''}`,
			confidence: automationError ? 'high' : 'medium',
			isAppDefect: false,
			...(automationError ? { automationError } : {}),
		};
	}

	// 2. Synchronization — wait timeout on an otherwise dispatched step.
	if (waitStatus === 'timeout' || waitStatus === 'wait-threw') {
		return {
			category: 'Synchronization',
			severity: 'Medium',
			reason: `Wait condition not met: ${reason}`,
			confidence: 'medium',
			isAppDefect: false, // timing observation, not a confirmed defect
		};
	}

	// 3. Locator — resolution failed or ambiguous (Blocked upstream,
	//    but a Failed locator-bearing record still classifies here).
	if (record?.locatorStrategy && /resolution|resolve|ambiguous|not found|could not be resolved/i.test(reason)) {
		return { category: 'Locator', severity: 'Medium', reason, confidence: 'high', isAppDefect: false };
	}

	// 4. Visibility — hidden/obscured wording.
	if (/not visible|obscured|hidden/i.test(reason)) {
		return { category: 'Element Visibility', severity: 'Medium', reason, confidence: 'high', isAppDefect: true };
	}

	// 5. Navigation — URL/noNavigation wording.
	if (/noNavigation|navigated|url|redirect/i.test(reason)) {
		return { category: 'Navigation', severity: 'High', reason, confidence: 'high', isAppDefect: true };
	}

	// 6. Validation — validity/validationMessage wording.
	if (/validity|validationMessage|checkValidity|required|invalid form/i.test(reason)) {
		return { category: 'Validation', severity: 'Medium', reason, confidence: 'high', isAppDefect: true };
	}

	// 7. Interaction-type-driven primary category.
	const typed = TYPE_CATEGORY[interactionType];
	if (typed) {
		return {
			category: typed,
			severity: CATEGORY_DEFAULT_SEVERITY[typed] ?? 'Medium',
			reason,
			confidence: 'medium',
			isAppDefect: interactionType !== 'scroll' && interactionType !== 'focus' ? true : false,
		};
	}

	// 8. Interaction-Effect fallback — dispatched, no observed effect,
	//    no more specific signal (low confidence, never dropped).
	return {
		category: 'Interaction-Effect',
		severity: 'High',
		reason: `${reason} — dispatched action did not produce the expected observable effect.`,
		confidence: 'low',
		isAppDefect: true,
	};
}

/**
 * Build the classification summary for a run: counts by category and
 * severity, automation-vs-app-defect split — honest zeros when there
 * are no failures.
 */
export function summarizeClassifications(classifications = []) {
	const byCategory = {};
	const bySeverity = {};
	let appDefects = 0;
	let automationFailures = 0;
	for (const classification of classifications) {
		if (!classification) continue;
		byCategory[classification.category] = (byCategory[classification.category] ?? 0) + 1;
		bySeverity[classification.severity] = (bySeverity[classification.severity] ?? 0) + 1;
		if (classification.isAppDefect) appDefects++;
		else automationFailures++;
	}
	return { byCategory, bySeverity, appDefects, automationFailures, total: classifications.filter(Boolean).length };
}

/**
 * Create the classification service (record-driven convenience wrapper).
 * @param {object} options { logger }
 */
export function createSafariInteractionClassifier({ logger = null } = {}) {
	const log = logger ?? { event: () => {}, warn: () => {} };
	return {
		classify: (record) => {
			const result = classifyInteractionFailure(record);
			if (result) log.event('interaction-classify.classified', 'initialized', { category: result.category, severity: result.severity, isAppDefect: result.isAppDefect });
			return result;
		},
		summarize: summarizeClassifications,
		categories: SAFARI_INTERACTION_FAILURE_CATEGORIES,
		severities: SAFARI_INTERACTION_SEVERITIES,
	};
}
