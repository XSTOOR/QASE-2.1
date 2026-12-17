/**
 * DAE F12 (#24690): multi-site scheduling + SSRF/ownership admission guards
 * for unified executions.
 *
 * Pure helpers — no engine code, no I/O beyond the injected probe. Used by
 * daexec/routes.js (admission) and daexec/controller.js (scheduling).
 *
 * Guards, in order, at admission (fail-closed):
 *   1. SSRF pre-flight per target — the SAME probeTargetReachability the QA
 *      route uses. Any not-ok target refuses the whole request: a partially
 *      authorized multi-site run must never start (the operator fixes the
 *      site list and retries — no silent partial coverage).
 *   2. Site ownership/allowlist — when the operator configured
 *      QASE_BROWSER_ALLOWED_ORIGINS (the same env browserPolicy reads), a
 *      target whose origin is not covered by that list is refused with 403
 *      semantics. When NO allowlist is configured, targets stay governed by
 *      the SSRF pre-flight + per-run browser policy only (same semantics as
 *      the engine's top-level navigation rule: fail-closed on private space,
 *      open on public web).
 *   3. Duplicate origins collapse — two URLs on the same origin produce ONE
 *      site (the first URL wins); the execution records the honest note.
 *
 * Scheduling:
 *   - Children grouped by site origin; sites run in a bounded worker pool
 *     (concurrency default 2, clamp 1..5, env QASE_EXECUTION_SITE_CONCURRENCY).
 *   - Modes within a site run sequentially, QA first (it populates the shared
 *     page inventory for the origin), exactly as F11 did.
 *   - One site's failure NEVER stops other sites (per-child catch, as F11).
 */
import { parseOriginRule } from './originRules.js';

const MIN_SITE_CONCURRENCY = 1;
const MAX_SITE_CONCURRENCY = 5;
const DEFAULT_SITE_CONCURRENCY = 2;

/**
 * Parse the operator's QASE_BROWSER_ALLOWED_ORIGINS CSV into origin rules
 * (same shapes browserPolicy uses: exact origins + *.suffix wildcards).
 * Empty/absent → null (no allowlist configured).
 */
export function parseSiteAllowlist(raw) {
	const value = String(raw ?? '').trim();
	if (!value) return null;
	const rules = value.split(',').map(part => parseOriginRule(part.trim())).filter(Boolean);
	return rules.length ? rules : null;
}

/** True when `origin` (an exact origin string) is covered by the rules. */
function originAllowed(origin, rules) {
	try {
		const url = new URL(origin);
		return rules.some(rule => rule.origin
			? url.origin === rule.origin
			: originRuleWildcardMatches(url, rule));
	} catch {
		return false;
	}
}

function originRuleWildcardMatches(url, rule) {
	const hostname = String(url.hostname).toLowerCase().replace(/\.$/, '');
	const suffix = String(rule.hostSuffix).toLowerCase();
	return url.protocol === rule.protocol &&
		Boolean(hostname) && hostname !== suffix &&
		hostname.endsWith(`.${suffix}`) &&
		(url.port || '') === rule.port;
}

/** Read + clamp the per-site concurrency. */
export function siteConcurrency(environment = {}) {
	const raw = Number(environment.QASE_EXECUTION_SITE_CONCURRENCY);
	const value = Number.isFinite(raw) && raw >= MIN_SITE_CONCURRENCY
		? Math.floor(Math.min(raw, MAX_SITE_CONCURRENCY))
		: DEFAULT_SITE_CONCURRENCY;
	return Math.max(MIN_SITE_CONCURRENCY, value);
}

/**
 * Admission validation for a normalized execution request.
 *
 * Throws SiteAdmissionError with { statusCode, code } — the route maps it to
 * an HTTP response; unit tests map it to shape assertions.
 *
 * @param {object} params
 * @param {object} params.normalized  normalizeExecutionRequest() output
 * @param {object} [params.environment] operator env (allowlist env only)
 * @param {Function} params.probe      async (url, {environment}) → {ok, reason?}
 * @returns {{targets: Array, deduped: boolean}} deduped target list
 */
export async function validateTargets({ normalized, environment = {}, probe }) {
	if (typeof probe !== 'function') throw new TypeError('validateTargets requires a probe function.');
	// 1. Duplicate-origin collapse (first URL wins).
	const byOrigin = new Map();
	for (const target of normalized.targets) {
		if (!byOrigin.has(target.siteOrigin)) byOrigin.set(target.siteOrigin, target);
	}
	const targets = [...byOrigin.values()];
	const deduped = targets.length !== normalized.targets.length;

	// 2. SSRF pre-flight per target — fail-closed on the FIRST refusal, with
	// the offending host named. A multi-site run never starts partially
	// guarded.
	for (const target of targets) {
		const probeResult = await probe(target.url, { environment });
		if (!probeResult?.ok) {
			throw new SiteAdmissionError(
				`Target ${hostOf(target.url)} is not reachable for testing (${probeResult?.reason ?? 'unreachable'}).`,
				422, 'ssrf-blocked'
			);
		}
	}

	// 3. Site ownership allowlist (only when configured).
	const rules = parseSiteAllowlist(environment.QASE_BROWSER_ALLOWED_ORIGINS);
	if (rules) {
		const denied = targets.filter(target => !originAllowed(target.siteOrigin, rules));
		if (denied.length) {
			const hosts = denied.map(target => hostOf(target.url)).join(', ');
			throw new SiteAdmissionError(
				`Target site${denied.length === 1 ? '' : 's'} ${hosts} ${denied.length === 1 ? 'is' : 'are'} not on this instance's site allowlist (QASE_BROWSER_ALLOWED_ORIGINS).`,
				403, 'site-not-allowed'
			);
		}
	}
	return { targets, deduped };
}

function hostOf(url) {
	try { return new URL(url).host; } catch { return String(url).slice(0, 120); }
}

/** Error carrying the HTTP status the route should answer with. */
export class SiteAdmissionError extends Error {
	constructor(message, statusCode, code) {
		super(message);
		this.name = 'SiteAdmissionError';
		this.statusCode = statusCode;
		this.code = code;
	}
}

/**
 * Group planned children by site. Order preserved: first occurrence of the
 * origin, then modes in the request order (QA first is the controller's own
 * ordering rule — normalizeExecutionRequest keeps user order, the controller
 * re-orders per site).
 *
 * @returns {Array<{ siteOrigin: string, url: string, modes: string[] }>}
 */
export function planSiteSchedule({ targets, modes }) {
	return targets.map(target => ({ siteOrigin: target.siteOrigin, url: target.url, modes: [...modes] }));
}

/**
 * Run a bounded worker pool over sites. Each worker claims the next site and
 * runs `runSite(site)` to completion. Worker crashes are caught per site and
 * surfaced through `onSiteError` — the pool never aborts remaining sites.
 *
 * This is the F12 "controlled parallelism" primitive: simple, deterministic
 * (no timers), unit-testable without a browser.
 */
export async function runSitePool({ sites, concurrency = DEFAULT_SITE_CONCURRENCY, runSite, onSiteError }) {
	if (typeof runSite !== 'function') throw new TypeError('runSitePool requires a runSite function.');
	const queue = [...sites];
	const workers = Array.from({ length: Math.max(1, Math.min(concurrency, queue.length)) }, () => (async () => {
		for (;;) {
			const site = queue.shift();
			if (!site) return;
			try {
				await runSite(site);
			} catch (error) {
				try { onSiteError?.(site, error); } catch { /* logging never kills the pool */ }
			}
		}
	})());
	await Promise.all(workers);
}
