/**
 * Edge DOM Intelligence Engine — per-session capability-aware CDP service
 * (PHASE 02, ticket #24436; Prompt 02 §9).
 *
 * REUSE, not duplication:
 *  - Domain capability detection: detectEdgeCdpCapabilities (edge/cdpCapabilities.js,
 *    enable-attempt pattern from qa/cdp/domains.js) — a domain is supported on
 *    THIS Edge build only with enable-attempt evidence.
 *  - Command wrapping: edgeCdpCommand (bounded, unsupported-classifying).
 *  - Session lifecycle shape: qa/cdp/connectionManager.js patterns (page-bound
 *    record, close/crash listeners, domain bookkeeping) — but scoped to ONE
 *    Edge session's page, not a whole run-browser.
 *
 * Prompt 02 §9 contract:
 *  - Per-domain availability/init status/methods/errors.
 *  - Graceful unsupported-method handling: an unsupported method returns a
 *    structured {ok:false, unsupported:true} result — it NEVER kills the
 *    session.
 *  - Optional-capability failure never kills the session (CDP is optional
 *    enrichment; Playwright APIs remain the primary path).
 *  - Sessions released on close (page/context/browser teardown).
 *  - CDP is NOT mandatory: capability() returns honest UNSUPPORTED/UNKNOWN.
 */
import { detectEdgeCdpCapabilities, edgeCdpCommand } from './cdpCapabilities.js';
import { EDGE_CDP_DOMAINS_TO_PROBE, EDGE_CDP_DOMAIN_PREREQUISITES } from './cdpDomainCatalog.js';
import { mapSharedHealthToEdge } from './sessionHealth.js';

export const EDGE_CDP_SERVICE_VERSION = '1.0.0';

export const EDGE_CDP_SERVICE_STATES = Object.freeze([
	'available',
	'unavailable',
	'unsupported',
	'closed',
	'failed',
]);

/**
 * @param {object} options
 * @param {object} options.page         The Edge session's Playwright page.
 * @param {string} [options.sessionId]  Edge session id for correlation.
 * @param {object} [options.diagnostics] createEdgeDiagnostics() result (category CDP_INITIALIZATION).
 * @param {number} [options.commandTimeoutMs] per-command bound (default 5000).
 * @param {number} [options.probeTimeoutMs] per-domain enable-attempt bound (default 5000).
 * @param {object} [options.capabilityDetector] injectable (tests): ({cdpSession, domains, timeoutMs}) => capabilities.
 */
