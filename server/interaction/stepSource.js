/**
 * Unified DOM Interaction Testing — inventory → step converter (#25103 Phase 2).
 *
 * Converts the functional engine's interactive inventory descriptors into
 * the canonical unified step shape (server/interaction/steps.js). Pure and
 * read-only: no page access, no inspection side effects.
 *
 * Verb choice mirrors the functional engine's scenario templates (click for
 * buttons/links/expandables, fill for text inputs, select for selects,
 * check/uncheck for checkboxes, focus/hover for supporting controls).
 * Read-mode (sqa/founder) keeps only non-mutating verbs.
 */
'use strict';

import { locatorFromElement } from './steps.js';

/** Inventory elementType → unified verb. Mutating verbs second, filtered in read modes. */
function verbsForElement(element) {
	const type = element.elementType;
	const verbs = [];
	switch (type) {
		case 'link':
		case 'link-button':
		case 'button':
		case 'menu-item':
		case 'option':
		case 'area':
			verbs.push('click');
			break;
		case 'tab':
		case 'expandable':
		case 'dialog-control':
		case 'menu':
			verbs.push('click');
			verbs.push('double-click');
			break;
		case 'checkbox':
			verbs.push('toggle');
			break;
		case 'radio':
			verbs.push('click');
			break;
		case 'select':
		case 'combobox':
		case 'listbox':
			verbs.push('select');
			break;
		case 'text-input':
		case 'search-field':
		case 'custom-input':
		case 'textarea':
			verbs.push('fill');
			verbs.push('type');
			break;
		case 'password-input':
		case 'file-input':
			// sensitive/complex inputs: focus-only (never typed into)
			verbs.push('focus');
			break;
		default:
			verbs.push('focus');
			break;
	}
	// Hover is always applicable for pointer targets (non-mutating observation).
	if (['link', 'link-button', 'button', 'tab', 'expandable', 'menu-item', 'menu', 'dialog-control'].includes(type)) {
		verbs.push('hover');
	}
	return verbs;
}

const MUTATING_VERBS = new Set(['fill', 'type', 'select', 'toggle', 'check', 'uncheck']);

/**
 * @param {Array} inventory buildInteractiveInventory descriptors
 * @param {object} options { readOnly, pageUrl, maxSteps }
 * @returns {Array} canonical unified steps (createStepRecord-compatible inputs)
 */
export function stepsFromInventory(inventory, { readOnly = false, pageUrl = null, maxSteps = 200 } = {}) {
	const steps = [];
	for (const element of Array.isArray(inventory) ? inventory : []) {
		if (!element || typeof element !== 'object') continue;
		if (steps.length >= maxSteps) break;
		const locator = locatorFromElement(element);
		if (!locator) continue; // no locator — cannot act; honest exclusion
		if (element.enabled === false || element.disabled) continue; // disabled controls are not interacted with
		if (element.visibilityState && element.visibilityState !== 'visible') continue; // actionability pre-check (functional engine semantics)
		let label = element.accessibleName ?? element.text ?? element.elementId ?? '';
		label = String(label).slice(0, 80);
		for (const verb of verbsForElement(element)) {
			if (readOnly && MUTATING_VERBS.has(verb)) continue;
			if (steps.length >= maxSteps) break;
			let input = null;
			if (verb === 'fill') {
				input = syntheticValueFor(element);
				if (input === null) continue; // constraint-unsatisfiable synthetic value — drop honestly, never guess
			}
			if (verb === 'type') input = 'a'; // single keystroke — never real user data
			if (verb === 'select') {
				const option = Array.isArray(element.options) && element.options.length ? element.options[0] : null;
				if (option === null) continue; // no real option value — refuse to guess
				input = String(option);
			}
			steps.push({
				verb,
				locator,
				element,
				label,
				frame: element.frameId ?? 'main',
				input,
				expected: null, // observation-only verdicts (dispatch + DOM diff evidence)
				target: null
			});
		}
	}
	return steps;
}

/** Constraint-aware synthetic value (never real user data; sensitive values never read). */
function syntheticValueFor(element) {
	const attributes = element.attributes ?? {};
	const cap = Math.min(Number(attributes.maxlength) || 24, 64);
	const min = Math.max(Number(attributes.minlength) || 0, 0);
	const base = 'interaction-test-value';
	let value = base.slice(0, cap);
	if (value.length < min) value = value.padEnd(min, 'x').slice(0, Math.min(min, cap));
	const pattern = attributes.pattern ? new RegExp(`^(?:${attributes.pattern})$`) : null;
	if (pattern) {
		// honest: a synthetic value that cannot satisfy the pattern is skipped
		// rather than typed (a pattern-valid generator is out of scope).
		if (!pattern.test(value)) return null;
	}
	return value;
}

export { verbsForElement, MUTATING_VERBS };
