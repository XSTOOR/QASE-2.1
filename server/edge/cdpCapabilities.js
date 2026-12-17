/**
 * Edge DOM Intelligence Engine — capability-aware CDP layer
 * (PROMPT 00, ticket #24334).
 *
 * Reuses the DOM engine's enable-attempt capability detection pattern
 * (server/qa/cdp/domains.js): a domain is "supported" on THIS Edge build
 * exactly when `<Domain>.enable` succeeds on a live CDP session; a protocol
 * error is classified unsupported and recorded — never thrown into a run,
 * never assumed available. Per Edge version differences are inherent: no
 * domain is claimed supported without the enable-attempt evidence.
 *
 * CDP is optional enrichment for Edge — every CDP-backed capability must
 * degrade to a Playwright-API fallback or an honest unsupported/unknown
 * state; nothing here is a mandatory dependency (PROMPT 00 architecture
 * clarification).
 *
 * No Browser.getVersion assumption: the version, when needed, comes from the
 * registry's --version probe or browser.version() through the adapter.
 */
import { EDGE_CDP_DOMAINS_TO_PROBE, EDGE_CDP_DOMAIN_PREREQUISITES } from './cdpDomainCatalog.js';

export const EDGE_CDP_CAPABILITIES_VERSION = '1.0.0';

/**
 * Detect Edge CDP domain support by enable-attempt on a live CDP session.
 *
 * @param {object} options
 * @param {object} options.cdpSession      Live Playwright CDPSession bound to an Edge page.
 * @param {string[]} [options.domains]     Domains to probe (default EDGE_CDP_DOMAINS_TO_PROBE).
 * @param {number} [options.timeoutMs]     Per-command timeout (default 5000).
 * @param {object} [options.logger]
 * @returns {Promise<{ domains: object, failures: object, unsupported: string[], supported: string[] }>}
 *   domains: { <Domain>: { enabled: boolean, reason?: string, unsupported?: boolean } }
 */
export async function detectEdgeCdpCapabilities({ cdpSession, domains = EDGE_CDP_DOMAINS_TO_PROBE, timeoutMs = 5000, logger } = {}) {
	if (!cdpSession || typeof cdpSession.send !== 'function') {
		throw new TypeError('detectEdgeCdpCapabilities requires a live CDPSession with .send()');
	}
	const log = (event, fields) => { try { logger?.info?.(event, fields); } catch { /* never break detection */ } };

	const results = {};
	const failures = {};
	const supported = [];
	const unsupported = [];

	for (const domain of domains) {
		const prerequisite = EDGE_CDP_DOMAIN_PREREQUISITES[domain];
		if (prerequisite && results[prerequisite]?.enabled !== true) {
			// Honest prerequisite state — NOT a fake unsupported and NOT supported.
			results[domain] = {
				enabled: false,
				reason: `prerequisite domain ${prerequisite} is not enabled on this session — re-probe with ${prerequisite} enabled`,
				prerequisite: true,
			};
			log('edge.cdp.domain.prerequisite_unmet', { domain, prerequisite });
			continue;
		}
		try {
			await cdpSession.send(`${domain}.enable`, {}, { timeout: timeoutMs });
			results[domain] = { enabled: true };
			supported.push(domain);
			// Best effort: leave the domain in a clean state — EXCEPT domains that
			// are prerequisites of domains still to probe (CSS needs DOM active).
			const isPrerequisite = Object.values(EDGE_CDP_DOMAIN_PREREQUISITES).includes(domain);
			if (!isPrerequisite) {
				try { await cdpSession.send(`${domain}.disable`, {}, { timeout: timeoutMs }); } catch { /* best effort only */ }
			}
		} catch (error) {
			const message = String(error?.message ?? error).split('\n')[0];
			const isUnsupported = /wasn'?t\s*found|not\s*(?:a\s*)?(?:domain|method)|unknown\s*(?:method|domain)|not\s*found|does\s*not\s*exist|not\s*supported/i.test(message);
			results[domain] = { enabled: false, reason: message, ...(isUnsupported ? { unsupported: true } : {}) };
			failures[domain] = message;
			if (isUnsupported) unsupported.push(domain);
			log('edge.cdp.domain.unavailable', { domain, unsupported: isUnsupported, message: message.slice(0, 200) });
		}
	}

	return {
		version: EDGE_CDP_CAPABILITIES_VERSION,
		domains: results,
		failures,
		supported,
		unsupported,
		// Method-level discovery: honest marker — Edge CDP does not expose a
		// universal method enumeration; per-method support degrades at call time.
		methodsProbed: false,
	};
}

/**
 * Bounded CDP command wrapper for Edge sessions with honest unsupported
 * classification: never throws raw protocol errors into a run; every failure
 * becomes a structured result { ok, unsupported, reason }.
 */
export async function edgeCdpCommand(cdpSession, method, params = {}, { timeoutMs = 5000 } = {}) {
	if (!cdpSession || typeof cdpSession.send !== 'function') {
		return { ok: false, unsupported: true, reason: 'no live CDP session' };
	}
	try {
		const result = await cdpSession.send(method, params, { timeout: timeoutMs });
		return { ok: true, result };
	} catch (error) {
		const message = String(error?.message ?? error).split('\n')[0];
		const isUnsupported = /wasn'?t\s*found|not\s*(?:a\s*)?(?:domain|method)|unknown\s*(?:method|domain)|not\s*found|does\s*not\s*exist|not\s*supported/i.test(message);
		return { ok: false, unsupported: isUnsupported, reason: message };
	}
}
