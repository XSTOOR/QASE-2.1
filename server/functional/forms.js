/**
 * Form validation testing (Phase 7.3, Requirement 8).
 *
 * Native browser constraint validation vs custom JS validation are
 * distinguished, never conflated. Submissions are validation-only by
 * default; an authorized window (permitWritesFor) is required before any
 * real submit. Synthetic data only.
 */

/**
 * Inspects a form's fields and derives validation scenarios: empty
 * required, invalid-format, out-of-bounds, over-length, missing selection,
 * plus one valid pass. Pure derivation from DOM properties.
 */
export function deriveFormScenarios(formElement, fields = []) {
	const scenarios = [];
	const required = fields.filter(f => f.required);
	for (const field of required) {
		scenarios.push({ kind: 'empty-required', field, expect: 'invalid + message' });
	}
	const typedInvalid = fields.filter(f => invalidatable(f));
	for (const field of typedInvalid) {
		scenarios.push({ kind: 'invalid-value', field, expect: 'invalid + message' });
	}
	const bounded = fields.filter(f => f.attributes?.min !== undefined || f.attributes?.max !== undefined || f.attributes?.maxlength !== undefined);
	for (const field of bounded) {
		scenarios.push({ kind: 'out-of-bounds', field, expect: 'invalid + message' });
	}
	const unselectedRequired = fields.filter(f => f.required && ['select', 'radio'].includes(f.elementType));
	for (const field of unselectedRequired) {
		scenarios.push({ kind: 'missing-selection', field, expect: 'invalid + message' });
	}
	if (fields.length) scenarios.push({ kind: 'valid-submission', field: null, expect: 'valid form passes validation' });
	return scenarios;
}

function invalidatable(field) {
	return ['email', 'url', 'number', 'tel', 'date'].includes(String(field.inputType ?? '').toLowerCase());
}

/**
 * evaluateNativeValidation(page, selector) — reads the LIVE browser
 * constraint state of a field. Returns { valid, failedConstraints } from
 * the real ValidityState, plus the browser's own message.
 */
export async function evaluateNativeValidation(page, selector) {
	return page.evaluate(sel => {
		const el = document.querySelector(sel);
		if (!el || !el.validity) return { valid: true, failedConstraints: [], message: null, exists: false };
		const failedConstraints = Object.keys(ValidityState.prototype).filter(key => el.validity[key] === true);
		return { valid: el.validity.valid, failedConstraints, message: el.validationMessage || null, exists: true };
	}, selector).catch(() => ({ valid: true, failedConstraints: [], message: null, exists: false }));
}

/**
 * Finds the validation message shown for a field: native
 * (el.validationMessage) or custom (associated elements via
 * aria-describedby / label sibling). Never conflates the two.
 */
export async function findFieldMessage(page, selector) {
	return page.evaluate(sel => {
		const el = document.querySelector(sel);
		if (!el) return { found: false, native: null, custom: null, associated: false };
		const native = el.validationMessage || null;
		let custom = null;
		let associated = false;
		const describedBy = el.getAttribute('aria-describedby');
		if (describedBy) {
			const helper = document.getElementById(describedBy);
			if (helper && helper.textContent.trim()) { custom = helper.textContent.trim().slice(0, 200); associated = true; }
		}
		if (!custom) {
			const label = el.labels?.[0] || document.querySelector(`label[for="${el.id}"]`);
			if (label) {
				const errorElement = label.querySelector('[role="alert"], .error, .invalid-feedback');
				if (errorElement && errorElement.textContent.trim()) { custom = errorElement.textContent.trim().slice(0, 200); associated = true; }
			}
		}
		if (!custom) {
			const sibling = el.parentElement?.querySelector('[role="alert"], .error, .invalid-feedback');
			if (sibling && sibling.textContent.trim()) { custom = sibling.textContent.trim().slice(0, 200); associated = true; }
		}
		return { found: Boolean(native || custom), native, custom, associated };
	}, selector).catch(() => ({ found: false, native: null, custom: null, associated: false }));
}

/**
 * Whether a form submission is authorized right now. The engine passes its
 * authorization-window state; without it, submits are validation-only and
 * reported as skipped-with-reason, never silently performed.
 */
export function submissionAuthorized({ authorizedWindow } = {}) {
	return Boolean(authorizedWindow);
}

/**
 * validateFormFieldResult({ expected, native, message, associated }) —
 * verdict for one form-field scenario.
 */
export function validateFormFieldResult({ expected, native, message, associated }) {
	if (expected !== 'invalid + message') return { status: 'inconclusive', reason: 'unknown expectation' };
	if (!native || !native.exists) return { status: 'inconclusive', reason: 'field not found or not a validated input' };
	const invalid = native.valid === false;
	const hasMessage = Boolean(message?.native || message?.custom);
	const messageSource = message?.native ? 'browser-native' : (message?.custom ? 'custom-js' : null);
	if (invalid && hasMessage) {
		return { status: 'passed', invalid: true, messageSource, associated: Boolean(associated), reason: `Field correctly invalid (${native.failedConstraints.join(', ')}) with a ${messageSource} message` };
	}
	if (invalid && !hasMessage) {
		return { status: 'failed', invalid: true, messageSource: null, reason: 'Field is invalid but NO validation message is shown to the user' };
	}
	if (!invalid && expected === 'invalid + message') {
		return { status: 'failed', invalid: false, reason: 'Field accepted a value that should have been rejected' };
	}
	return { status: 'inconclusive', reason: 'native validity could not be determined' };
}
