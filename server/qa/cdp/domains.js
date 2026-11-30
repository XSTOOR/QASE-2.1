/**
 * CDP domain management for the DOM Engine (Phase 2, ticket #21552).
 *
 * A domain is "enabled" exactly once per session: repeat enableDomains calls
 * for the same domain are no-ops (Playwright itself ignores duplicates, but the
 * manager also tracks them so subscriptions never double-fire).
 *
 * Per-Chromium-version support: enabling a domain sends the actual
 * `<Domain>.enable` command; a Chromium build that dropped a domain answers
 * with a protocol error, which is classified as `cdp.command_unsupported` and
 * recorded on the session — never thrown into a run.
 *
 * Event subscriptions attach through the connection manager's session
 * record; duplicate (event, handler) pairs are refused, and listeners are
 * removed on session close so pages never leak handlers.
 */
import { CDP_ERROR_CODES, CDP_STATUS, cdpError, classifyCdpFailure, isCdpError } from './errors.js';
import { cdpEvent } from './logging.js';

/** Domains the DOM Engine is allowed to enable — only what a consumer asks for. */
export const CDP_DOMAINS = Object.freeze({
	DOM: 'DOM',
	DOMSnapshot: 'DOMSnapshot',
	CSS: 'CSS',
	Runtime: 'Runtime',
	Page: 'Page',
	Network: 'Network',
	Log: 'Log',
	Accessibility: 'Accessibility',
	Animation: 'Animation',
	DOMDebugger: 'DOMDebugger',
	Overlay: 'Overlay'
});

const MAX_EVENT_HANDLERS = 64;
const MAX_METHOD_LENGTH = 120;

/** Is this a domain name the manager knows (case-sensitive protocol names)? */
export function isKnownDomain(name) {
	return typeof name === 'string' && Object.values(CDP_DOMAINS).includes(name);
}

/**
 * Creates the domain layer for one connection manager.
 * @param {object} deps
 * @param {Map}    deps.sessions            The manager's page → record map.
 * @param {Function} deps.sendCommandOn    Raw command path (record, method, params, options).
 * @param {Function} deps.emit             Manager event emitter (name, status, page, extra).
 */
