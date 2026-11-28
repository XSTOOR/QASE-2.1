/**
 * Per-element property assembly for the DOM Inspection Engine (Phase 3.2).
 *
 * Runs inside the inspected page (the COLLECT script in extract.js collects
 * raw facts); this module holds the pure, testable parts: accessible-name
 * computation, state derivation and SENSITIVE-VALUE REDACTION (Requirement:
 * no passwords, tokens, cookies, storage values — key names only).
 */

/** Attribute/value shapes that must never be recorded as-is. */
const SENSITIVE_ATTRIBUTE = /^(password|passwd|pass|secret|token|api[-_]?key|apikey|authorization|auth|bearer|credential|private[-_]?key|signature|session[-_]?id|session[-_]?token|csrf|xsrf|nonce|otp|pin)$/i;
const SENSITIVE_NAME = /password|secret|token|api[-_]?key|authorization|credential|private[-_]?key|client[-_]?secret|access[-_]?key|session[-_]?id|csrf|xsrf|otp|one[-_]?time|\bpin\b|credential/i;
const SENSITIVE_INPUT_TYPE = /^(password|hidden)$/i;

export const REDACTED = '••••••••';

/**
 * Redacts attribute maps: credential-shaped names lose their value, key
 * names survive. Pure, server-side — applied before storage.
 */
export function redactAttributes(attributes = {}, { inputType = '' } = {}) {
	const output = {};
	for (const [name, value] of Object.entries(attributes || {})) {
		if (isSensitiveAttributeName(name)) output[name] = REDACTED;
		else if (String(name).toLowerCase() === 'value' && valueMustBeRedacted({ inputType })) output[name] = REDACTED;
		else output[name] = value;
	}
	return output;
}

export function isSensitiveAttributeName(name) {
	return SENSITIVE_ATTRIBUTE.test(String(name)) || SENSITIVE_NAME.test(String(name));
}

/**
 * Input fields that must never carry a recorded value (Requirement 3: no
 * sensitive values). `hidden` inputs often carry tokens/csrf too.
 */
export function valueMustBeRedacted({ inputType = '', attributeName = '', name = '' } = {}) {
	if (SENSITIVE_INPUT_TYPE.test(String(inputType))) return true;
	if (SENSITIVE_NAME.test(String(name || ''))) return true;
	if (attributeName && isSensitiveAttributeName(attributeName)) return true;
	return false;
}

/**
 * Accessible-name computation, trimmed and capped (self-contained port of
 * the ordering used by pageAudit's label(): aria-label, then label content
 * or text, then value/alt/title/placeholder).
 */
export function accessibleName(element = {}) {
	const candidates = [
		element.ariaLabel,
		element.ariaLabelledby && `[aria-labelledby: ${element.ariaLabelledby}]`,
		element.text,
		element.value,
		element.alt,
		element.title,
		element.placeholder,
	];
	for (const candidate of candidates) {
		const trimmed = String(candidate ?? '').replace(/\s+/g, ' ').trim();
		if (trimmed) return trimmed.slice(0, 120);
	}
	return '';
}

/**
 * State booleans for the interactionState object (visibility + enabled +
 * readonly + checked/selected are Requirement 3 states).
 */
export function interactionState(raw = {}) {
	return {
		visible: Boolean(raw.visible),
		hidden: !Boolean(raw.visible),
		enabled: raw.disabled === true ? false : true,
		disabled: Boolean(raw.disabled),
		readonly: Boolean(raw.readonly),
		required: Boolean(raw.required),
		checked: raw.checked === undefined ? null : Boolean(raw.checked),
		selected: raw.selected === undefined ? null : Boolean(raw.selected),
		multiple: Boolean(raw.multiple),
	};
}
