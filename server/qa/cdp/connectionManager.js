/**
 * CDP Connection Manager for the DOM Engine (Phase 2, ticket #21551).
 *
 * One manager per QA browser (created inside createQaBrowser, torn down in
 * browser.close()), so run isolation is structural: every session lives in
 * the per-run browser's own instance. Sessions are created lazily on the
 * existing Playwright Chromium pages — never on a new browser instance.
 *
 * Non-Chromium engines and remote (BrowserStack connectOverCDP) contexts
 * report `unsupported` with a reason; every call then returns a structured
 * unsupported result instead of throwing, so a QA run never fails because
 * CDP is unavailable.
 */
import { CDP_ERROR_CODES, CDP_STATUS, cdpError, classifyCdpFailure, unsupportedResult, isCdpError } from './errors.js';
import { cdpEvent, pageTargetLabel, sanitizedCdpError } from './logging.js';
import { createCdpDomainLayer } from './domains.js';
import { resolveConnectionConfig } from '../connectionConfig.js';

// Phase 02 (#22408): these were module constants; they are now resolved from
// the environment (validated, bounded) with the previous values as defaults,
// so an unset environment reproduces the old behavior exactly.
const DEFAULT_COMMAND_TIMEOUT_MS = 8000;
const MAX_RETRIES = 2;
const RETRY_BASE_DELAY_MS = 250;
const MAX_SESSIONS = 24;

function resolveLimits() {
	const cfg = resolveConnectionConfig();
	return {
		commandTimeoutMs: cfg.commandTimeoutMs,
		maxRetries: cfg.maxRetries,
		retryBaseDelayMs: cfg.retryBaseDelayMs,
		maxSessions: cfg.maxSessions
	};
}

// Resolved once per module load (and per createCdpConnectionManager call
// below) so tests can inject env before creating a manager. Unset env →
// exactly the previous hardcoded constants.
const CONFIGURED_LIMITS = resolveLimits();

function backoff(attempt) {
	return CONFIGURED_LIMITS.retryBaseDelayMs * Math.pow(2, attempt) + Math.floor(Math.random() * 100);
}

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

/**
 * @param {object} options
 * @param {object} options.browser   The live Playwright browser object (per run).
 * @param {string} options.engineId  Engine id ('chromium' | 'firefox' | 'webkit').
 * @param {object} [options.plan]    The run runtime plan ({ remote, ... }).
 * @param {string} [options.runId]   QASE run id, for log correlation.
 * @param {object} [options.logger]  Operational logger with .info(event, fields).
 */