export function createEdgeCdpSessionService(options = {}) {
	const page = options.page;
	const sessionId = options.sessionId ?? null;
	const diagnostics = options.diagnostics ?? null;
	const commandTimeoutMs = options.commandTimeoutMs ?? 5000;
	const probeTimeoutMs = options.probeTimeoutMs ?? 5000;
	const capabilityDetector = options.capabilityDetector ?? detectEdgeCdpCapabilities;

	let cdpSession = null;
	let state = 'unavailable'; // until initialize()
	let initError = null;
	let domains = {};          // { <Domain>: { enabled, reason?, unsupported?, prerequisite? } }
	let supportedDomains = [];
	let unsupportedDomains = [];
	let commandCount = 0;
	let errorCount = 0;
	let unsupportedCommandCount = 0;
	const closeReasons = [];

	function diag(name, fields = {}) {
		diagnostics?.event?.('CDP_INITIALIZATION', name, fields);
	}

	/** Structural CDP support check for the page's browser context. */
	function contextSupportsCdp() {
		try {
			const ctx = page?.context?.();
			return Boolean(ctx) && typeof ctx.newCDPSession === 'function';
		} catch {
			return false;
		}
	}

	/**
	 * Attach a CDP session to the Edge page and run capability detection.
	 * Optional-capability failures NEVER throw — initialize returns an honest
	 * result and the session stays usable through Playwright APIs.
	 */
	async function initialize() {
		if (state === 'available' || state === 'unsupported') {
			return { ok: state === 'available', status: state, alreadyInitialized: true };
		}
		if (!page) {
			state = 'unsupported';
			initError = 'no Edge page bound to this CDP service';
			return { ok: false, status: 'unsupported', reason: initError };
		}
		if (page.isClosed?.()) {
			state = 'closed';
			initError = 'the Edge page is already closed';
			return { ok: false, status: 'closed', reason: initError };
		}
		if (!contextSupportsCdp()) {
			state = 'unsupported';
			initError = 'this browser context does not expose newCDPSession (non-Chromium engine or remote)';
			diag('edge.cdp.unsupported-context', { reason: initError });
			return { ok: false, status: 'unsupported', reason: initError };
		}
		try {
			cdpSession = await page.context().newCDPSession(page);
		} catch (error) {
			state = 'failed';
			initError = String(error?.message ?? error).split('\n')[0].slice(0, 300);
			diag('edge.cdp.attach-failed', { reason: initError });
			return { ok: false, status: 'failed', reason: initError };
		}

		// Capability detection via enable-attempt (injectable for tests).
		try {
			const capabilities = await capabilityDetector({ cdpSession, domains: EDGE_CDP_DOMAINS_TO_PROBE, timeoutMs: probeTimeoutMs });
			domains = capabilities.domains ?? {};
			supportedDomains = capabilities.supported ?? [];
			unsupportedDomains = capabilities.unsupported ?? [];
			state = 'available';
			diag('edge.cdp.initialized', { supported: supportedDomains.length, unsupported: unsupportedDomains.length });
			return {
				ok: true,
				status: 'available',
				domains: { ...domains },
				supported: [...supportedDomains],
				unsupported: [...unsupportedDomains],
				methodsProbed: capabilities.methodsProbed ?? false,
			};
		} catch (error) {
			// Capability detection itself failed — the CDP layer is unusable but
			// the SESSION survives (Prompt 02 §9: optional-capability failure must
			// not kill the session). Detach and report honestly.
			initError = String(error?.message ?? error).split('\n')[0].slice(0, 300);
			try { await cdpSession.detach?.(); } catch { /* best effort */ }
			cdpSession = null;
			state = 'failed';
			diag('edge.cdp.capability-detection-failed', { reason: initError });
			return { ok: false, status: 'failed', reason: initError };
		}
	}

	/**
	 * Send a CDP command with graceful unsupported handling. Domain-aware:
	 * a command for a domain detected unsupported returns the unsupported
	 * verdict WITHOUT hitting the wire (honest fast path).
	 */
	async function send(method, params = {}) {
		if (state !== 'available' || !cdpSession) {
			return { ok: false, unsupported: state === 'unsupported', reason: `CDP layer is ${state}${initError ? `: ${initError}` : ''}` };
		}
		// Domain-aware fast path for unsupported domains.
		const domain = String(method).split('.')[0];
		const domainRecord = domains[domain];
		if (domainRecord?.unsupported === true) {
			unsupportedCommandCount++;
			return { ok: false, unsupported: true, reason: `domain ${domain} was detected unsupported on this Edge build (${domainRecord.reason ?? 'enable attempt failed'})` };
		}
		commandCount++;
		const result = await edgeCdpCommand(cdpSession, method, params, { timeoutMs: commandTimeoutMs });
		if (!result.ok) {
			errorCount++;
			if (result.unsupported) unsupportedCommandCount++;
			// Graceful: unsupported methods NEVER close the session.
			diag('edge.cdp.command-failed', { method, unsupported: result.unsupported, reason: result.reason });
		}
		return result;
	}

	/**
	 * Capability query for one inspection area (§9): DOM, DOMSnapshot, CSS,
	 * Network, Runtime, Page, Log, Performance, Accessibility.
	 * Honest states: SUPPORTED (enable evidence) / UNSUPPORTED (enable
	 * failure classified unsupported) / UNKNOWN (not probed / init not run).
	 */
	function capability(area) {
		if (state === 'unavailable' || state === 'failed') return { area, status: 'UNKNOWN', reason: initError ?? 'CDP layer not initialized' };
		if (state === 'unsupported' || state === 'closed') return { area, status: 'UNSUPPORTED', reason: initError ?? 'closed' };
		const record = domains[area];
		if (!record) return { area, status: 'UNKNOWN', reason: `domain ${area} is not in the probe catalogue` };
		if (record.enabled === true) return { area, status: 'SUPPORTED' };
		if (record.unsupported === true) return { area, status: 'UNSUPPORTED', reason: record.reason };
		if (record.prerequisite) return { area, status: 'UNKNOWN', reason: record.reason };
		return { area, status: 'UNKNOWN', reason: record.reason ?? 'enable attempt failed' };
	}

	/** Full capability map (for the availability/status surfaces, #24437). */
	function capabilities() {
		const areas = {};
		for (const domain of EDGE_CDP_DOMAINS_TO_PROBE) {
			areas[domain] = capability(domain);
		}
		return {
			state,
			areas,
			supported: [...supportedDomains],
			unsupported: [...unsupportedDomains],
			methodsProbed: false, // honest: no universal method enumeration
			commandCount,
			errorCount,
			unsupportedCommandCount,
		};
	}

	/** Health-facing status (sessionHealth consumes this shape). */
	function status() {
		return {
			state: state === 'available' ? 'available' : (state === 'closed' ? 'closed' : state),
			connected: state === 'available',
			supportedDomains: supportedDomains.length,
			unsupportedDomains: unsupportedDomains.length,
		};
	}

	/** Release the CDP session (close/detach) — used on session close (#24434 wiring). */
	async function release(reason = 'session close') {
		if (!cdpSession) {
			if (state !== 'available') {
				state = state === 'failed' ? 'failed' : 'closed';
			}
			return { ok: true, noop: true, state };
		}
		const session = cdpSession;
		cdpSession = null; // release-once: a second release is a noop
		try {
			await session.detach?.();
			state = 'closed';
			closeReasons.push(reason);
			diag('edge.cdp.released', { reason });
			return { ok: true, state: 'closed' };
		} catch (error) {
			state = 'failed';
			const reasonDetail = String(error?.message ?? error).slice(0, 200);
			closeReasons.push(`${reason}: detach failed: ${reasonDetail}`);
			diag('edge.cdp.release-failed', { reason, detail: reasonDetail });
			return { ok: false, state: 'failed', reason: reasonDetail };
		}
	}

	return {
		version: EDGE_CDP_SERVICE_VERSION,
		initialize,
		send,
		capability,
		capabilities,
		status,
		release,
		EDGE_CDP_SERVICE_STATES,
	};
}

export { mapSharedHealthToEdge };
