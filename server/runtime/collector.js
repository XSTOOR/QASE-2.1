/**
 * Runtime diagnostics collector (DOM Intelligence Engine Phase 9, #22033).
 *
 * Converts the QA browser layer's existing per-page log shape
 * (log.console, log.pageErrors, log.failedRequests, log.responses — captured
 * by qa/browser.js openPage) into structured diagnostic records with
 * timestamps, step association, and mandatory sensitive-data masking.
 *
 * Sensitive masking is applied at CONVERSION time so no un-masked value can
 * survive into any persisted record or model-bound context. The page log
 * itself stores only URLs/statuses/methods already (the bridge never records
 * headers or bodies), but console text and page error messages can embed
 * tokens, secrets, and personal data — those pass through maskSensitive().
 */

const SENSITIVE_TEXT_PATTERNS = [
	/[A-Za-z0-9_-]{24,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, // JWT-shaped
	/\b(?:Bearer|Basic)\s+[A-Za-z0-9\-._~+/=]{8,}/gi, // auth header values
	/\b(?:authorization|cookie|set-cookie|x-api-key|api[-_]?key|token|secret|password)\b\s*[:=]\s*["']?([^\s"']{4,})/gi, // key: value forms
	/\bsk-[A-Za-z0-9]{16,}\b/g, // API key shaped
	/[A-Za-z0-9+/]{32,}={0,2}/g, // long base64/hex blobs (aggressive, last)
];

const MASK = '••••••••';

/** Masks sensitive-looking substrings in arbitrary text. Idempotent (masked text does not re-match). */
export function maskSensitive(text, { maxTextLength = 1000 } = {}) {
	let value = String(text ?? '').slice(0, maxTextLength);
	for (const pattern of SENSITIVE_TEXT_PATTERNS) {
		value = value.replace(pattern, (match, group) => {
			// key: value form — keep the key name visible, mask only the value.
			// NOTE: for patterns without a capture group the second replace arg is
			// the match OFFSET (a number), not undefined — check the type explicitly.
			if (typeof group === 'string') {
				const index = match.indexOf(group);
				return match.slice(0, index) + MASK;
			}
			return MASK;
		});
	}
	return value;
}

/** Truncates a URL, masking query parameters whose names look sensitive. */
export function maskUrl(url) {
	if (typeof url !== 'string' || url.length === 0) return null;
	try {
		const parsed = new URL(url);
		for (const [name] of parsed.searchParams) {
			if (/token|key|secret|password|auth|session|sid|jwt/i.test(name)) parsed.searchParams.set(name, MASK);
		}
		return String(parsed).slice(0, 300);
	} catch {
		return url.slice(0, 300);
	}
}

const DEFAULT_COLLECTOR_LIMITS = {
	maxConsoleRecords: 200,
	maxErrorRecords: 100,
	maxRequestRecords: 400,
	maxTextLength: 1000,
};

/**
 * Converts one browser-layer page log into structured diagnostic records.
 * Pure function (no page access) — the engine passes the log it captured.
 * Returns { records, summary, dropped } — never throws.
 */
export function collectRuntimeRecords(log, { stepId = null, limits = {} } = {}) {
	const effective = { ...DEFAULT_COLLECTOR_LIMITS, ...limits };
	const records = [];
	const summary = {
		requests: 0, failedRequests: 0, consoleErrors: 0, consoleWarnings: 0,
		runtimeExceptions: 0, slowResponses: 0, informational: 0, dropped: 0,
	};
	if (!log || typeof log !== 'object') return { records, summary };

	const add = (record) => {
		if (records.length >= effective.maxConsoleRecords + effective.maxErrorRecords + effective.maxRequestRecords) {
			summary.dropped += 1;
			return;
		}
		records.push(record);
	};

	// Console messages (error + warning only — the bridge filters already).
	let consoleCount = 0;
	for (const entry of Array.isArray(log.console) ? log.console : []) {
		if (consoleCount >= effective.maxConsoleRecords) { summary.dropped += 1; continue; }
		consoleCount += 1;
		const isError = entry.type === 'error';
		if (isError) summary.consoleErrors += 1; else summary.consoleWarnings += 1;
		add({
			kind: isError ? 'console-error' : 'console-warning',
			ts: entry.ts ?? null,
			stepId,
			url: entry.location ? maskUrl(entry.location) : null,
			text: maskSensitive(entry.text, { maxTextLength: effective.maxTextLength }),
			severity: isError ? 'medium' : 'low',
		});
	}

	// Uncaught page errors → runtime exceptions.
	let errorCount = 0;
	for (const entry of Array.isArray(log.pageErrors) ? log.pageErrors : []) {
		if (errorCount >= effective.maxErrorRecords) { summary.dropped += 1; continue; }
		errorCount += 1;
		summary.runtimeExceptions += 1;
		add({
			kind: 'runtime-exception',
			ts: entry.ts ?? null,
			stepId,
			url: null,
			text: maskSensitive(entry.message, { maxTextLength: effective.maxTextLength }),
			stack: maskSensitive(entry.stack, { maxTextLength: 2000 }),
			severity: 'medium',
		});
	}

	// Failed requests (already filtered for client-blocked noise upstream).
	let requestCount = 0;
	for (const entry of Array.isArray(log.failedRequests) ? log.failedRequests : []) {
		if (requestCount >= effective.maxRequestRecords) { summary.dropped += 1; continue; }
		requestCount += 1;
		summary.failedRequests += 1;
		const aborted = /abort|cancelled|canceled/i.test(String(entry.failure ?? ''));
		add({
			kind: aborted ? 'aborted-request' : 'request-failed',
			ts: entry.ts ?? null,
			stepId,
			url: maskUrl(entry.url),
			method: String(entry.method ?? '').slice(0, 10) || null,
			resourceType: String(entry.resourceType ?? 'other').slice(0, 40),
			failure: String(entry.failure ?? '').slice(0, 200),
			aborted,
			severity: 'info', // classification decides severity later
		});
	}

	// Responses (all, for correlation; classification prunes to interesting ones).
	const responses = [];
	for (const entry of Array.isArray(log.responses) ? log.responses : []) {
		responses.push({
			url: maskUrl(entry.url),
			status: typeof entry.status === 'number' ? entry.status : null,
			method: String(entry.method ?? '').slice(0, 10) || null,
			resourceType: String(entry.resourceType ?? 'other').slice(0, 40),
			ts: entry.ts ?? null,
		});
		summary.requests += 1;
	}
	// Attach responses as a separate array (not individual records) — they are
	// raw material for correlation, not diagnostics on their own.

	return { records, responses, summary };
}