export function createCdpConnectionManager({ browser, engineId, plan, runId, logger, env } = {}) {
	if (!browser) throw new TypeError('createCdpConnectionManager requires the per-run browser object.');
	// Phase 02 (#22408): per-manager limits resolved from env (injectable for
	// tests). Unset env → previous hardcoded constants, byte-identical.
	const limits = env ? resolveConnectionConfig(env) : CONFIGURED_LIMITS;
	const commandTimeoutMs = limits.commandTimeoutMs;
	const maxRetries = limits.maxRetries;
	const maxSessions = limits.maxSessions;
	if (limits.invalid?.length) {
		for (const note of limits.invalid) log(`cdp.config.invalid`, { runId, note });
	}
	const remote = Boolean(plan?.remote);
	// Edge Prompt 00 (#24334): Edge runs as Chromium-family, so page-level CDP
	// sessions attach exactly like Chromium's. 'edge' joins the gate; every
	// other engine (firefox/webkit) keeps its existing honest unsupported path.
	const supportsCdp = (engineId === 'chromium' || engineId === 'edge') && !remote;
	const reason = !supportsCdp
		? (remote ? 'Remote (connectOverCDP) contexts do not support page-level CDP sessions.'
			: `The ${engineId || 'selected'} engine does not support the Chrome DevTools Protocol; Playwright APIs remain the inspection path.`)
		: undefined;
	const browserRef = `run:${runId ?? 'unknown'}`;
	const unsupportedReason = reason; // captured for unsupportedResult returns

	// page → session record. Instance-private: no module-level mutable state.
	const sessions = new Map();
	const knownPages = new WeakSet();
	const ownContexts = new WeakSet();
	const retryBudget = new WeakMap(); // page → attempts

	let log = (event, fields) => { try { logger?.info?.(event, fields); } catch { /* logging must never break a run */ } };
	const emit = (name, status, page, extra) => {
		log(`cdp.session.${name}`, cdpEvent(name, { runId, browserRef, status, targetId: page ? pageTargetLabel(page) : undefined }, extra ?? {}));
	};
	emit('manager-created', supportsCdp ? CDP_STATUS.INITIALIZING : 'unsupported', null, reason ? { reason } : {});

	/** A context this run's browser created (ownership check). */
	function ownsPage(page) {
		try {
			const ctx = page?.context?.();
			return Boolean(ctx) && ownContexts.has(ctx);
		} catch {
			return false;
		}
	}

	/** Feature-detects newCDPSession on a live context of this browser. */
	async function contextSupportsCdp() {
		try {
			const ctx = browser.contexts?.()[0];
			return Boolean(ctx) && typeof ctx.newCDPSession === 'function';
		} catch {
			return false;
		}
	}

	function register(page) {
		if (!page || knownPages.has(page)) return;
		knownPages.add(page);
		// Crash/close detection: mark closed, never throw into executors.
		try {
			page.once('close', () => markClosed(page, 'page closed'));
			page.once('crash', () => markClosed(page, 'page crashed'));
		} catch { /* page already gone */ }
	}

	/** Registers every context this run creates so ownership checks work. */
	function registerContext(ctx) {
		if (!ctx || ownContexts.has(ctx)) return;
		ownContexts.add(ctx);
		// Pages the application itself opens (popups, second tabs).
		try {
			ctx.on('page', page => register(page));
		} catch { /* context already closed */ }
	}

	function markClosed(page, reason) {
		const record = sessions.get(page);
		if (!record || record.status === CDP_STATUS.CLOSED) return;
		record.status = CDP_STATUS.CLOSED;
		record.closedAt = Date.now();
		record.closeReason = reason;
		removeListeners(record);
		try { record.cdpSession?.detach?.().catch?.(() => {}); } catch { /* already gone */ }
		emit('closed', CDP_STATUS.CLOSED, page, { reason, sessionId: record.id });
	}

	/**
	 * Navigation bookkeeping (ticket #21553): the CDP session itself survives a
	 * navigation (same target), but every DOM nodeId and execution context the
	 * consumer cached is now stale. Mark it, emit it, and let the next command
	 * decide whether a fresh session is cheaper than a stale-state error.
	 */
	function noteNavigation(page, { frameId, isMain = true, url } = {}) {
		const record = sessions.get(page);
		if (!record) return { noted: false, reason: 'no session' };
		record.lastNavigationAt = Date.now();
		record.lastNavigationUrl = url ? pageTargetLabel({ url: () => url }) : undefined;
		record.domStale = true;
		record.navigations = (record.navigations ?? 0) + 1;
		if (isMain) {
			// Main-frame navigation invalidates ALL DOM state; child frames (iframes)
			// only invalidate their own subtree.
			record.mainFrameId = frameId;
			emit('navigation', record.status, page, { sessionId: record.id, frameId, main: true, navigations: record.navigations });
		}
		return { noted: true, domStale: true };
	}

	/** True when the session's DOM state predates the last navigation. */
	function isDomStale(page) {
		return Boolean(sessions.get(page)?.domStale);
	}

	/** Clears the stale marker after the consumer rebuilt its DOM cache. */
	function clearDomStale(page) {
		const record = sessions.get(page);
		if (record) record.domStale = false;
	}

	/**
	 * Forces a fresh CDP session for a page (after heavy navigations, context
	 * destruction, or consumer request). The old session is detached first.
	 */
	async function recreateSession(page, { reason = 'recreate' } = {}) {
		if (!supportsCdp) return unsupportedResult(unsupportedReason);
		const existing = sessions.get(page);
		if (existing) await detachSession(page).catch(() => {});
		const fresh = await createSession(page);
		emit('recreated', fresh.status, page, { sessionId: fresh.id, reason });
		return sessionSummary(fresh);
	}

	function removeListeners(record) {
		for (const off of record.listenerRemovers) { try { off(); } catch { /* noop */ } }
		record.listenerRemovers = [];
	}

	function sessionSummary(record) {
		return {
			status: record.status,
			created: record.createdAt,
			closed: record.closedAt,
			reason: record.closeReason ?? record.reason,
			domains: [...record.enabledDomains],
			commandCount: record.commandCount,
			errorCount: record.errorCount,
			retryCount: record.retryCount,
			navigations: record.navigations ?? 0,
			domStale: Boolean(record.domStale)
		};
	}

	/** Session for a page, creating it lazily. Throws structured CdpError. */
	async function createSession(page) {
		register(page);
		const existing = sessions.get(page);
		if (existing && existing.status === CDP_STATUS.CONNECTED) return existing;
		if (!supportsCdp) throw cdpError(CDP_ERROR_CODES.UNSUPPORTED, reason, { runId, reason });
		if (page.isClosed()) throw cdpError(CDP_ERROR_CODES.CLOSED, 'The page is already closed.', { runId });
		if (!ownsPage(page)) throw cdpError(CDP_ERROR_CODES.NOT_OWNED, 'The page does not belong to this run\'s browser.', { runId });
		if (sessions.size >= maxSessions && !sessions.has(page)) throw cdpError(CDP_ERROR_CODES.FAILED, `CDP session limit reached (${maxSessions}).`, { runId, attempts: sessions.size });
		if (!await contextSupportsCdp()) throw cdpError(CDP_ERROR_CODES.UNSUPPORTED, 'This browser context does not support newCDPSession.', { runId, reason: 'no newCDPSession on context' });

		const previous = sessions.get(page);
		if (previous) { markClosed(page, 'recreating'); }

		const record = {
			page,
			id: `cdp-${Math.random().toString(36).slice(2, 10)}`,
			cdpSession: undefined,
			status: CDP_STATUS.INITIALIZING,
			enabledDomains: new Set(),
			listenerRemovers: [],
			createdAt: Date.now(),
			closedAt: undefined,
			closeReason: undefined,
			commandCount: 0,
			errorCount: 0,
			retryCount: 0
		};
		sessions.set(page, record);
		emit('creating', CDP_STATUS.INITIALIZING, page, { sessionId: record.id });
		try {
			record.cdpSession = await page.context().newCDPSession(page);
		} catch (error) {
			const classified = classifyCdpFailure(error, { runId, targetId: pageTargetLabel(page) });
			record.status = CDP_ERROR_CODES.DETACHED === classified.code ? CDP_STATUS.FAILED : CDP_STATUS.FAILED;
			record.reason = classified.message;
			record.errorCount++;
			emit('error', CDP_STATUS.FAILED, page, { sessionId: record.id, error: sanitizedCdpError(classified) });
			sessions.delete(page);
			throw classified;
		}
		record.status = CDP_STATUS.CONNECTED;
		try {
			record.cdpSession.once('disconnected', () => {
				if (record.status === CDP_STATUS.CLOSED) return;
				record.status = CDP_STATUS.DISCONNECTED;
				emit('disconnected', CDP_STATUS.DISCONNECTED, page, { sessionId: record.id });
			});
		} catch { /* older protocol clients */ }
		emit('created', CDP_STATUS.CONNECTED, page, { sessionId: record.id });
		return record;
	}

	/** The session record for a page, or undefined. */
	function getSession(page) {
		const record = sessions.get(page);
		return record ? { ...sessionSummary(record), id: record.id } : undefined;
	}

	/** Connection status for a page's session (or the manager's capability state). */
	function getConnectionStatus(page) {
		if (page === undefined) return supportsCdp ? CDP_STATUS.INITIALIZING : 'unsupported';
		const record = sessions.get(page);
		if (!record) return supportsCdp ? CDP_STATUS.INITIALIZING : 'unsupported';
		return record.status;
	}

	/**
	 * Sends a CDP command with a bounded timeout. Returns the raw protocol
	 * result, or throws a classified CdpError. Unsupported capability →
	 * structured unsupported result (never a throw).
	 */
	async function sendCommand(page, method, params, { timeoutMs = commandTimeoutMs, signal } = {}) {
		if (!supportsCdp) return unsupportedResult(reason);
		const record = sessions.get(page);
		if (!record || [CDP_STATUS.CLOSED, CDP_STATUS.FAILED, CDP_STATUS.DISCONNECTED].includes(record?.status)) {
			// Lazy (re)creation for pages that navigated, failed or were never connected.
			let created;
			try {
				created = await createSession(page);
			} catch (error) {
				if (isCdpError(error) && error.code === CDP_ERROR_CODES.UNSUPPORTED) return unsupportedResult(error.reason ?? error.message);
				throw error;
			}
			return sendCommandOn(created, method, params, { timeoutMs, signal });
		}
		return sendCommandOn(record, method, params, { timeoutMs, signal });
	}

	async function sendCommandOn(record, method, params, { timeoutMs, signal } = {}) {
		const { page, cdpSession } = record;
		record.commandCount++;
		emit('command', record.status, page, { sessionId: record.id, method: String(method).slice(0, 120) });
		let command;
		try {
			command = cdpSession.send(method, params ?? {});
		} catch (error) {
			// Synchronous throw from send(): classify and record like an async failure.
			record.errorCount++;
			const classified = isCdpError(error) ? error : classifyCdpFailure(error, { runId, targetId: pageTargetLabel(page) });
			emit('command-error', record.status, page, { sessionId: record.id, method: String(method).slice(0, 120), error: sanitizedCdpError(classified) });
			if (classified.code === CDP_ERROR_CODES.DETACHED) markClosed(page, 'session detached');
			else if (classified.code === CDP_ERROR_CODES.DISCONNECTED) record.status = CDP_STATUS.DISCONNECTED;
			throw classified;
		}
		let clearGuard;
		const guard = new Promise((_, reject) => {
			const timer = setTimeout(() => reject(cdpError(CDP_ERROR_CODES.TIMEOUT, `CDP command ${method} timed out after ${timeoutMs}ms.`, { runId, targetId: pageTargetLabel(page), retriable: true })), timeoutMs);
			const onAbort = () => {
				clearTimeout(timer);
				reject(cdpError(CDP_ERROR_CODES.TIMEOUT, `CDP command ${method} aborted.`, { runId, targetId: pageTargetLabel(page) }));
			};
			signal?.addEventListener('abort', onAbort, { once: true });
			if (signal?.aborted) onAbort();
			clearGuard = () => { clearTimeout(timer); signal?.removeEventListener?.('abort', onAbort); };
		});
		try {
			return await Promise.race([command, guard]);
		} catch (error) {
			record.errorCount++;
			const classified = isCdpError(error) ? error : classifyCdpFailure(error, { runId, targetId: pageTargetLabel(page) });
			emit('command-error', record.status, page, { sessionId: record.id, method: String(method).slice(0, 120), error: sanitizedCdpError(classified) });
			if (classified.code === CDP_ERROR_CODES.DETACHED) markClosed(page, 'session detached');
			else if (classified.code === CDP_ERROR_CODES.DISCONNECTED) record.status = CDP_STATUS.DISCONNECTED;
			throw classified;
		} finally {
			clearGuard?.();
		}
	}

	/** Attempts recovery for a disconnected-but-alive page. Bounded retries with backoff. */
	async function reconnectSession(page) {
		if (!supportsCdp) return unsupportedResult(reason);
		const record = sessions.get(page);
		if (!record) return createSession(page).then(r => sessionSummary(r));
		if (record.status === CDP_STATUS.CONNECTED) return sessionSummary(record);
		if (page.isClosed()) { markClosed(page, 'page closed during reconnect'); return sessionSummary(record); }
		record.status = CDP_STATUS.RECONNECTING;
		record.retryCount++;
		emit('reconnecting', CDP_STATUS.RECONNECTING, page, { sessionId: record.id });
		const budget = (retryBudget.get(page) ?? 0) + 1;
		retryBudget.set(page, budget);
		if (budget > maxRetries) {
			record.status = CDP_STATUS.FAILED;
			record.reason = `Recovery exhausted after ${maxRetries} attempts.`;
			emit('reconnect-failed', CDP_STATUS.FAILED, page, { sessionId: record.id, reason: record.reason });
			return sessionSummary(record);
		}
		await sleep(backoff(budget - 1));
		// Revalidate references before reconnecting.
		if (page.isClosed()) { markClosed(page, 'page closed during reconnect'); return sessionSummary(record); }
		if (!ownsPage(page)) { markClosed(page, 'page left this browser'); return sessionSummary(record); }
		markClosed(page, 'reconnecting');
		sessions.delete(page);
		try {
			const fresh = await createSession(page);
			retryBudget.delete(page);
			return sessionSummary(fresh);
		} catch (error) {
			return sessionSummary(record.status === CDP_STATUS.CONNECTED ? record : { ...record, status: CDP_STATUS.FAILED, reason: String(error?.message ?? error).slice(0, 300) });
		}
	}

	/** Detaches one page's CDP session safely (idempotent). */
	async function detachSession(page) {
		if (!supportsCdp) return unsupportedResult(reason);
		const record = sessions.get(page);
		if (!record) return { detached: true, reason: 'no session' };
		if (record.status !== CDP_STATUS.CLOSED) {
			record.status = CDP_STATUS.CLOSED;
			record.closedAt = Date.now();
			record.closeReason = 'detached';
			removeListeners(record);
			emit('detaching', CDP_STATUS.CLOSED, page, { sessionId: record.id });
			try { await record.cdpSession?.detach?.(); } catch { /* already gone */ }
			emit('detached', CDP_STATUS.CLOSED, page, { sessionId: record.id });
		}
		sessions.delete(page);
		return { detached: true };
	}

	/**
	 * Frame-level support (ticket #21553). CDP commands are page-scoped; frame
	 * targeting is a parameter. This helper resolves a Playwright Frame to a
	 * CDP frameId via the page's frame tree, so consumers can command into
	 * iframes. Cross-origin frames are legal CDP targets in Chromium; what is
	 * NOT possible is inspecting a frame that was detached — that returns a
	 * structured frame-level error the consumer distinguishes from an app defect.
	 */
	async function frameFor(page, frame) {
		if (!supportsCdp) return unsupportedResult(unsupportedReason);
		const record = sessions.get(page);
		if (!record) throw cdpError(CDP_ERROR_CODES.CLOSED, 'No CDP session for this page; create it first.', { runId });
		try {
			const tree = await sendCommandOn(record, 'Page.getFrameTree', {}, { timeoutMs: 4000 });
			const frames = [];
			(function walk(node) {
				frames.push(node.frame);
				for (const child of node.childFrames ?? []) walk(child);
			})(tree.frameTree);
			const main = frames.find(f => !f.parentId) ?? frames[0];
			// No frame requested → the main frame.
			if (!frame) return { frameId: main?.id, mainFrameId: main?.id, found: Boolean(main) };
			// Match by Playwright frame url (both sanitized to origin+path).
			const label = pageTargetLabel(frame);
			const target = frames.find(f => frameLabelMatches(f.url, label));
			return {
				frameId: (target ?? main)?.id,
				mainFrameId: main?.id,
				...(target ? { found: true } : { found: false, reason: 'The frame is not in the page\'s frame tree (detached or cross-context).' })
			};
		} catch (error) {
			const classified = isCdpError(error) ? error : classifyCdpFailure(error, { runId, targetId: pageTargetLabel(page) });
			throw cdpError(CDP_ERROR_CODES.COMMAND_FAILED, `Could not resolve the frame tree: ${classified.message}`, { runId });
		}
	}

	/** Does a CDP frame URL match a Playwright frame label (origin+path)? */
	function frameLabelMatches(cdpUrl, label) {
		try {
			const a = new URL(cdpUrl);
			const b = new URL(label);
			return a.origin === b.origin && a.pathname === b.pathname;
		} catch { return false; }
	}

	/**
	 * Sends a command scoped to a frame (e.g. DOM.resolveNode inside an iframe):
	 * attaches frameId where the method supports it, or uses DOM.requestNode /
	 * executionContextId semantics via the consumer. Frame-not-found answers a
	 * structured frame-level result, never an app-defect error.
	 */
	async function sendFrameCommand(page, frame, method, params, options = {}) {
		const resolution = await frameFor(page, frame);
		if (resolution?.unsupported) return resolution;
		if (resolution.found === false) {
			return { frameUnavailable: true, reason: resolution.reason, frameId: undefined };
		}
		const scoped = { ...(params ?? {}), frameId: resolution.frameId };
		try {
			return await sendCommand(page, method, scoped, options);
		} catch (error) {
			// A protocol error naming the frame is a frame-level limitation, not a site bug.
			const message = String(error?.message ?? '');
			if (/frame|Frame/i.test(message) && /not found|No frame|Invalid frame|Couldn't find/i.test(message)) {
				return { frameUnavailable: true, reason: message.slice(0, 300), frameId: resolution.frameId };
			}
			throw error;
		}
	}

	/** Releases session resources for a page (after execution or page close). */
	async function cleanupSession(page, { reason = 'cleanup' } = {}) {
		const record = sessions.get(page);
		if (!record) return;
		await detachSession(page).catch(() => {});
		if (record) emit('cleanup', CDP_STATUS.CLOSED, page, { sessionId: record.id, reason });
	}

	/** Releases every session (browser teardown path). */
	async function cleanupAll() {
		const pages = [...sessions.keys()];
		for (const page of pages) await cleanupSession(page, { reason: 'browser close' }).catch(() => {});
		emit('manager-closed', CDP_STATUS.CLOSED, null, { sessions: pages.length });
	}

	// Domain management & event subscriptions (ticket #21552).
	const domainLayer = createCdpDomainLayer({ sessions, sendCommandOn, emit, runId, logger });

	return {
		register,
		registerContext,
		createSession,
		getSession,
		getConnectionStatus,
		sendCommand,
		reconnectSession,
		recreateSession,
		noteNavigation,
		isDomStale,
		clearDomStale,
		frameFor,
		sendFrameCommand,
		detachSession,
		cleanupSession,
		cleanupAll,
		enableDomains: (page, domains, options) => domainLayer.enableDomains(page, domains, options),
		subscribeToEvents: (page, event, handler) => domainLayer.subscribeToEvents(page, event, handler),
		removeEventListeners: (page, event, handler) => domainLayer.removeEventListeners(page, event, handler),
		isDomainEnabled: domainLayer.isDomainEnabled,
		domainFailures: domainLayer.domainFailures,
		supported: () => (supportsCdp ? { supported: true } : { supported: false, reason }),
		listSessions: () => [...sessions.keys()].map(page => ({ target: pageTargetLabel(page), ...getSession(page) }))
	};
}
