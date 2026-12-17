/**
 * Edge DOM Intelligence Engine — session manager (PHASE 02, ticket #24434).
 *
 * Prompt 02 §4–§5: unique session IDs, full session metadata, isolated
 * contexts by default, viewport/deviceScaleFactor/locale/timezone config,
 * controlled storage-state reuse only when explicitly authorized, statuses
 * INITIALIZING/CONNECTED/ACTIVE/UNHEALTHY/DISCONNECTED/CLOSING/CLOSED/FAILED.
 *
 * Built on the Safari sessionManager *pattern* (server/safari/sessionManager.js):
 * sessionId 'edge-<uuid12>', single-session-lock concept generalized to
 * QASE_EDGE_MAX_CONCURRENT, wireAbort dispose contract, sweepOrphaned,
 * bindOwner. Operates over the shared Edge adapter's live browser — ONE
 * browser, many isolated contexts; never a second browser.
 *
 * Honesty rules:
 *  - Session creation requires a live adapter connection; no records are
 *    fabricated without one.
 *  - Metadata carries ONLY observed facts (version from browser.version(),
 *    OS from process.platform, pid only when the browser exposes it —
 *    Playwright does not, so processInfo.pid is null, never invented).
 *  - Cookie/localStorage/sessionStorage isolation is Playwright-context
 *    default; storage-state reuse happens ONLY when the caller passes an
 *    explicit authorizedStorageState (§5).
 */
import { randomUUID } from 'node:crypto';
import { edgeResult } from './errors.js';

export const EDGE_SESSION_MANAGER_VERSION = '1.0.0';

export const EDGE_SESSION_STATUSES = Object.freeze([
	'INITIALIZING',
	'CONNECTED',
	'ACTIVE',
	'UNHEALTHY',
	'DISCONNECTED',
	'CLOSING',
	'CLOSED',
	'FAILED',
]);

const TERMINAL_STATUSES = new Set(['CLOSED', 'FAILED']);

const DEFAULT_VIEWPORT = Object.freeze({ width: 1280, height: 720 });

function nowIso() { return new Date().toISOString(); }

/**
 * @param {object} [options]
 * @param {object} options.adapter Edge adapter (createEdgeAdapter() result) — must expose initialize/connectionInfo/createSession/releaseSession.
 * @param {object} [options.logger] structured logger {event, error}.
 * @param {() => string} [options.now] injectable clock (ISO).
 */
