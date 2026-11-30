/**
 * CDP connection manager for the DOM Inspection Engine (Phase 3.1).
 *
 * A thin, pooled service over the QA engine's existing Playwright bridge:
 * it never launches a browser — it borrows the bridge's pages, asks each
 * page's context for a DevTools session (one cached per page), wraps `send`
 * with structured error codes, gates honestly on Chromium (CDP is a
 * Chromium protocol), and disposes every session at run end.
 *
 * Deviation note: the request cites a completed "Phase 2 CDP Connection
 * Manager" — no such module exists in this tree; this module is that
 * foundation.
 *
 * Consolidation (DOM Intelligence Engine Phase 2): when the bridge exposes
 * the QA engine's own connection manager as `bridge.cdp` (the
 * createCdpConnectionManager wired by qa/browser.js), this manager routes
 * commands and subscriptions through it instead of opening a second DevTools
 * session for the same page — one CDP session per page across the whole run.
 * The Phase 2 layer's sendCommand returns raw CDP results (or throws coded
 * errors), so the adapter wraps both paths into the coded-result shape this
 * module's consumers already expect. Without `bridge.cdp`, or when the page
 * is not owned by it, behavior is exactly the legacy path.
 */
import { createOperationalLogger } from '../operationalLogger.js';

const logger = createOperationalLogger({ component: 'dom-engine' });

export const DOM_CDP_CODES = Object.freeze({
	UNAVAILABLE: 'DOM_CDP_UNAVAILABLE',
	COMMAND_FAILED: 'DOM_CDP_COMMAND_FAILED',
});

/**
 * @param {object} bridge  the QA engine browser layer (server/qa/browser.js
 *                         createQaBrowser result): `engine`, `openPage`, …
 */
