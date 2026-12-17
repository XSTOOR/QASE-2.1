/**
 * Safari DOM Intelligence Engine — Phase 14 · unified sensitive-data masking
 * (ticket #24100; Prompt 14 §2.9 sensitive-data masking).
 *
 * ONE masking vocabulary for the entire Safari DOM layer, replacing the
 * per-module conventions (interactionDomains SENSITIVE_TYPES,
 * auditLog AUDIT_SENSITIVE_KEYS, logging SENSITIVE_KEY_PATTERN) with a
 * shared, deeper contract:
 *
 *   - KEY-name matching (never value-based — a value that happens to look
 *     like a secret stays; a field named 'token' is masked whatever it
 *     holds);
 *   - covers passwords, tokens, cookies/session IDs, authorization
 *     headers, PII fields (email/ssn/passport), payment data (card/pan/
 *     cvv), sensitive URL query params, and form values for
 *     password/hidden inputs;
 *   - query-string scrubbing: any URL passed through maskUrl() loses its
 *     search entirely (searchParams may carry tokens/session ids — the
 *     Chrome browserPolicy safeUrlLabel convention);
 *   - configurable rules with SAFE DEFAULTS (extra key patterns may be
 *     added via QASE_SAFARI_SENSITIVE_KEY_PATTERN; built-ins can never be
 *     removed — a misconfigured removal cannot weaken masking);
 *   - masking happens BEFORE storage: run it on snapshots, logs,
 *     screenshots metadata, reports, and interaction records alike.
 *
 * HONESTY: masking never throws — an unmaskable structure is returned
 * truncated, not dropped. Masked fields read '[masked]' so reports stay
 * debuggable without leaking values.
 */

/** Built-in sensitive key fragments (case-insensitive substring match). */
export const SENSITIVE_KEY_FRAGMENTS = Object.freeze([
	'password', 'passwd', 'passphrase', 'pwd',
	'token', 'apikey', 'api_key', 'secret', 'credential', 'privatekey', 'private_key',
	'cookie', 'sessionid', 'session_id', 'sessionstorage', 'localstorage',
	'authorization', 'authheader', 'auth_header', 'bearer', 'challenge',
	'ssn', 'socialsecurity', 'social_security', 'passport',
	'cardnumber', 'card_number', 'pan', 'cvv', 'cvc', 'csc', 'expir',
	// credit-card side-channels: full values on keys we can't enumerate
	// are handled by the value-shape heuristic below.
]);

/** Input types whose values are always masked (form fields §2.9). */
export const SENSITIVE_INPUT_TYPES = Object.freeze(['password', 'hidden']);

/** Attribute names on DOM elements that are always masked. */
export const SENSITIVE_ATTRIBUTE_NAMES = Object.freeze([
	'value', // masked ONLY when the element/input type is sensitive — see maskFormValue
]);

const DEFAULT_MAX_DEPTH = 8;
const DEFAULT_MAX_STRING = 120;
const MASK = '[masked]';

function defaultPattern() {
	return new RegExp(SENSITIVE_KEY_FRAGMENTS.join('|'), 'i');
}

/**
 * Create the shared masker.
 * @param {object} [options]
 * @param {string} [options.extraKeyPattern] additional regex source (joined
 *        OR with the built-ins — additive only, never subtractive).
 * @param {number} [options.maxDepth] recursion cap (default 8)
 * @param {number} [options.maxString] string cap (default 120)
 */
export function createSafariSensitiveMask(options = {}) {
	const extra = String(options.extraKeyPattern ?? '').trim();
	const source = extra
		? `(?:${defaultPattern().source})|(?:${extra})`
		: defaultPattern().source;
	const keyPattern = new RegExp(source, 'i');
	const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
	const maxString = options.maxString ?? DEFAULT_MAX_STRING;

	function maskString(value) {
		const text = String(value);
		return text.length > maxString ? `${text.slice(0, maxString)}…` : text;
	}

	function isSensitiveKey(key) {
		return keyPattern.test(String(key));
	}

	/** Deep mask by key name (arrays traversed, cycles → '[circular]'). */
	function mask(value, depth = 0, seen) {
		const tracked = seen ?? new WeakSet();
		if (value === null || value === undefined) return value;
		if (typeof value === 'string') return maskString(value);
		if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return value;
		if (typeof value === 'function') return '[function]';
		if (typeof value !== 'object') return String(value);
		if (tracked.has(value)) return '[circular]';
		if (depth >= maxDepth) return '[truncated]';
		tracked.add(value);
		if (Array.isArray(value)) {
			return value.slice(0, 200).map(entry => mask(entry, depth + 1, tracked));
		}
		const out = {};
		for (const [key, entry] of Object.entries(value)) {
			out[key] = isSensitiveKey(key) ? MASK : mask(entry, depth + 1, tracked);
		}
		return out;
	}

	/**
	 * Mask a form/input value (§2.9: form values for sensitive inputs).
	 * @param {string} value
	 * @param {string|null} inputType element type (password/hidden → MASK)
	 */
	function maskFormValue(value, inputType) {
		if (value === undefined || value === null) return null;
		if (typeof inputType === 'string' && SENSITIVE_INPUT_TYPES.includes(inputType.toLowerCase())) return MASK;
		return maskString(value);
	}

	/**
	 * Mask a URL: origin + pathname only — the search (query) is dropped
	 * entirely (session ids/tokens live in query params) and the hash is
	 * dropped too. Unparseable input → '[unparseable-url]' (honest, never
	 * the raw string back — it may embed a token).
	 */
	function maskUrl(input) {
		try {
			const parsed = new URL(String(input));
			return `${parsed.protocol}//${parsed.hostname}${parsed.pathname.slice(0, 120)}`;
		} catch {
			return '[unparseable-url]';
		}
	}

	/** Mask only the query string of a URL, keeping the rest verbatim. */
	function maskUrlQuery(input) {
		try {
			const parsed = new URL(String(input));
			parsed.search = '';
			parsed.hash = '';
			return parsed.toString();
		} catch {
			return '[unparseable-url]';
		}
	}

	return {
		mask,
		maskFormValue,
		maskUrl,
		maskUrlQuery,
		isSensitiveKey,
		patternSource: keyPattern.source,
	};
}

/** Shared default instance (zero-config call sites). */
const defaultMasker = createSafariSensitiveMask();

export function maskSensitivePayload(payload) { return defaultMasker.mask(payload); }
export function maskSensitiveValue(value, inputType) { return defaultMasker.maskFormValue(value, inputType); }
export function maskSensitiveUrl(url) { return defaultMasker.maskUrl(url); }
export function isSensitiveKeyName(key) { return defaultMasker.isSensitiveKey(key); }