export function createEdgeSessionManager(options = {}) {
	const adapter = options.adapter;
	const logger = options.logger ?? { event: () => {}, error: () => {} };
	const now = options.now ?? nowIso;
	const os = options.os ?? process.platform;

	/** @type {Map<string, {record, context, page, controller, status, terminatedAt}>} */
	const sessions = new Map();

	function liveCount() {
		return [...sessions.values()].filter(entry => !TERMINAL_STATUSES.has(entry.status)).length;
	}

	function configSnapshot() {
		return adapter?.connectionInfo?.() ?? null;
	}

	/**
	 * Create an isolated Edge session.
	 *
	 * @param {object} [request]
	 * @param {string} [request.sessionKey] logical key (not the session id).
	 * @param {string} [request.executionId] linking phase execution record.
	 * @param {string} [request.phaseId] e.g. 'edge-dom-02'.
	 * @param {string} [request.runId] QA run linkage (run lifecycle).
	 * @param {object} [request.viewport] {width, height} (validated 200–4000 / 200–4000).
	 * @param {number} [request.deviceScaleFactor] (validated 1, 2, 3).
	 * @param {string} [request.locale] BCP-47 (validated /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/).
	 * @param {string} [request.timezone] IANA (validated /^[A-Za-z0-9_+\-/]+$/).
	 * @param {object} [request.authorizedStorageState] EXPLICIT authorized storage-state
	 *   reuse (§5). Pass ONLY when the caller has explicit authorization; the
	 *   record stores a digest-free marker (contents are never logged).
	 * @param {object} [request.controller] AbortSignal/controller — abort closes the session.
	 * @param {number} [request.navigationTimeoutMs] default nav timeout for the page.
	 * @param {number} [request.actionTimeoutMs] default action timeout for the page.
	 * @returns {Promise<object>} edgeResult — data: {session record, context, page}.
	 */
	async function createSession(request = {}) {
		if (!adapter) return edgeResult('initialization_failed', { reason: 'Edge session manager: no adapter injected.' });
		const info = configSnapshot();
		if (!info || info.status !== 'ready_for_next_phase') {
			return edgeResult('initialization_failed', {
				reason: `No live Edge browser connection (adapter status: ${info?.status ?? 'unknown'}) — initialize() must succeed first.`,
				data: { nextAction: 'Call adapter.initialize() and resolve any Edge availability failure first.' },
			});
		}
		if (liveCount() >= info.maxConcurrent) {
			return edgeResult('session_limit_reached', {
				reason: `Edge concurrent-session limit reached (${liveCount()}/${info.maxConcurrent} via QASE_EDGE_MAX_CONCURRENT).`,
			});
		}

		// --- validated session options (strict catalogue convention) ---
		const invalid = [];
		const viewport = request.viewport ?? DEFAULT_VIEWPORT;
		const validatedViewport = {
			width: Number.isInteger(viewport.width) && viewport.width >= 200 && viewport.width <= 4000 ? viewport.width : (invalid.push('viewport.width must be an integer 200–4000'), DEFAULT_VIEWPORT.width),
			height: Number.isInteger(viewport.height) && viewport.height >= 200 && viewport.height <= 4000 ? viewport.height : (invalid.push('viewport.height must be an integer 200–4000'), DEFAULT_VIEWPORT.height),
		};
		const dsf = request.deviceScaleFactor;
		const validatedDsf = (dsf === undefined || [1, 2, 3].includes(dsf)) ? dsf : (invalid.push('deviceScaleFactor must be 1, 2, or 3'), undefined);
		const locale = request.locale;
		const validatedLocale = (locale === undefined || (typeof locale === 'string' && /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(locale))) ? locale : (invalid.push('locale must be BCP-47 like "en-US"'), undefined);
		const timezone = request.timezone;
		const validatedTimezone = (timezone === undefined || (typeof timezone === 'string' && /^[A-Za-z0-9_+\-/]+$/.test(timezone))) ? timezone : (invalid.push('timezone must be an IANA name like "America/New_York"'), undefined);

		const sessionId = `edge-${randomUUID().slice(0, 12)}`;
		const entry = {
			record: {
				sessionId,
				sessionKey: request.sessionKey ?? sessionId,
				engineId: 'edge',
				browserName: 'Microsoft Edge',
				browserChannel: info.strategy === 'playwright-channel' ? (request.channel ?? 'msedge') : 'stable (executable-path)',
				browserVersion: info.version,
				edgeStrategy: info.strategy,
				executablePath: info.executablePath,
				os: os === 'linux' ? 'Linux' : os,
				platform: os,
				headless: info.headless,
				// Playwright does not expose the browser process PID — recorded
				// honestly as null, never invented.
				processInfo: { pid: null, note: 'Playwright does not expose the browser process pid' },
				viewport: validatedViewport,
				deviceScaleFactor: validatedDsf,
				locale: validatedLocale,
				timezone: validatedTimezone,
				storageStateReuse: request.authorizedStorageState ? 'authorized' : 'none (isolated context default)',
				...(request.executionId ? { executionId: request.executionId } : {}),
				...(request.phaseId ? { phaseId: request.phaseId } : {}),
				...(request.runId ? { runId: request.runId } : {}),
				created: now(),
				lastHealthCheck: null,
				healthStatus: null,
				invalidOptions: invalid,
			},
			context: null,
			page: null,
			controller: request.controller ?? null,
			status: 'INITIALIZING',
			terminatedAt: null,
		};
		sessions.set(sessionId, entry);

		try {
			const context = await adapter._browser().newContext({
				viewport: validatedViewport,
				...(validatedDsf !== undefined ? { deviceScaleFactor: validatedDsf } : {}),
				...(validatedLocale !== undefined ? { locale: validatedLocale } : {}),
				...(validatedTimezone !== undefined ? { timezoneId: validatedTimezone } : {}),
				// §5 isolated by default: no storageState unless EXPLICITLY authorized.
				...(request.authorizedStorageState ? { storageState: request.authorizedStorageState } : {}),
			});
			const page = await context.newPage();
			// Session-level timeouts (§6) from validated config defaults.
			const navTimeout = request.navigationTimeoutMs ?? adapter._sessionDefaults()?.navigationTimeoutMs ?? 30000;
			const actionTimeout = request.actionTimeoutMs ?? adapter._sessionDefaults()?.actionTimeoutMs ?? 15000;
			try { page.setDefaultNavigationTimeout(navTimeout); } catch { /* best-effort */ }
			try { page.setDefaultTimeout(actionTimeout); } catch { /* best-effort */ }
			entry.context = context;
			entry.page = page;
			entry.status = 'CONNECTED';
			wireAbort(sessionId, request.controller);
			logger.event?.('edge_session_created', {
				sessionId,
				strategy: info.strategy,
				version: info.version,
				viewport: validatedViewport,
				storageStateReuse: entry.record.storageStateReuse,
				executionId: request.executionId,
				phaseId: request.phaseId,
				runId: request.runId,
				invalidOptions: invalid.length ? invalid : undefined,
			});
			return edgeResult('initialized', { data: { ...entry.record, status: 'CONNECTED', context, page } });
		} catch (error) {
			entry.status = 'FAILED';
			entry.terminatedAt = now();
			const reason = String(error?.message ?? error).split('\n')[0].slice(0, 300);
			logger.error?.('edge_session_create_failed', { sessionId, reason });
			return edgeResult('session_initialization_failed', {
				reason: `Edge session "${sessionId}" failed to initialize: ${reason}`,
				data: { sessionId, failedStatus: 'FAILED' },
			});
		}
	}

	/**
	 * Mark a session ACTIVE (first page navigation/action in progress).
	 * Idempotent; unknown session → honest failure.
	 */
	function activate(sessionId) {
		const entry = sessions.get(sessionId);
		if (!entry) return edgeResult('not_found', { reason: `No Edge session "${sessionId}".` });
		if (TERMINAL_STATUSES.has(entry.status)) {
			return edgeResult('session_closed', { reason: `Session "${sessionId}" is ${entry.status}.` });
		}
		entry.status = 'ACTIVE';
		return edgeResult('initialized', { data: lookup(sessionId) });
	}

	/** Wire an AbortSignal so the session closes on abort (dispose contract). */
	function wireAbort(sessionId, controller) {
		const signal = controller?.signal ?? controller;
		if (!signal || typeof signal.addEventListener !== 'function') return;
		const entry = sessions.get(sessionId);
		if (!entry) return;
		signal.addEventListener('abort', () => { void close(sessionId, 'session aborted'); }, { once: true });
	}

	function lookup(sessionId) {
		const entry = sessions.get(sessionId);
		if (!entry) return null;
		return { ...entry.record, status: entry.status, ...(entry.terminatedAt ? { endedAt: entry.terminatedAt } : {}) };
	}

	/**
	 * Internal entry accessor (session page/context for the health monitor and
	 * CDP service — Phase 02 layer wiring). Returns the LIVE entry or null;
	 * never exposes it in API responses.
	 */
	function _entry(sessionId) {
		return sessions.get(sessionId) ?? null;
	}

	function list() {
		return [...sessions.values()].map(entry => ({ ...entry.record, status: entry.status, ...(entry.terminatedAt ? { endedAt: entry.terminatedAt } : {}) }));
	}

	/**
	 * Controlled shutdown of ONE session: page → context, status CLOSING →
	 * CLOSED (or FAILED when cleanup itself fails — honest, recorded).
	 * Idempotent; never touches the shared browser or other sessions.
	 */
	async function close(sessionId, reason = 'explicit close') {
		const entry = sessions.get(sessionId);
		if (!entry) {
			return edgeResult('not_found', { reason: `No Edge session "${sessionId}" exists to close.` });
		}
		if (TERMINAL_STATUSES.has(entry.status)) {
			return edgeResult('initialized', { data: { alreadyClosed: true, sessionId, status: entry.status, endedAt: entry.terminatedAt } });
		}
		// Re-entry guard: an abort-triggered close racing an explicit close must
		// not double-close (double-close would look like a cleanup failure).
		if (entry.status === 'CLOSING') {
			// Wait for the in-flight close to settle, then report its outcome.
			for (let i = 0; i < 50 && entry.status === 'CLOSING'; i++) {
				await new Promise(resolve => setTimeout(resolve, 5));
			}
			return edgeResult('initialized', { data: { alreadyClosed: true, sessionId, status: entry.status, endedAt: entry.terminatedAt } });
		}
		entry.status = 'CLOSING';
		let cleanupError = null;
		try {
			// Page first (context close would close it anyway, but explicit order
			// keeps failure attribution clear).
			try { await entry.page?.close(); } catch (error) { cleanupError = `page: ${String(error?.message ?? error).slice(0, 150)}`; }
			try { await entry.context?.close(); } catch (error) { cleanupError = `${cleanupError ? cleanupError + '; ' : ''}context: ${String(error?.message ?? error).slice(0, 150)}`; }
		} finally {
			entry.terminatedAt = now();
			if (cleanupError) {
				entry.status = 'FAILED';
				logger.error?.('edge_session_cleanup_failed', { sessionId, reason: cleanupError });
			} else {
				entry.status = 'CLOSED';
			}
			logger.event?.('edge_session_closed', { sessionId, closeReason: reason, status: entry.status, cleanupError: cleanupError ?? undefined });
		}
		return edgeResult('initialized', { data: { sessionId, status: entry.status, endedAt: entry.terminatedAt, ...(cleanupError ? { cleanupError } : {}) } });
	}

	/** Close every live session (used on adapter shutdown). */
	async function closeAll(reason = 'session manager shutdown') {
		const ids = [...sessions.entries()].filter(([, entry]) => !TERMINAL_STATUSES.has(entry.status)).map(([id]) => id);
		for (const id of ids) await close(id, reason);
		return edgeResult('initialized', { data: { closed: ids.length } });
	}

	/**
	 * Record a health check result against a session (from the health
	 * monitor, #24435): UNHEALTHY/DISCONNECTED statuses land here.
	 */
	function recordHealth(sessionId, healthStatus) {
		const entry = sessions.get(sessionId);
		if (!entry) return edgeResult('not_found', { reason: `No Edge session "${sessionId}".` });
		entry.record.lastHealthCheck = now();
		entry.record.healthStatus = healthStatus;
		if (healthStatus === 'UNHEALTHY' && !TERMINAL_STATUSES.has(entry.status) && entry.status !== 'CLOSING') {
			entry.status = 'UNHEALTHY';
		} else if (healthStatus === 'DISCONNECTED' && !TERMINAL_STATUSES.has(entry.status) && entry.status !== 'CLOSING') {
			entry.status = 'DISCONNECTED';
		}
		return edgeResult('initialized', { data: lookup(sessionId) });
	}

	/**
	 * Mark a session DISCONNECTED on unexpected browser termination (reported
	 * by the health monitor) — the record stays for forensics; sweep then
	 * closes it.
	 */
	function markDisconnected(sessionId, reason) {
		const entry = sessions.get(sessionId);
		if (!entry) return edgeResult('not_found', { reason: `No Edge session "${sessionId}".` });
		if (!TERMINAL_STATUSES.has(entry.status)) entry.status = 'DISCONNECTED';
		entry.record.disconnectReason = String(reason ?? 'unexpected termination').slice(0, 300);
		return edgeResult('initialized', { data: lookup(sessionId) });
	}

	/**
	 * Bind (or re-bind for the same owner) an owner to a session record —
	 * Safari bind-on-first-touch pattern. Honest false when unknown or owned
	 * by a DIFFERENT user.
	 */
	function bindOwner(sessionId, userId) {
		const entry = sessions.get(sessionId);
		if (!entry) return false;
		if (entry.record.ownerUserId && entry.record.ownerUserId !== userId) return false;
		entry.record.ownerUserId = userId;
		return true;
	}

	/**
	 * Failure sweep: close every live session whose owning controller aborted
	 * (or which has none — defensive) so interrupted executions never leave
	 * orphan contexts. Idempotent.
	 */
	async function sweepOrphaned(reason = 'failure sweep') {
		const orphaned = [...sessions.entries()].filter(([, entry]) => {
			if (TERMINAL_STATUSES.has(entry.status)) return false;
			const signal = entry.controller?.signal ?? entry.controller;
			return !signal || signal.aborted === true;
		}).map(([id]) => id);
		let closed = 0;
		for (const id of orphaned) {
			await close(id, reason);
			closed++;
		}
		if (closed) logger.event?.('edge_sessions_swept', { closed, reason });
		return edgeResult('initialized', { data: { swept: closed } });
	}

	return {
		version: EDGE_SESSION_MANAGER_VERSION,
		createSession,
		activate,
		lookup,
		_entry,
		list,
		close,
		closeAll,
		recordHealth,
		markDisconnected,
		bindOwner,
		sweepOrphaned,
		liveCount,
		EDGE_SESSION_STATUSES,
	};
}