export function createCdpDomainLayer({ sessions, sendCommandOn, emit, runId, logger } = {}) {
	if (!sessions || typeof sendCommandOn !== 'function') throw new TypeError('createCdpDomainLayer requires sessions, sendCommandOn and emit.');
	let log = (event, fields) => { try { logger?.info?.(event, fields); } catch { /* never break a run */ } };

	/** Enables domains for a page's session, once each. Returns per-domain results. */
	async function enableDomains(page, domains, options = {}) {
		const requested = (Array.isArray(domains) ? domains : [domains]).filter(Boolean);
		const record = sessions.get(page);
		if (!record) throw cdpError(CDP_ERROR_CODES.CLOSED, 'No CDP session for this page; create it first.', { runId });
		if (record.status !== CDP_STATUS.CONNECTED) throw cdpError(CDP_ERROR_CODES.CLOSED, `The CDP session is ${record.status}; enableDomains needs a connected session.`, { runId });
		const results = {};
		for (const domain of requested) {
			if (!isKnownDomain(domain)) {
				results[domain] = { enabled: false, reason: `Unknown domain "${String(domain).slice(0, 40)}"` };
				continue;
			}
			if (record.enabledDomains.has(domain)) {
				results[domain] = { enabled: true, already: true };
				continue;
			}
			try {
				await sendCommandOn(record, `${domain}.enable`, {}, { timeoutMs: options.timeoutMs ?? 5000 });
				record.enabledDomains.add(domain);
				results[domain] = { enabled: true };
				emit('domain-enabled', record.status, page, { sessionId: record.id, domain });
			} catch (error) {
				const classified = isCdpError(error) ? error : classifyCdpFailure(error, { runId });
				const message = String(error?.message ?? classified.message ?? '');
				const unsupported = classified.code === CDP_ERROR_CODES.COMMAND_UNSUPPORTED
					|| /wasn'?t\s*found|not\s*(?:a\s*)?(?:domain|method)|unknown\s*(?:method|domain)|not\s*found|does\s*not\s*exist/i.test(message);
				results[domain] = {
					enabled: false,
					reason: message || classified.message,
					...(unsupported ? { unsupported: true } : {})
				};
				record.domainFailures ??= {};
				record.domainFailures[domain] = classified.message;
				record.errorCount++;
				log(`cdp.domain.failed`, cdpEvent('domain-failed', { runId, status: record.status }, { sessionId: record.id, domain, error: classified.message }));
			}
		}
		return results;
	}

	/** Subscribes a handler to a CDP event. Refuses duplicates (reference equality) and unknown sessions. */
	function subscribeToEvents(page, event, handler) {
		if (typeof event !== 'string' || event.length > MAX_METHOD_LENGTH) throw new TypeError('subscribeToEvents requires an event name string.');
		if (typeof handler !== 'function') throw new TypeError('subscribeToEvents requires a handler function.');
		const record = sessions.get(page);
		if (!record) throw cdpError(CDP_ERROR_CODES.CLOSED, 'No CDP session for this page; create it first.', { runId });
		if (record.status === CDP_STATUS.CLOSED) throw cdpError(CDP_ERROR_CODES.CLOSED, `The CDP session is closed.`, { runId });
		record.subscriptions ??= []; // [{ event, handler, wrapped, remover }]
		if (record.subscriptions.some(sub => sub.event === event && sub.handler === handler)) {
			return { subscribed: false, already: true };
		}
		if (record.subscriptions.length >= MAX_EVENT_HANDLERS) throw cdpError(CDP_ERROR_CODES.FAILED, `CDP event listener limit reached (${MAX_EVENT_HANDLERS}).`, { runId });
		const wrapped = payload => {
			try { handler(payload); } catch { /* a consumer's handler must never break the transport */ }
		};
		let subscription;
		try {
			record.cdpSession.on(event, wrapped);
		} catch (error) {
			throw cdpError(CDP_ERROR_CODES.FAILED, `Could not subscribe to ${event}: ${String(error?.message ?? error).slice(0, 200)}`, { runId });
		}
		const remover = () => {
			const index = record.subscriptions?.indexOf(subscription) ?? -1;
			if (index >= 0) record.subscriptions.splice(index, 1);
			const removerIndex = record.listenerRemovers?.indexOf(remover) ?? -1;
			if (removerIndex >= 0) record.listenerRemovers.splice(removerIndex, 1);
			try { record.cdpSession?.removeListener?.(event, wrapped); } catch { /* already gone */ }
		};
		subscription = { event, handler, wrapped, remover };
		record.subscriptions.push(subscription);
		record.listenerRemovers.push(remover);
		emit('subscribed', record.status, page, { sessionId: record.id, event: event.slice(0, MAX_METHOD_LENGTH) });
		return { subscribed: true };
	}

	/** Removes one specific (event, handler) subscription. */
	function removeEventListeners(page, event, handler) {
		const record = sessions.get(page);
		if (!record?.subscriptions) return { removed: 0 };
		let removed = 0;
		for (const sub of [...record.subscriptions]) {
			if (sub.event === event && sub.handler === handler) { try { sub.remover(); removed++; } catch { /* noop */ } }
		}
		return { removed };
	}

	/** True when a session already enabled a domain (capability probing). */
	function isDomainEnabled(page, domain) {
		return sessions.get(page)?.enabledDomains?.has?.(domain) ?? false;
	}

	/** Domains a session tried and could not enable (per-Chromium-version honesty). */
	function domainFailures(page) {
		return { ...(sessions.get(page)?.domainFailures ?? {}) };
	}

	return { enableDomains, subscribeToEvents, removeEventListeners, isDomainEnabled, domainFailures, isKnownDomain };
}