export function createCdpManager({ bridge }) {
	const sessions = new Map(); // page -> { cdp, detached, subscriptions: Map }
	let disposed = false;
	// page -> Set<subscription> (one entry per {page, event, handler} registration,
	// so unsubscribe removes exactly one). Survives session re-opens by being
	// replayed onto every fresh session for that page.
	const subscriptions = new Map();
	// page -> Set<domain> (e.g. 'Animation') that withDomain() has enabled;
	// re-enabled on session re-open and disabled on dispose.
	const enabledDomains = new Map();

	const ensure = () => {
		if (disposed) throw Object.assign(new Error('The CDP manager was disposed.'), { code: DOM_CDP_CODES.UNAVAILABLE });
		if (!bridge) throw Object.assign(new Error('The CDP manager needs the run browser bridge.'), { code: DOM_CDP_CODES.UNAVAILABLE });
	};

	/** True when the run's engine can speak CDP (Chromium only, honestly). */
	const available = () => Boolean(bridge && bridge.engine === 'chromium');

	// --- Consolidation path (bridge.cdp present) ---------------------------
	// The Phase 2 manager (server/qa/cdp/connectionManager.js) is exposed by
	// qa/browser.js as `cdp`. When present, commands route through it. Pages
	// opened by this layer's consumers (DOM/functional/dynamic) are still
	// bridge pages, so the manager recognizes them.
	const external = bridge?.cdp ?? null;
	const useExternal = () => Boolean(external && available());

	/** Routes a command through the Phase 2 manager, keeping coded results. */
	async function externalSend(page, command, params) {
		try {
			const result = await external.sendCommand(page, command, params ?? {});
			return { status: 'completed', result };
		} catch (error) {
			return {
				status: 'failed',
				reason: `CDP ${command} failed: ${String(error?.message).split('\n')[0].slice(0, 200)}`,
				code: DOM_CDP_CODES.COMMAND_FAILED,
			};
		}
	}


	/**
	 * Acquires (and caches) the CDP session for a page the bridge already
	 * opened. Returns { page, session, send } where `send` is bound to the
	 * page, or { page, error, send } with an honest skipped wrapper when the
	 * engine is not Chromium. Never launches a browser.
	 */
	async function session(page) {
		ensure();
		if (!available()) {
			const error = Object.assign(new Error(`CDP needs Chromium; this run uses ${bridge.engine}.`), { code: DOM_CDP_CODES.UNAVAILABLE });
			return { page, error, send: async () => skipped('CDP needs Chromium') };
		}
		let entry = sessions.get(page);
		if (!entry || entry.detached) {
			const cdp = await openSession(page);
			entry = sessions.get(page);
			if (!entry) return { page, error: cdp, send: async () => ({ status: 'failed', reason: 'The CDP session could not be opened.', code: DOM_CDP_CODES.UNAVAILABLE }) };
		}
		return { page, session: entry.cdp, send: (command, params) => send(page, command, params) };
	}

	async function openSession(page) {
		try {
			const cdp = await page.context().newCDPSession(page);
			sessions.set(page, { cdp, detached: false, subscriptions: new Map() });
			page.once('close', () => {
				const entry = sessions.get(page);
				if (entry) { entry.detached = true; entry.cdp.detach().catch(() => {}); sessions.delete(page); }
			});
			// Re-attach subscriptions + re-enable tracked domains on the fresh session.
			const pageSubs = subscriptions.get(page);
			if (pageSubs) {
				for (const sub of pageSubs) {
					try { cdp.on(sub.event, sub.handler); } catch { /* passive recorder: never break the send path */ }
				}
			}
			const domains = enabledDomains.get(page);
			if (domains) {
				for (const domain of domains) {
					try { await cdp.send(`${domain}.enable`, {}); } catch { /* best effort re-enable */ }
				}
			}
			return null;
		} catch (error) {
			return Object.assign(new Error(`The CDP session could not be opened: ${String(error?.message).split('\n')[0].slice(0, 200)}`), { code: DOM_CDP_CODES.UNAVAILABLE });
		}
	}

	/** Command wrapper: one place that turns CDP failures into coded results. */
	async function send(page, command, params) {
		ensure();
		if (!available()) return skipped('CDP needs Chromium');
		if (useExternal()) return externalSend(page, command, params);
		let entry = sessions.get(page);
		if (!entry || entry.detached) {
			const failure = await openSession(page);
			if (failure) return { status: 'failed', reason: failure.message, code: failure.code };
			entry = sessions.get(page);
		}
		try {
			const result = await entry.cdp.send(command, params);
			return { status: 'completed', result };
		} catch (error) {
			// Navigation destroyed the session: drop it so the next send re-opens.
			const fatal = /destroyed|detached|Target closed|Session closed|Cannot find/i.test(String(error?.message));
			if (fatal) { entry.detached = true; sessions.delete(page); }
			return { status: 'failed', reason: `CDP ${command} failed: ${String(error?.message).split('\n')[0].slice(0, 200)}`, code: fatal ? DOM_CDP_CODES.UNAVAILABLE : DOM_CDP_CODES.COMMAND_FAILED };
		}
	}

	const skipped = reason => ({ status: 'skipped', reason });

	/**
	 * Subscribes a Node-side handler to a CDP event (e.g.
	 * 'Animation.animationStarted'). The subscription survives session
	 * re-opens after navigation: every fresh session for the page replays all
	 * of its registered handlers. Returns true when the subscription is live,
	 * false when the engine is not Chromium (honest skip, never a throw).
	 */
	function subscribe(page, event, handler) {
		if (!available()) return false;
		if (useExternal()) {
			// Route through the Phase 2 manager's subscription layer. It wraps
			// handlers so a consumer throw never breaks the transport, and
			// removes them with its own session lifecycle.
			try {
				external.subscribeToEvents(page, event, handler);
				let pageSubs = subscriptions.get(page);
				if (!pageSubs) { pageSubs = new Set(); subscriptions.set(page, pageSubs); }
				pageSubs.add({ event, handler, external: true });
				return true;
			} catch {
				// Unknown page or closed session on the external layer: fall
				// through to the legacy self-managed path so the subscription
				// still lands on a page we can open a session for.
			}
		}
		const entry = sessions.get(page);
		if (!entry) {
			// Register for later attach; openSession replays it when a session is created.
			let pageSubs = subscriptions.get(page);
			if (!pageSubs) { pageSubs = new Set(); subscriptions.set(page, pageSubs); }
			pageSubs.add({ event, handler });
			return true; // registration accepted; the manager re-attaches on session open
		}
		const sub = { event, handler };
		let pageSubs = subscriptions.get(page);
		if (!pageSubs) { pageSubs = new Set(); subscriptions.set(page, pageSubs); }
		pageSubs.add(sub);
		try { entry.cdp.on(event, handler); } catch { /* passive: never break the send path */ }
		return true;
	}

	/** Removes exactly one subscription (per registration). Idempotent. */
	function unsubscribe(page, event, handler) {
		const pageSubs = subscriptions.get(page);
		if (!pageSubs) return;
		for (const sub of pageSubs) {
			if (sub.event === event && sub.handler === handler) {
				pageSubs.delete(sub);
				if (sub.external) {
					try { external.removeEventListeners(page, event, handler); } catch { /* already gone */ }
				} else {
					const entry = sessions.get(page);
					if (entry) { try { entry.cdp.off(event, handler); } catch { /* already gone */ } }
				}
				break;
			}
		}
		if (pageSubs.size === 0) subscriptions.delete(page);
	}

	/**
	 * Runs fn with a CDP domain (e.g. 'Animation') enabled for the page.
	 * Records the domain so it is re-enabled on session re-open and disabled
	 * on dispose. fn receives the send handle; its return value is passed
	 * through. Never throws into the caller: CDP/domain failures surface as
	 * coded results.
	 */
	async function withDomain(page, domain, fn) {
		const openResult = await enableDomain(page, domain);
		if (openResult.status !== 'completed') return openResult;
		try {
			return { status: 'completed', result: await fn(send.bind(null, page)) };
		} catch (error) {
			return { status: 'failed', reason: `CDP ${domain} domain call failed: ${String(error?.message).split('\n')[0].slice(0, 200)}`, code: DOM_CDP_CODES.COMMAND_FAILED };
		}
	}

	async function enableDomain(page, domain) {
		if (!available()) return skipped('CDP needs Chromium');
		let entry = sessions.get(page);
		if (!entry || entry.detached) {
			const failure = await openSession(page);
			if (failure) return { status: 'failed', reason: failure.message, code: failure.code };
			entry = sessions.get(page);
		}
		let domains = enabledDomains.get(page);
		if (!domains) { domains = new Set(); enabledDomains.set(page, domains); }
		if (!domains.has(domain)) {
			try { await entry.cdp.send(`${domain}.enable`, {}); domains.add(domain); }
			catch (error) {
				return { status: 'failed', reason: `CDP ${domain}.enable failed: ${String(error?.message).split('\n')[0].slice(0, 200)}`, code: DOM_CDP_CODES.COMMAND_FAILED };
			}
		}
		return { status: 'completed', result: entry };
	}

	/** Disposes every cached session (double-dispose is a no-op). */
	async function dispose() {
		if (disposed) return;
		disposed = true;
		// External subscriptions are owned by the Phase 2 manager's lifecycle
		// (cleanupAll in the bridge's own dispose path); only remove our own
		// registrations from it, never its sessions.
		for (const [page, subs] of subscriptions) {
			for (const sub of subs) {
				if (sub.external) {
					try { external.removeEventListeners(page, sub.event, sub.handler); } catch { /* already gone */ }
				}
			}
		}
		for (const [page, domains] of enabledDomains) {
			for (const domain of domains) {
				const entry = sessions.get(page);
				if (entry) { try { await entry.cdp.send(`${domain}.disable`, {}); } catch { /* best effort */ } }
			}
		}
		enabledDomains.clear();
		subscriptions.clear();
		for (const entry of [...sessions.values()]) entry.cdp.detach().catch(() => {});
		sessions.clear();
	}

	return Object.freeze({ session, send, available, dispose, subscribe, unsubscribe, withDomain, size: () => sessions.size });
}
