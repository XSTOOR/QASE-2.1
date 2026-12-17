/**
 * Safari Network & Runtime Validation Engine — slow-API detection with
 * per-endpoint configurable thresholds (Phase 10 SFN3, ticket #23331).
 *
 * Replaces the single hard-coded slowResponseMs for classification BANDS:
 *   passed   → latency ≤ warnMs
 *   warning  → warnMs < latency ≤ failMs
 *   failure  → failMs < latency ≤ timeoutMs
 *   timeout  → latency > timeoutMs (or request never completed)
 *
 * Thresholds are configured per endpoint via glob patterns
 * (e.g. '/api/search*' → warn 800 / fail 3000 / timeout 15000) with a
 * validated default band. Validation is fail-closed: an invalid rule is
 * ignored and recorded as a limitation, never silently applied.
 */

const DEFAULT_BAND = { warnMs: 1500, failMs: 5000, timeoutMs: 30000 };

/** Bands, in escalation order. */
export const SLOW_API_BANDS = Object.freeze(['passed', 'warning', 'failure', 'timeout']);

/**
 * Escaped glob → RegExp ('*' any chars, '?' one char; rest literal).
 */
function globToRegExp(pattern) {
	let source = '';
	for (const ch of String(pattern)) {
		if (ch === '*') source += '.*';
		else if (ch === '?') source += '.';
		else source += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
	}
	return new RegExp(`^${source}$`, 'i');
}

/**
 * Validates one rule: pattern must be a non-empty string; warnMs < failMs <
 * timeoutMs, all finite positive numbers. Returns { rule, error }.
 */
function validateRule(rule) {
	if (!rule || typeof rule !== 'object') return { rule: null, error: 'rule must be an object' };
	if (typeof rule.pattern !== 'string' || rule.pattern.length === 0 || rule.pattern.length > 300) return { rule: null, error: 'pattern must be a 1–300 char string' };
	for (const key of ['warnMs', 'failMs', 'timeoutMs']) {
		const value = rule[key];
		if (!Number.isFinite(value) || value <= 0) return { rule: null, error: `${key} must be a finite positive number` };
	}
	if (!(rule.warnMs < rule.failMs) || !(rule.failMs < rule.timeoutMs)) return { rule: null, error: 'thresholds must be strictly increasing: warnMs < failMs < timeoutMs' };
	return { rule, error: null };
}

/**
 * Compiles the threshold configuration.
 * @param {object} [options]
 * @param {Array}  [options.endpoints] [{ pattern, warnMs, failMs, timeoutMs }]
 * @param {object} [options.defaultBand] { warnMs, failMs, timeoutMs }
 * @returns {{ compiled: Array, defaultBand: object, limitations: string[] }}
 */
export function compileSlowApiThresholds({ endpoints = [], defaultBand } = {}) {
	const limitations = [];
	const compiled = [];
	for (const raw of Array.isArray(endpoints) ? endpoints : []) {
		const { rule, error } = validateRule(raw);
		if (!rule) { limitations.push(`ignored invalid slow-API rule: ${error}`); continue; }
		try {
			compiled.push({ pattern: rule.pattern, regexp: globToRegExp(rule.pattern), band: { warnMs: rule.warnMs, failMs: rule.failMs, timeoutMs: rule.timeoutMs } });
		} catch {
			limitations.push(`ignored un-compilable slow-API pattern: ${rule.pattern}`);
		}
	}
	// First match wins — later rules cannot shadow earlier ones silently.
	// Duplicate patterns are honest limitations, not errors.
	const patterns = compiled.map(r => r.pattern.toLowerCase());
	if (new Set(patterns).size !== patterns.length) limitations.push('duplicate slow-API patterns present — first match wins');

	let band = DEFAULT_BAND;
	if (defaultBand) {
		const { rule } = validateRule({ pattern: '/**', ...defaultBand });
		if (rule) band = { warnMs: rule.warnMs, failMs: rule.failMs, timeoutMs: rule.timeoutMs };
		else limitations.push('ignored invalid default slow-API band — using built-in defaults');
	}
	return { compiled, defaultBand: band, limitations };
}

/**
 * Resolves the effective band for a URL (first matching endpoint rule, else
 * the default band). Patterns match the PATH portion (with query string) —
 * '/api/search*' matches 'https://app.example/api/search?q=x'. Pure.
 */
export function bandForUrl(url, { compiled = [], defaultBand = DEFAULT_BAND } = {}) {
	const text = String(url ?? '');
	// Path (with query) for absolute URLs; the raw text otherwise (already
	// path-shaped or policy-masked).
	let candidate = text;
	try {
		const parsed = new URL(text);
		candidate = `${parsed.pathname}${parsed.search}`;
	} catch { /* keep raw text */ }
	for (const rule of compiled) {
		if (rule.regexp.test(candidate)) return rule.band;
	}
	return defaultBand;
}

/**
 * Classifies one latency observation into a band. Null latency (not
 * observable) → 'not-observable' — never guessed.
 */
export function classifyLatency(latencyMs, band) {
	if (!Number.isFinite(latencyMs)) return 'not-observable';
	if (latencyMs <= band.warnMs) return 'passed';
	if (latencyMs <= band.failMs) return 'warning';
	if (latencyMs <= band.timeoutMs) return 'failure';
	return 'timeout';
}

/**
 * Classifies a list of response-shaped records ({ url, latencyMs, status })
 * into slow-API observations. Slow observations stay informational
 * (verification-only, per the false-positive contract) — severity and band
 * escalate honestly, but a slow API is never auto-classified as a defect.
 *
 * @returns {{ observations: Array, summary: { passed, warning, failure, timeout, notObservable }, limitations: string[] }}
 */
export function classifySlowApi(responses, { endpoints, defaultBand } = {}) {
	const { compiled, defaultBand: effectiveDefault, limitations } = compileSlowApiThresholds({ endpoints, defaultBand });
	const observations = [];
	const summary = { passed: 0, warning: 0, failure: 0, timeout: 0, notObservable: 0 };
	for (const response of Array.isArray(responses) ? responses : []) {
		if (!response?.url) continue;
		const band = bandForUrl(response.url, { compiled, defaultBand: effectiveDefault });
		const latencyMs = Number.isFinite(response.latencyMs) ? response.latencyMs : null;
		const result = classifyLatency(latencyMs, band);
		if (result === 'not-observable') { summary.notObservable++; continue; }
		summary[result]++;
		if (result === 'passed') continue; // fast responses are not observations
		observations.push({
			url: response.url,
			method: response.method ?? 'GET',
			latencyMs,
			band,
			bandResult: result,
			thresholdMs: result === 'warning' ? band.warnMs : result === 'failure' ? band.failMs : band.timeoutMs,
			severity: result === 'timeout' ? 'medium' : result === 'failure' ? 'low' : 'info',
			informational: true, // slow-API = performance observation, never an auto-defect
			resourceType: response.resourceType ?? null,
			source: response.source ?? null,
			requestStartedAt: response.requestStartedAt ?? null,
			ts: response.ts ?? null,
		});
	}
	return { observations, summary, limitations: [...limitations, latencyLimitation(responses)].filter(Boolean) };
}

function latencyLimitation(responses) {
	const total = (responses ?? []).length;
	const withLatency = (responses ?? []).filter(r => Number.isFinite(r.latencyMs)).length;
	if (total > 0 && withLatency === 0) return 'no request latencies observable in this layer — slow-API bands not evaluated';
	return null;
}
