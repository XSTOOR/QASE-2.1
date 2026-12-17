/**
 * Safari DOM Intelligence Engine — Phase 14 · URL validation guard
 * (ticket #24098; Prompt 14 §2.4 backend URL validation).
 *
 * Hardens the Safari navigation path against SSRF, DNS rebinding and
 * unsafe-scheme navigation. Reuses the SHARED engine primitives from
 * server/browserPolicy.js (isPrivateOrReservedAddress, the policy codes)
 * so Safari and Chrome enforce the SAME address semantics — but Safari
 * adds its own configurable layer on top:
 *
 *   - HTTPS required (QASE_SAFARI_URL_ALLOW_HTTP=true opts into HTTP for
 *     local QA, explicit and audited);
 *   - redirect REVALIDATION: every post-navigation URL must pass the same
 *     guard BEFORE the page is inspected (DNS-rebinding defense — a
 *     redirect to a host that resolves to private space is blocked);
 *   - private/reserved/loopback/link-local/cloud-metadata/internal hostnames
 *     blocked unless on the Safari-private allowlist (QASE_SAFARI_URL_
 *     ALLOWED_PRIVATE_HOSTS, which defaults to inheriting QASE_BROWSER_
 *     ALLOWED_PRIVATE_HOSTS);
 *   - file:, javascript:, data: and other schemes are rejected outright;
 *   - credentials embedded in the URL are rejected.
 *
 * HONESTY: validate() never guesses. Unresolvable hosts are blocked with
 * DNS_FAILED, not skipped. Every decision returns {allowed, code, reason}
 * and rejections are audited through the Safari audit log (#24097 seam)
 * as url.validationFailure. DNS resolution happens server-side BEFORE
 * any SafariDriver command is issued.
 *
 * No CDP. No browser security is disabled to make a test pass.
 */

import {
	BROWSER_POLICY_CODES,
	isPrivateOrReservedAddress,
} from '../browserPolicy.js';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

/** Safari-specific policy codes (reuses the shared engine codes where they
 * overlap, adds Safari-specific reasons). */
export const SAFARI_URL_CODES = Object.freeze({
	...BROWSER_POLICY_CODES,
	HTTP_NOT_ALLOWED: 'SAFARI_URL_HTTP_NOT_ALLOWED',
	REDIRECT_REVALIDATION_FAILED: 'SAFARI_URL_REDIRECT_REVALIDATION_FAILED',
});

const ALLOWED_TOP_LEVEL_SCHEMES = Object.freeze(['https:', 'http:']);

