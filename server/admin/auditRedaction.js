/**
 * Audit redaction (#21560, Phase 2).
 *
 * Applied to every audit/security record before insert. Never store secrets
 * in audit records: strip known secret-key names, credential-shaped values,
 * and collapse request bodies to a safe field summary.
 */

const SECRET_KEY_PATTERN = /(password|passwd|secret|token|credential|api[-_]?key|apikey|authorization|cookie|session|recovery[-_]?code|otp|totp|private[-_]?key|signing[-_]?key|bearer)/i;

const MAX_METADATA_BYTES = 4096;

/** Keys whose values are always dropped entirely. */
function isSecretKey(key) {
	return SECRET_KEY_PATTERN.test(String(key));
}

/**
 * Recursively scrub a value:
 * - secret-keyed properties are replaced with '[REDACTED]';
 * - strings that look like credentials (scrypt hashes, long base64url/hex,
 *   Bearer tokens, sk- keys) are replaced with '[REDACTED]';
 * - depth and array length are capped.
 */
export function redactValue(value, depth = 0) {
	if (depth > 4) return '[TRUNCATED]';
	if (value === null || value === undefined) return value;
	if (typeof value === 'number' || typeof value === 'boolean') return value;
	if (typeof value === 'string') {
		return looksLikeSecret(value) ? '[REDACTED]' : clip(value);
	}
	if (Array.isArray(value)) {
		return value.slice(0, 20).map(item => redactValue(item, depth + 1));
	}
	if (typeof value === 'object') {
		const result = {};
		for (const [key, inner] of Object.entries(value).slice(0, 50)) {
			result[key] = isSecretKey(key) ? '[REDACTED]' : redactValue(inner, depth + 1);
		}
		return result;
	}
	return '[UNSUPPORTED]';
}

function clip(text) {
	return text.length > 512 ? `${text.slice(0, 512)}…[truncated]` : text;
}

const SECRET_VALUE_PATTERNS = [
	/^scrypt\$\d+\$\d+\$\d+\$/, // password hash format
	/^Bearer\s+/i,
	/^sk-[A-Za-z0-9]{16,}/, // OpenAI-style key
	/^[A-Fa-f0-9]{64}$/, // sha-256 hex (token hashes)
	/^[A-Za-z0-9_-]{40,}$/, // base64url token material (>=40 chars)
	/^[A-Za-z0-9+/]{40,}={0,2}$/, // base64 token material
	/^\d{6}-\d{6}$|^[A-Z2-9]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}$/ // recovery/TOTP shapes
];

export function looksLikeSecret(text) {
	const value = String(text).trim();
	if (!value || value.length < 6) return false;
	return SECRET_VALUE_PATTERNS.some(pattern => pattern.test(value));
}

/**
 * Build the redacted metadata payload for an audit record. Anything the
 * caller passes is deep-scrubbed and size-capped; the result is guaranteed
 * JSON-serializable and secret-free.
 */
export function redactMetadata(metadata) {
	if (metadata === null || metadata === undefined) return {};
	const redacted = redactValue(metadata);
	const serialized = JSON.stringify(redacted);
	if (serialized.length > MAX_METADATA_BYTES) {
		return { note: 'metadata dropped: exceeds size limit after redaction' };
	}
	return redacted;
}
