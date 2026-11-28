/**
 * Phase 11 (#21820): pattern-based sensitive-value redaction for QA evidence.
 *
 * The session vault (`server/secrets.js` redact) masks values QASE itself
 * stored (typed credentials). This module catches what the vault cannot know:
 * password-ish attribute names, token-like values, authorization headers and
 * URL query parameters that pages leak into the page log, DOM attributes, and
 * element detail. Applied BEFORE any value becomes a finding's element detail
 * or evidence ref — the deep-scan test asserts nothing sensitive survives.
 *
 * No dependencies; deterministic; cheap (single-pass regex per string).
 */

const MASK = '«redacted»';

/** Attribute / property / field names whose VALUE is always sensitive. */
const SENSITIVE_NAME = /(?:^|[-_\s])(?:pass(?:word|phrase)?|pwd|secret|token|api[_-]?key|apikey|auth(?:oriz(?:ation|e)|entication)?|bearer|cookie|session(?:[_-]?id)?|csrf|xsrf|refresh[_-]?token|access[_-]?token|private[_-]?key|credential)(?:$|[-_\s])/i;

/** Standalone query-string key names whose value must be dropped. */
const SENSITIVE_QUERY = /^(?:pass(?:word|phrase)?|pwd|secret|token|api[_-]?key|apikey|auth|authorization|session(?:[_-]?id)?|sessionid|csrf|xsrf|access[_-]?token|refresh[_-]?token|sig|signature|key)$/i;

/** Token-like literals: long base64/hex/JWT-ish runs that are not normal words. */
const TOKEN_LIKE = /(?<![A-Za-z0-9+/_-])(?:[A-Za-z0-9+/_-]{40,}={0,2}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}|[a-f0-9]{32,}|Bearer\s+[A-Za-z0-9._~+/=-]{16,}|(?:Basic|Apikey)\s+[A-Za-z0-9+/=]{16,})(?![A-Za-z0-9+/_-])/g;

/** password=… / token: … / api_key … inline pairs in free text (incl. query style). */
const INLINE_SECRET = /\b(pass(?:word|phrase)?|pwd|secret|token|api[_-]?key|apikey|session(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth|authorization|credential|cookie|csrf|xsrf|sig|signature|key)\b(\s*[:=]\s*)(["'`]?)(?!\s*«redacted»)([^"'`\s,;&}]{3,})\3/gi;

const REDACTED_QUERY_KEYS = new Set([
	'token', 'password', 'secret', 'api_key', 'apikey', 'access_token', 'refresh_token',
	'auth', 'authorization', 'session_id', 'sessionid', 'csrf', 'sig', 'signature', 'key'
]);

const string = value => (typeof value === 'string' ? value : undefined);

/**
 * Redact token-like values in free text (error messages, console lines).
 * Short words, URLs and normal prose are untouched.
 */
export function redactText(value, maxLength = 4000) {
	const input = string(value);
	if (!input) return input;
	let output = input.replace(TOKEN_LIKE, MASK);
	output = output.replace(INLINE_SECRET, (full, name, sep, quote, val) => `${name}${sep}${quote}${MASK}${quote}`);
	if (output.length > maxLength) output = output.slice(0, maxLength);
	return output;
}

/**
 * Redact an attribute/property/field VALUE when its NAME is sensitive.
 * Returns the masked value or undefined when nothing was passed.
 */
export function redactNamedValue(name, value) {
	if (value === undefined || value === null || value === true || value === false) return value;
	const key = string(name);
	if (key && SENSITIVE_NAME.test(key) && String(value).length > 0) return MASK;
	return value;
}

/**
 * Sanitize a URL for evidence: drop sensitive query parameters, mask
 * token-like path segments and keep the rest intact (engineers need the
 * endpoint, not the credentials).
 */
export function redactUrl(value, maxLength = 500) {
	const input = string(value);
	if (!input) return input;
	let safe = input;
	try {
		const parsed = new URL(input);
		for (const [key] of parsed.searchParams) {
			if (SENSITIVE_QUERY.test(key)) parsed.searchParams.set(key, MASK);
		}
		safe = decodeURIComponent(parsed.toString());
	} catch {
		// Not a parseable absolute URL: apply the plain text rules and return.
		return redactText(safe, maxLength);
	}
	return redactText(safe, maxLength);
}

/**
 * Build a sanitized element-attributes record: sensitive names masked,
 * everything length-capped, non-string primitives stringified only when the
 * name matters (checked/aria-* booleans).
 */
export function redactAttributes(attributes = {}) {
	if (!attributes || typeof attributes !== 'object') return {};
	const output = {};
	for (const [name, value] of Object.entries(attributes).slice(0, 24)) {
		const masked = redactNamedValue(name, value);
		if (masked === undefined) continue;
		output[String(name).slice(0, 64)] = typeof masked === 'string' ? redactText(masked, 300) : masked;
	}
	return output;
}

/**
 * Sanitize a network request/response record for evidence storage:
 * keeps method, status, resourceType and a sanitized URL; never keeps
 * headers, bodies or cookies.
 */
export function redactNetworkRecord(record = {}) {
	const url = redactUrl(record.url);
	if (!url) return undefined;
	return {
		url,
		method: string(record.method)?.slice(0, 16),
		status: typeof record.status === 'number' ? record.status : undefined,
		resourceType: string(record.resourceType)?.slice(0, 24),
		failure: record.failure ? redactText(String(record.failure), 200) : undefined,
		ts: typeof record.ts === 'number' ? record.ts : undefined
	};
}

export const REDACT_MASK = MASK;
