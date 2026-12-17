/**
 * Phase 10N · #24357 — API response validation.
 *
 * Per-endpoint expected status, content type, JSON parse success and
 * field/value checks, evaluated against response records captured from the
 * REAL Edge session. Expected schemas are supplied EXPLICITLY per run
 * (apiExpectations) — never assumed. Unconfigured endpoints are never
 * schema-validated. Response bodies are never stored: validation works on
 * metadata (status, content-type) plus an explicitly-bounded, immediately
 * discarded JSON parse for field checks, mirroring server/qa/runtimePolicy.js
 * checkResponse() semantics (≤32KB, application/json, no compression, size
 * verified) so no body is retained.
 */

const SEVERITY_BY_STATUS = status => (status >= 500 ? 'high' : 'medium');

/** Normalize one raw expectation into a validated shape (or { invalid }). */
export function normalizeApiExpectation(raw, index = 0) {
	const error = message => ({ invalid: true, index, message });
	if (!raw || typeof raw !== 'object') return error('expectation must be an object');
	let urlPath;
	if (typeof raw.url !== 'string') return error('expectation.url is required');
	try {
		const parsed = new URL(raw.url, 'http://qase.invalid');
		urlPath = parsed.pathname;
	} catch { return error('expectation.url is not a valid URL'); }
	const expectation = {
		id: typeof raw.id === 'string' && /^[\w.-]{1,80}$/.test(raw.id) ? raw.id : `api-${index + 1}`,
		urlPath,
		origin: null, // filled by caller when origin matching matters
		expectedStatuses: Array.isArray(raw.expectedStatuses) && raw.expectedStatuses.every(s => Number.isInteger(s) && s >= 100 && s <= 599) && raw.expectedStatuses.length ? raw.expectedStatuses : null,
		expectedContentType: typeof raw.expectedContentType === 'string' && raw.expectedContentType ? raw.expectedContentType.split(';')[0].toLowerCase() : null,
		expectedFields: raw.expectedFields && typeof raw.expectedFields === 'object' && !Array.isArray(raw.expectedFields) ? raw.expectedFields : null,
	};
	if (expectation.expectedFields) {
		for (const [name, type] of Object.entries(expectation.expectedFields)) {
			if (!['array', 'number', 'boolean', 'string', 'object', 'null'].includes(type)) return error(`expectedFields.${name} has an unsupported type "${type}"`);
		}
	}
	if (raw.expectedStatuses !== undefined && !expectation.expectedStatuses) return error('expectedStatuses must be an array of HTTP status codes');
	return expectation;
}

const typeOf = value => value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;

/**
 * Validate captured response records against configured expectations.
 * Each record: { url, status, contentType?, durationMs?, body? } — body is
 * OPTIONAL and only honored for bounded JSON checks; records NEVER gain a
 * body here.
 */
