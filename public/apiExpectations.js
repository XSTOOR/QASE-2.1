/**
 * UCB-10 (#24469) · API expectations — browser-safe input normalization.
 *
 * Shared by the launcher (public) and the server admission layer. The SHAPE is
 * validated here; the execution engine's own normalizeApiExpectation re-validates
 * every entry before it is used (defense in depth — nothing executes on this
 * module's word alone).
 *
 * Honesty contract:
 *   - An explicitly supplied value must be well-formed or the request is
 *     REFUSED (422) — junk is never silently dropped.
 *   - null/undefined/absent → undefined (field omitted, engine behavior
 *     unchanged: step 24.5 falls back to derived baseline validation).
 *   - Empty array → undefined (same as "no expectations" — NOT a refusal,
 *     matching the selection normalizers' empty-means-full-scan semantics).
 *
 * No imports — runs in the browser bundle and in node unit tests unchanged.
 */

export const API_EXPECTATIONS_MAX = 20;

const STATUS_RE = null; // statuses validated numerically below

/** One entry's field whitelist (extra keys are refused, not ignored). */
const ENTRY_KEYS = new Set(['id', 'url', 'expectedStatuses', 'expectedContentType', 'expectedFields']);

/**
 * Normalize raw apiExpectations input.
 * @returns {{valid: boolean, expectations?: Array<Object>, error?: string, omitted?: boolean}}
 */
export function normalizeApiExpectationsInput(raw) {
	if (raw === null || raw === undefined) return { valid: true, omitted: true };
	if (!Array.isArray(raw)) return { valid: false, error: 'apiExpectations must be an array of expectation objects.' };
	if (raw.length === 0) return { valid: true, omitted: true };
	if (raw.length > API_EXPECTATIONS_MAX) {
		return { valid: false, error: `apiExpectations supports at most ${API_EXPECTATIONS_MAX} entries (got ${raw.length}).` };
	}
	const expectations = [];
	for (let index = 0; index < raw.length; index++) {
		const entry = raw[index];
		const at = `apiExpectations[${index}]`;
		if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
			return { valid: false, error: `${at} must be an object.` };
		}
		for (const key of Object.keys(entry)) {
			if (!ENTRY_KEYS.has(key)) {
				return { valid: false, error: `${at} has an unsupported field "${key}".` };
			}
		}
		if (typeof entry.url !== 'string' || !entry.url.trim()) {
			return { valid: false, error: `${at}.url is required (a URL or path).` };
		}
		// URL/path sanity only — full resolution happens engine-side.
		try {
			// A bare path like /api/ok resolves against the placeholder base; a
			// full URL must parse on its own.
			if (/^https?:\/\//i.test(entry.url)) new URL(entry.url);
			else new URL(entry.url, 'http://qase.invalid');
		} catch {
			return { valid: false, error: `${at}.url is not a valid URL or path.` };
		}
		if (entry.id !== undefined && (typeof entry.id !== 'string' || !/^[\w.-]{1,80}$/.test(entry.id))) {
			return { valid: false, error: `${at}.id must match [\\w.-]{1,80}.` };
		}
		if (entry.expectedStatuses !== undefined) {
			if (!Array.isArray(entry.expectedStatuses) || entry.expectedStatuses.length === 0
				|| !entry.expectedStatuses.every(s => Number.isInteger(s) && s >= 100 && s <= 599)) {
				return { valid: false, error: `${at}.expectedStatuses must be a non-empty array of HTTP status codes (100-599).` };
			}
		}
		if (entry.expectedContentType !== undefined) {
			if (typeof entry.expectedContentType !== 'string' || !entry.expectedContentType.trim()) {
				return { valid: false, error: `${at}.expectedContentType must be a MIME type string.` };
			}
		}
		if (entry.expectedFields !== undefined) {
			if (!entry.expectedFields || typeof entry.expectedFields !== 'object' || Array.isArray(entry.expectedFields)) {
				return { valid: false, error: `${at}.expectedFields must be an object of field name → type.` };
			}
			for (const [name, type] of Object.entries(entry.expectedFields)) {
				if (!['array', 'number', 'boolean', 'string', 'object', 'null'].includes(type)) {
					return { valid: false, error: `${at}.expectedFields.${name} has an unsupported type "${String(type)}".` };
				}
			}
		}
		expectations.push({
			...(entry.id !== undefined ? { id: entry.id } : {}),
			url: entry.url.trim(),
			...(entry.expectedStatuses !== undefined ? { expectedStatuses: [...entry.expectedStatuses] } : {}),
			...(entry.expectedContentType !== undefined ? { expectedContentType: entry.expectedContentType } : {}),
			...(entry.expectedFields !== undefined ? { expectedFields: { ...entry.expectedFields } } : {}),
		});
	}
	return { valid: true, expectations };
}

/** True when the input normalizes to a concrete (non-omitted) expectation list. */
export function hasApiExpectations(raw) {
	const normalized = normalizeApiExpectationsInput(raw);
	return normalized.valid === true && normalized.omitted !== true;
}