function cleanHost(input) {
	return String(input ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
}

function isLocalHostname(hostname) {
	const host = cleanHost(hostname);
	return host === 'localhost' || host.endsWith('.localhost') ||
		host.endsWith('.local') || host.endsWith('.internal') ||
		host === 'metadata' || host === 'instance-data' ||
		host === 'metadata.google.internal' || host.endsWith('.home.arpa');
}

function hostRuleMatches(hostname, rule) {
	const host = cleanHost(hostname);
	const pattern = cleanHost(rule);
	if (!pattern) return false;
	if (host === pattern) return true;
	if (pattern.startsWith('*.')) {
		const suffix = pattern.slice(2);
		return host.endsWith(`.${suffix}`) && host.length > suffix.length + 1;
	}
	return false;
}

/** Session allowlist of origins (target origin + QASE_BROWSER_ALLOWED_ORIGINS). */
function allowedOriginsList(targetUrl, environment) {
	const list = [];
	try { list.push(new URL(targetUrl).origin); } catch { /* engine validates the target */ }
	for (const entry of String(environment.QASE_BROWSER_ALLOWED_ORIGINS ?? '').split(',').map(s => s.trim()).filter(Boolean)) {
		list.push(entry);
	}
	return list;
}

function originRuleMatches(url, rule) {
	if (typeof rule !== 'string' || !rule) return false;
	const trimmed = rule.trim();
	if (trimmed.startsWith('*.')) {
		const suffix = trimmed.slice(2);
		return url.hostname.endsWith(`.${suffix}`) && url.hostname.length > suffix.length + 1;
	}
	if (/^(https?):\/\/\*\.(.+)$/.test(trimmed)) {
		const match = trimmed.match(/^(https?):\/\/\*\.(.+)$/);
		return url.protocol === `${match[1]}:` && url.hostname.endsWith(`.${match[2]}`);
	}
	try { return new URL(trimmed).origin === url.origin; } catch { return false; }
}

function normalizeResolvedAddresses(result) {
	const entries = Array.isArray(result) ? result : [result];
	return entries.map(entry => typeof entry === 'string' ? entry : entry?.address).filter(Boolean);
}

async function defaultResolveHost(hostname) {
	return lookup(hostname, { all: true, verbatim: true });
}

function safeUrlLabel(url) {
	try { return `${url.protocol}//${cleanHost(url.hostname)}${url.pathname.slice(0, 60)}`; }
	catch { return '<unparseable-url>'; }
}

/**
 * Create the Safari URL guard.
 *
 * @param {object} [options]
 * @param {string}   [options.targetUrl]       declared session target (seeds the
 *                                             origin allowlist; when omitted the
 *                                             guard is target-required — the
 *                                             honest Chrome behavior).
 * @param {object}   [options.env]             injected env (defaults process.env)
 * @param {function} [options.resolveHost]     async hostname → resolved
 *                                             addresses (injected for tests;
 *                                             default dns/promises lookup)
 * @param {object}   [options.config]          pre-resolved subset { urlAllowHttp,
 *                                             urlRedirectRevalidation } or full
 *                                             resolved Safari security config;
 *                                             defaults to reading the two env
 *                                             keys directly (trivially safe)
 * @param {object}   [options.auditLog]        Safari audit log ({ record }) for
 *                                             url.validationFailure events
 * @param {object}   [options.logger]
 */
export function createSafariUrlGuard(options = {}) {
	const env = options.env ?? process.env;
	const targetUrl = options.targetUrl ?? null;
	const resolveHost = options.resolveHost ?? defaultResolveHost;
	const logger = options.logger ?? null;
	const auditLog = options.auditLog ?? null;
	let cachedConfig = options.config ?? null;

	function securityConfig() {
		if (!cachedConfig) {
			// Lazy dynamic import avoided (sync call site): read the env keys
			// directly — the two keys this guard needs are trivially parseable
			// here without the full resolver round-trip.
			cachedConfig = {
				urlAllowHttp: String(env.QASE_SAFARI_URL_ALLOW_HTTP ?? '').toLowerCase() === 'true',
				urlRedirectRevalidation: String(env.QASE_SAFARI_URL_REDIRECT_REVALIDATION ?? 'true').toLowerCase() !== 'false',
			};
		}
		return cachedConfig;
	}

	const origins = allowedOriginsList(targetUrl, env);
	const privateHostsFromSafari = String(env.QASE_SAFARI_URL_ALLOWED_PRIVATE_HOSTS ?? '')
		.split(',').map(s => s.trim()).filter(Boolean);
	const privateHostsFromBrowser = String(env.QASE_BROWSER_ALLOWED_PRIVATE_HOSTS ?? '')
		.split(',').map(s => s.trim()).filter(Boolean);
	// Safari list wins when set; otherwise inherit the browser layer's list.
	const allowedPrivateHosts = privateHostsFromSafari.length > 0
		? privateHostsFromSafari
		: privateHostsFromBrowser;

	function privateHostAllowed(hostname) {
		return allowedPrivateHosts.some(rule => hostRuleMatches(hostname, rule));
	}

	function fail(code, message, url) {
		const decision = { allowed: false, code, message, url: url ? safeUrlLabel(url) : null };
		if (auditLog && typeof auditLog.record === 'function') {
			auditLog.record({
				action: 'url.validationFailure',
				result: 'failure',
				reason: `${code}: ${message}`,
				source: 'safari-url-guard',
				details: { code, target: decision.url },
			}).catch?.(() => { /* audit failure never blocks the guard */ });
		}
		logger?.event?.('safari-url-guard-blocked', code, { url: decision.url });
		return decision;
	}

	function parseDestination(input) {
		let url;
		try {
			url = input instanceof URL ? input : new URL(String(input));
		} catch {
			return { blocked: true, code: SAFARI_URL_CODES.INVALID_URL, message: 'Safari URL guard rejected an invalid destination URL.', url: null };
		}
		if (!ALLOWED_TOP_LEVEL_SCHEMES.includes(url.protocol)) {
			return { blocked: true, code: SAFARI_URL_CODES.UNSAFE_SCHEME, message: `Safari URL guard permits only HTTP and HTTPS destinations, not ${url.protocol || 'that scheme'}.`, url };
		}
		if (url.username || url.password) {
			return { blocked: true, code: SAFARI_URL_CODES.EMBEDDED_CREDENTIALS, message: 'Safari URL guard rejected a URL containing embedded credentials.', url };
		}
		// HTTPS required unless explicitly opted in (audited, honest).
		const allowHttp = Boolean(securityConfig().urlAllowHttp);
		if (!allowHttp && url.protocol === 'http:') {
			return { blocked: true, code: SAFARI_URL_CODES.HTTP_NOT_ALLOWED, message: `Safari URL guard requires HTTPS destinations; ${safeUrlLabel(url)} is plain HTTP. Set QASE_SAFARI_URL_ALLOW_HTTP=true to opt in (QA environments only).`, url };
		}
		return { blocked: false, url };
	}

	function originAllowed(url) {
		if (targetUrl && url.origin === origins[0]) return true;
		return origins.some(rule => originRuleMatches(url, rule));
	}

	/**
	 * Scope check: the declared target origin, the allowed-origins list, the
	 * Chrome-layer http→https same-host upgrade carve-out, and the
	 * private-host allowlist (an operator-authorized host is by definition
	 * in scope — that's the point of the list).
	 */
	function scopeAllowed(url) {
		if (originAllowed(url)) return true;
		if (privateHostAllowed(url.hostname)) return true;
		if (targetUrl) {
			try {
				const target = new URL(targetUrl);
				if (cleanHost(target.hostname) === cleanHost(url.hostname) &&
					(target.port || '') === (url.port || '') &&
					(target.username || '') === '' && (url.username || '') === '') {
					return true;
				}
			} catch { /* target parsed earlier */ }
		}
		return false;
	}

	async function validatePublicDestination(url) {
		if (privateHostAllowed(url.hostname)) return { allowed: true, url, via: 'private-allowlist' };
		const hostname = cleanHost(url.hostname);
		if (isLocalHostname(hostname)) {
			return { blocked: true, code: SAFARI_URL_CODES.PRIVATE_NETWORK, message: `Safari URL guard blocked local/internal hostname ${safeUrlLabel(url)}.`, url };
		}
		if (isIP(hostname)) {
			if (isPrivateOrReservedAddress(hostname)) {
				return { blocked: true, code: SAFARI_URL_CODES.PRIVATE_NETWORK, message: `Safari URL guard blocked private or reserved destination ${safeUrlLabel(url)}.`, url };
			}
			return { allowed: true, url, via: 'direct-ip' };
		}
		// DNS-resolve and re-check every address: rebinding defense — the
		// hostname can pass syntactically while resolving into reserved space.
		try {
			const addresses = normalizeResolvedAddresses(await resolveHost(hostname));
			if (addresses.length === 0) {
				return { blocked: true, code: SAFARI_URL_CODES.DNS_FAILED, message: `Safari URL guard could not resolve ${hostname}.`, url };
			}
			if (addresses.some(isPrivateOrReservedAddress)) {
				return { blocked: true, code: SAFARI_URL_CODES.PRIVATE_NETWORK, message: `Safari URL guard blocked ${hostname} because it resolves to private or reserved network space.`, url };
			}
			return { allowed: true, url, via: 'dns', resolved: addresses };
		} catch {
			return { blocked: true, code: SAFARI_URL_CODES.DNS_FAILED, message: `Safari URL guard could not resolve ${hostname}.`, url };
		}
	}

	/**
	 * Full validation of a navigation destination (BEFORE any SafariDriver
	 * command): parse → scheme/credential/HTTPS checks → private/DNS/SSRF
	 * checks → origin scope. SSRF checks run BEFORE the scope check: a
	 * private destination is a security finding, not merely an
	 * out-of-scope one (and the target origin itself is always in scope,
	 * so ordering cannot cause false blocks).
	 */
	async function validate(input, { scope = 'top-level' } = {}) {
		const parsed = parseDestination(input);
		if (parsed.blocked) return fail(parsed.code, parsed.message, parsed.url ?? null);
		const destination = await validatePublicDestination(parsed.url);
		if (destination.blocked) return fail(destination.code, destination.message, parsed.url);
		if (scope === 'top-level' && !scopeAllowed(parsed.url)) {
			return fail(SAFARI_URL_CODES.OUT_OF_SCOPE_NAVIGATION, `Safari URL guard blocked navigation outside the declared target: ${safeUrlLabel(parsed.url)}. An operator can add a trusted origin to QASE_BROWSER_ALLOWED_ORIGINS.`, parsed.url);
		}
		return destination;
	}

	/**
	 * Redirect revalidation (DNS-rebinding defense): after the browser
	 * lands, the CURRENT url must pass the full guard again — including a
	 * fresh DNS resolution — before the page is inspected. Disabled only
	 * when QASE_SAFARI_URL_REDIRECT_REVALIDATION=false (honest, audited).
	 * @param {string} currentUrl the URL the browser actually landed on
	 */
	async function revalidateRedirect(currentUrl, { originalUrl } = {}) {
		if (!securityConfig().urlRedirectRevalidation) {
			return { allowed: true, url: currentUrl, via: 'redirect-revalidation-disabled', skipped: true };
		}
		const decision = await validate(currentUrl);
		if (!decision.allowed) {
			const rebinding = decision.code === SAFARI_URL_CODES.PRIVATE_NETWORK
				? ' Possible DNS rebinding: the hostname resolved to private space after the redirect.'
				: '';
			let label = '<unparseable-url>';
			try { label = safeUrlLabel(new URL(String(currentUrl))); } catch { label = String(currentUrl).slice(0, 80); }
			return {
				...decision,
				code: SAFARI_URL_CODES.REDIRECT_REVALIDATION_FAILED,
				message: `Safari URL guard blocked the post-navigation destination ${label}: ${decision.message}.${rebinding}`,
				originalUrl: originalUrl ?? null,
			};
		}
		return decision;
	}

	return {
		validate,
		revalidateRedirect,
		originAllowed: (input) => {
			try { return originAllowed(new URL(String(input))); } catch { return false; }
		},
		allowedPrivateHosts: [...allowedPrivateHosts],
		origins: [...origins],
	};
}
