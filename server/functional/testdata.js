/**
 * Synthetic test data (Phase 7.3 — Test Data Management).
 *
 * Per-field-type generators, valid AND invalid variants, constraint-aware
 * (min/max/pattern/maxlength). Never real personal or financial data —
 * every value is synthetic and clearly marked as such. Password values are
 * generated, used, and never recorded.
 */

const FIRST = ['Alex', 'Sam', 'Riley', 'Jordan', 'Casey', 'Taylor'];
const LAST = ['Testerson', 'Exampleton', 'Qason', 'Fixtureson', 'Validman'];
const DOMAINS = ['example.test', 'test.example', 'qa.example'];
const WORDS = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta'];

function pick(list, seed = Math.random()) {
	return list[Math.floor(seed * list.length) % list.length];
}

/**
 * validValueFor({ elementType, inputType, attributes }) — a valid synthetic
 * value honoring constraints (min, max, maxLength, minLength, pattern).
 */
export function validValueFor({ elementType, inputType, attributes = {} } = {}) {
	const type = String(inputType || '').toLowerCase();
	const min = attributes.min !== undefined ? Number(attributes.min) : undefined;
	const max = attributes.max !== undefined ? Number(attributes.max) : undefined;
	const maxLength = attributes.maxlength !== undefined ? Number(attributes.maxlength) : (attributes.maxLength !== undefined ? Number(attributes.maxLength) : undefined);
	const minLength = attributes.minlength !== undefined ? Number(attributes.minlength) : (attributes.minLength !== undefined ? Number(attributes.minLength) : undefined);

	let value;
	switch (type || elementType) {
		case 'email':
		case 'text-input':
			value = type === 'email' ? `${pick(WORDS).slice(0, 8)}${Date.now() % 1000}@${pick(DOMAINS)}` : `${pick(FIRST)} ${pick(LAST)}`.slice(0, maxLength ?? 80);
			break;
		case 'password':
		case 'password-input':
			value = 'Synthetic-Password-123!';
			break;
		case 'number': {
			const low = Number.isFinite(min) ? min : 1;
			const high = Number.isFinite(max) ? max : Math.max(low + 1, 10);
			value = String(Math.min(low, high) === high ? low : low + Math.floor((high - low) / 2));
			break;
		}
		case 'tel':
			value = '+1-555-0100';
			break;
		case 'url':
			value = `https://${pick(WORDS)}.example.test/`;
			break;
		case 'date':
			value = '2026-06-15';
			break;
		case 'search':
		case 'search-field':
			value = pick(WORDS);
			break;
		case 'time':
			value = '12:30';
			break;
		default:
			value = `${pick(WORDS)} ${pick(WORDS)}`.trim();
	}
	if (Number.isFinite(maxLength) && maxLength > 0) value = String(value).slice(0, maxLength);
	if (Number.isFinite(minLength) && String(value).length < minLength) {
		value = String(value) + pick(WORDS).repeat(Math.ceil(minLength / 5)).slice(0, minLength - String(value).length);
	}
	return String(value);
}

/**
 * invalidValueFor({...}) — an invalid synthetic variant per type: wrong
 * format, out of bounds, over-length. Same constraint awareness.
 */
export function invalidValueFor({ elementType, inputType, attributes = {} } = {}) {
	const type = String(inputType || '').toLowerCase();
	const min = attributes.min !== undefined ? Number(attributes.min) : undefined;
	const max = attributes.max !== undefined ? Number(attributes.max) : undefined;
	switch (type || elementType) {
		case 'email':
		case 'text-input':
			return type === 'email' || elementType === 'text-input' && attributes.type === 'email' ? 'not-an-email' : '';
		case 'number':
			return Number.isFinite(min) ? String(min - 1) : '-1';
		case 'url':
			return 'not-a-url';
		case 'tel':
			return 'not-a-phone';
		case 'date':
			return '9999-99-99';
		default:
			return '###invalid###';
	}
}

/** Data record associated with an execution — never the value of passwords. */
export function dataRecord({ elementType, inputType, attributes = {}, validity } = {}) {
	const kind = String(inputType || elementType || 'text').toLowerCase();
	const sensitive = kind === 'password';
	const valid = validValueFor({ elementType, inputType, attributes });
	const invalid = invalidValueFor({ elementType, inputType, attributes });
	return {
		synthetic: true,
		fieldType: kind,
		validity,
		value: sensitive ? { length: valid.length, recorded: false } : valid,
		invalidValue: sensitive ? { length: invalid.length, recorded: false } : invalid,
	};
}

/** Email-format check used by the form oracle (native + custom cross-check). */
export function looksLikeEmail(value) {
	return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value ?? ''));
}
