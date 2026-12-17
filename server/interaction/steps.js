/**
 * Unified DOM Interaction Testing — canonical step model (#25073 Phase 1).
 *
 * One step-record shape shared by every engine backend (Playwright actor,
 * Safari WebDriver adapter, Edge channel). Mirrors the Safari engine's test
 * shape (interactionRunService normalizeTestToStep) so the report/persistence
 * layers stay compatible, while adding the unified fields: verb vocabulary,
 * locator syntax (inherited from the functional actor: cssSelector with
 * shadow-DOM `>>>` piercing, or xpath), evidence refs, failure classification.
 */
'use strict';

import { randomUUID } from 'node:crypto';

/** Canonical verbs — the union of the functional actor's vocabulary. */
export const INTERACTION_VERBS = Object.freeze([
	'click', 'double-click', 'right-click', 'fill', 'type', 'select',
	'check', 'uncheck', 'toggle', 'hover', 'focus', 'blur', 'keyboard',
	'keyboard-chord', 'drag-drop', 'scroll', 'go-back', 'go-forward',
	'reload', 'navigate'
]);

/** Step statuses (Safari engine taxonomy). */
export const INTERACTION_STEP_STATUSES = Object.freeze([
	'Passed', 'Failed', 'Error', 'Skipped', 'Refused', 'Blocked'
]);

/** Submit-class verbs — the run layer's duplicate-submission guard applies. */
export const SUBMIT_CLASS = Object.freeze(['submit', 'form-submit', 'click-submit', 'submit-form']);

/** Interactions that may duplicate an irreversible outcome — never retried. */
export const UNIFIED_NO_RETRY = new Set([...SUBMIT_CLASS, 'radio-group']);

function isObject(value) {
	return typeof value === 'object' && value !== null;
}

/**
 * Normalize an external test/step input into the canonical step record.
 * Accepts either the Safari engine's snake_case test shape or the unified
 * camelCase shape; unknown fields are preserved under `raw` for diagnostics.
 */
export function normalizeStep(input, { stepIndex = 0, runId = null } = {}) {
	if (!isObject(input)) {
		return {
			stepId: randomUUID(),
			runId,
			stepIndex,
			verb: null,
			status: 'Error',
			invalid: true,
			reason: 'step input was not an object',
			raw: String(input).slice(0, 200)
		};
	}
	const verb = input.verb ?? input.action ?? input.interaction ?? null;
	const normalizedVerb = verb ? String(verb).toLowerCase() : null;
	const validVerb = INTERACTION_VERBS.includes(normalizedVerb) ? normalizedVerb : null;
	const step = {
		stepId: input.stepId ?? input.step_id ?? input.test_case_id ?? input.testCaseId ?? randomUUID(),
		runId: input.runId ?? input.run_id ?? runId,
		stepIndex: input.stepIndex ?? input.step_index ?? stepIndex,
		verb: validVerb,
		locator: input.locator ?? null,
		frame: input.frame ?? input.frame_id ?? input.frameId ?? 'main',
		input: input.input ?? input.value ?? null,
		expected: input.expected ?? input.expected_result ?? null,
		target: input.target ?? null,
		destructiveAction: input.destructive_action === true || input.destructiveAction === true,
		status: input.status ?? 'Pending',
		timings: input.timings ?? null,
		evidence: input.evidence ?? null,
		failureClassification: input.failureClassification ?? input.failure_classification ?? null,
		reason: input.reason ?? null,
		// Element payload (inventory descriptor) — the Playwright router's
		// elementResolver reads it; dropping it would null every dispatch.
		element: input.element ?? null,
		label: input.label ?? null
	};
	if (!validVerb) {
		step.invalid = true;
		step.reason = step.reason ?? `unknown verb "${String(verb ?? '')}" — expected one of ${INTERACTION_VERBS.join('|')}`;
	}
	if (normalizedVerb && SUBMIT_CLASS.includes(normalizedVerb)) {
		step.submitClass = true;
	} else if (input.submitClass === true) {
		step.submitClass = true;
	} else if (typeof input.type === 'string' && SUBMIT_CLASS.includes(input.type.toLowerCase())) {
		step.submitClass = true;
	}
	return step;
}

/**
 * Build a fresh step record (pre-execution) for the run service.
 */
export function createStepRecord({ verb, locator, frame = 'main', input = null, expected = null, target = null, stepIndex = 0, runId = null, destructiveAction = false }) {
	const normalizedVerb = String(verb ?? '').toLowerCase();
	return {
		stepId: randomUUID(),
		runId,
		stepIndex,
		verb: INTERACTION_VERBS.includes(normalizedVerb) ? normalizedVerb : null,
		locator,
		frame,
		input,
		expected,
		target,
		destructiveAction: destructiveAction === true,
		submitClass: SUBMIT_CLASS.includes(normalizedVerb),
		status: 'Pending',
		timings: { startedAt: null, durationMs: null },
		evidence: null,
		failureClassification: null,
		reason: null
	};
}

/**
 * The page-fixture element → locator bridge: inherits the functional actor's
 * locator derivation (shadow-DOM `>>>` piercing from cssSelector; else
 * cssSelector; else xpath; else refuses). Pure — no page access.
 */
export function locatorFromElement(element) {
	if (!isObject(element)) return null;
	const css = element.cssSelector ?? element.css_selector ?? null;
	const xpath = element.xpathSelector ?? element.xpath_selector ?? element.xpath ?? null;
	const shadowInner = element.shadowInnerSelector ?? null;
	if (css && shadowInner) return `${css} >>> ${shadowInner}`;
	if (css) return css;
	if (xpath) return { xpath };
	return null;
}

/** Validate a locator value (string css or {xpath} object). */
export function isValidLocator(locator) {
	if (typeof locator === 'string' && locator.trim().length > 0) return true;
	if (isObject(locator) && typeof locator.xpath === 'string' && locator.xpath.trim().length > 0) return true;
	return false;
}