export function validateApiResponses(responseRecords = [], expectations = [], options = {}) {
	const normalized = expectations.map((raw, i) => normalizeApiExpectation(raw, i)).filter(e => !e.invalid);
	const invalid = expectations.map((raw, i) => normalizeApiExpectation(raw, i)).filter(e => e.invalid);
	const results = [];
	const findings = [];

	for (const expectation of normalized) {
		// Match captured responses by path (query-insensitive — query strings
		// are masked in records anyway).
		const matching = responseRecords.filter(record => {
			if (!record?.url || typeof record.url !== 'string') return false;
			let path;
			try { path = new URL(record.url, 'http://qase.invalid').pathname; } catch { return false; }
			return path === expectation.urlPath;
		});

		if (matching.length === 0) {
			// Unobserved expectation — honest, not a failure.
			results.push({ expectationId: expectation.id, urlPath: expectation.urlPath, status: 'not-observed', note: 'No matching request was observed in this session.' });
			continue;
		}

		for (const record of matching.slice(0, 20)) {
			const result = { expectationId: expectation.id, urlPath: expectation.urlPath, status: 'pass', checks: {} };

			// Status expectation
			if (expectation.expectedStatuses) {
				const ok = expectation.expectedStatuses.includes(record.status);
				result.checks.status = { expected: expectation.expectedStatuses, actual: record.status, ok };
				if (!ok) {
					result.status = 'fail';
					findings.push({
						category: 'api-response',
						severity: SEVERITY_BY_STATUS(record.status ?? 500),
						kind: 'api-response-failure',
						message: `API response status ${record.status} not in expected set [${expectation.expectedStatuses.join(', ')}] — ${expectation.urlPath}.`,
						evidence: { urlPath: expectation.urlPath, status: record.status, expected: expectation.expectedStatuses },
					});
				}
			}

			// Content-type expectation
			if (expectation.expectedContentType) {
				const actual = String(record.contentType ?? '').split(';')[0].trim().toLowerCase() || null;
				const ok = actual === expectation.expectedContentType;
				result.checks.contentType = { expected: expectation.expectedContentType, actual, ok };
				if (!ok) {
					result.status = 'fail';
					findings.push({
						category: 'api-response',
						severity: 'medium',
						kind: 'api-response-failure',
						message: `API response content type "${actual ?? 'unknown'}" does not match expected "${expectation.expectedContentType}" — ${expectation.urlPath}.`,
						evidence: { urlPath: expectation.urlPath, contentType: actual, expected: expectation.expectedContentType },
					});
				}
			}

			// JSON parse + field expectations — ONLY when a bounded body was
			// explicitly captured by the caller (QA live diagnostics capture
			// metadata only; bodies never persist).
			if (expectation.expectedFields) {
				if (record.jsonParse !== undefined) {
					result.checks.jsonParse = { ok: record.jsonParse === true, note: record.jsonParse === true ? 'parsed' : 'malformed JSON' };
					if (record.jsonParse !== true) {
						result.status = 'fail';
						findings.push({
							category: 'api-response',
							severity: 'high',
							kind: 'api-response-failure',
							message: `Malformed JSON response — ${expectation.urlPath}.`,
							evidence: { urlPath: expectation.urlPath, jsonParse: false },
						});
					}
				}
				if (record.parsedFields) {
					for (const [name, expectedType] of Object.entries(expectation.expectedFields)) {
						const ok = record.parsedFields[name] === expectedType;
						result.checks[`field:${name}`] = { expected: expectedType, actual: record.parsedFields[name] ?? 'missing', ok };
						if (!ok) {
							result.status = 'fail';
							findings.push({
								category: 'api-response',
								severity: 'medium',
								kind: 'api-response-failure',
								message: `Field "${name}" is ${record.parsedFields[name] ?? 'missing'} (expected ${expectedType}) — ${expectation.urlPath}.`,
								evidence: { urlPath: expectation.urlPath, field: name, expectedType, actualType: record.parsedFields[name] ?? 'missing' },
							});
						}
					}
				} else if (record.jsonParse === undefined) {
					result.checks.fields = { ok: null, note: 'Field validation skipped — response body not captured (metadata-only validation).' };
				}
			}

			results.push(result);
		}
	}

	return {
		results,
		findings,
		invalidExpectations: invalid,
		configured: normalized.length,
		observed: results.filter(r => r.status !== 'not-observed').length,
		passed: results.filter(r => r.status === 'pass').length,
		failed: results.filter(r => r.status === 'fail').length,
	};
}

/**
 * Bounded, never-persisted field-type extraction from a live Playwright
 * Response — the SAME guards as runtimePolicy.checkResponse (≤32KB,
 * application/json, identity encoding) so no body is ever retained.
 */
export async function inspectResponseMetadata(response, { maxBodyBytes = 32768 } = {}) {
	const headers = response?.headers?.() ?? {};
	const contentType = String(headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
	const status = response?.status?.() ?? null;
	const out = { contentType: contentType || null, status, jsonParse: undefined, parsedFields: undefined };
	if (contentType !== 'application/json') return out;
	const length = Number(headers['content-length']);
	if (!Number.isInteger(length) || length < 1 || length > maxBodyBytes) return out;
	if (headers['content-encoding'] && headers['content-encoding'] !== 'identity') return out;
	try {
		// #24929: sizes() parity with runtimePolicy.checkResponse — the CDP
		// body size is the authoritative check (headers can lie); the
		// body-length comparison below is the FALLBACK only when sizes()
		// itself is unavailable or fails (matches checkResponse's gap
		// semantics: a sizes mismatch is a refusal, never a fallback).
		let verifiedVia = 'sizes';
		let sizeCheckRan = false;
		let sizeVerified = false;
		try {
			const sizes = await response.request().sizes();
			sizeCheckRan = true;
			sizeVerified = sizes?.responseBodySize === length;
		} catch { sizeCheckRan = false; }
		const body = await response.body();
		if (sizeCheckRan) {
			if (!sizeVerified) return out; // sizes() answered and disagrees — honest refusal
		} else {
			verifiedVia = 'body-length';
		}
		if (body.length !== length) return out;
		out.verifiedVia = verifiedVia;
		const data = JSON.parse(body.toString('utf8')); // discarded after this function
		out.jsonParse = true;
		const fields = {};
		for (const [name, value] of Object.entries(data ?? {})) fields[name] = typeOf(value);
		out.parsedFields = fields;
	} catch {
		out.jsonParse = false;
	}
	return out; // body NEVER returned
}
