/**
 * Safari DOM Intelligence Engine — session manager
 * (Safari 00 ticket #23196; Prompt 00 Phases 02/03).
 *
 * Tracks Safari W3C sessions with dispose-on-abort cleanup, following the
 * repo's deleteSession dispose contract (server/store.js). Session records
 * validate against the contract in contracts.js before being returned —
 * malformed records are never handed to callers.
 */
import { randomUUID } from 'node:crypto';
import { safariResult } from './errors.js';
import { validateSafariSessionRecord } from './contracts.js';
import { createSafariLogger } from './logging.js';

const TERMINATED = new Set(['initialization_failed']);

/**
 * @param {object} [options]
 * @param {object} [options.webDriverManager]  Manager owning the W3C connection.
 * @param {object} [options.logger]             Structured logger.
 */
export function createSafariSessionManager(options = {}) {
	const webDriverManager = options.webDriverManager;
	const logger = options.logger ?? createSafariLogger();
	const platform = options.platform ?? process.platform;

	/** @type {Map<string, {record, driver, controller, terminatedAt}>} */
	const sessions = new Map();

	/**
	 * Create a session record. The WebDriver manager's connection state is
	 * snapshotted into browserName/browserVersion/os fields; on this Linux
	 * host creation still requires a live driver — otherwise it honestly
	 * returns environment/webdriver statuses without creating records.
	 *
	 * Phase 02 (#23525, SAF-CON-019): a live session acts as a single-session
	 * lock — a duplicate create while a session is live returns the existing
	 * session (alreadyConnected), never a second browser.
	 *
	 * Phase 02 (#23526): captures the ACTUAL W3C session identity from the
	 * live driver (getCapabilities) — browserName/browserVersion/platformName
	 * come from the endpoint's own response, never invented; records run/
	 * project/owner association; measures initialization duration.
	 */
	async function create({
		controller,
		browserVersion = '',
		os = '',
		capabilities = [],
		runId = '',
		projectId = '',
		ownerUserId = ''
	} = {}) {
		if (!webDriverManager?.isAlive()) {
			return safariResult(platform === 'darwin' ? 'webdriver_not_available' : 'environment_not_available', {
				reason: 'Cannot create a Safari session: no live WebDriver connection (connect() must succeed first).'
			});
		}
		const existing = liveSession();
		if (existing) {
			logger.event('session.duplicate-prevented', 'initialized', { sessionId: existing.record.sessionId });
			return safariResult('initialized', { data: { ...existing.record, alreadyConnected: true } });
		}
		const sessionId = `saf-${randomUUID().slice(0, 12)}`;
		const createdStartedAt = Date.now();
		// Actual W3C identity from the live session (SAF-CON-006). Values are
		// only what the endpoint reported — never fabricated. Read failures
		// (execute() returns a structured failure, or throws) leave identity
		// unknown — they do NOT fail session creation.
		let w3cIdentity = {};
		try {
			const session = await webDriverManager.execute('read-session-capabilities', (liveDriver) => {
				return liveDriver.getCapabilities?.() ?? liveDriver.getCapabilities;
			});
			const caps = session?.ok ? (session?.data?.value ?? session?.data) : null;
			if (caps && typeof caps === 'object') {
				const map = typeof caps.get === 'function' ? (k) => caps.get(k) : (k) => caps[k];
				const raw = typeof caps.toJSON === 'function' ? caps.toJSON() : (typeof caps.get === 'function' ? null : caps);
				w3cIdentity = {
					browserName: String(map('browserName') ?? ''),
					browserVersion: String(map('browserVersion') ?? map('version') ?? ''),
					platformName: String(map('platformName') ?? ''),
					w3cCapabilities: raw ?? undefined
				};
			}
		} catch (error) {
			logger.event('session.capabilities-read-failed', 'partially_supported', { error: String(error?.message ?? error) });
		}
		const record = {
			sessionId,
			engineId: 'safari',
			browserName: w3cIdentity.browserName || 'Safari',
			browserVersion: w3cIdentity.browserVersion || browserVersion,
			os: os || w3cIdentity.platformName || (platform === 'darwin' ? 'macOS' : ''),
			platformName: w3cIdentity.platformName,
			w3cCapabilities: w3cIdentity.w3cCapabilities,
			webdriverSessionId: readWebDriverSessionId(),
			webdriverUrl: webDriverManager.webdriverUrl || '',
			startedAt: new Date(createdStartedAt).toISOString(),
			status: 'initialized',
			initDurationMs: Date.now() - createdStartedAt,
			...(runId ? { runId } : {}),
			...(projectId ? { projectId } : {}),
			...(ownerUserId ? { ownerUserId } : {}),
			capabilities: capabilities.length ? capabilities : undefined
		};
		validateSafariSessionRecord(record); // throws → surfaced by the adapter's error mapping
		sessions.set(sessionId, { record, driver: null, controller: controller ?? null, terminatedAt: null });
		wireAbort(sessionId, controller);
		logger.event('session.created', 'initialized', {
			sessionId,
			browserVersion: record.browserVersion,
			platformName: record.platformName,
			os: record.os,
			initDurationMs: record.initDurationMs,
			runId: runId || undefined,
			projectId: projectId || undefined
		});
		return safariResult('initialized', { data: record });
	}

	/** Best-effort W3C session id from the live selenium driver (never fabricated). */
	function readWebDriverSessionId() {
		try {
			const id = webDriverManager?.session?.();
			return id ? String(id) : '';
		} catch {
			return '';
		}
	}

	/** Wire an AbortSignal so the session terminates on abort (dispose contract). */
	function wireAbort(sessionId, controller) {
		const signal = controller?.signal ?? controller;
		if (!signal || typeof signal.addEventListener !== 'function') return;
		const entry = sessions.get(sessionId);
		if (!entry) return;
		const onAbort = () => { void terminate(sessionId, 'session aborted'); };
		signal.addEventListener('abort', onAbort, { once: true });
	}

	function lookup(sessionId) {
		const entry = sessions.get(sessionId);
		if (!entry) return null;
		if (entry.terminatedAt) return { ...entry.record, status: 'initialization_failed', endedAt: entry.terminatedAt };
		return { ...entry.record };
	}

	function list() {
		return [...sessions.values()].filter(entry => !entry.terminatedAt).map(entry => ({ ...entry.record }));
	}

	/** Terminate a session: driver quit (if attached) + record closed. Idempotent. */
	async function terminate(sessionId, reason = 'explicit termination') {
		const entry = sessions.get(sessionId);
		if (!entry) {
			return safariResult('webdriver_not_available', { reason: `No Safari session "${sessionId}" exists to terminate.` });
		}
		if (entry.terminatedAt) {
			return safariResult('initialized', { data: { alreadyTerminated: true, endedAt: entry.terminatedAt } });
		}
		entry.terminatedAt = new Date().toISOString();
		let driverQuit = null;
		if (entry.driver?.quit) {
			try { driverQuit = await entry.driver.quit(); } catch (error) { driverQuit = { error: String(error.message ?? error) }; }
		}
		logger.event('session.terminated', 'initialized', { sessionId, reason, driverQuit: driverQuit ? 'done' : 'n/a' });
		return safariResult('initialized', { data: { sessionId, endedAt: entry.terminatedAt, reason } });
	}

	/** Terminate every live session (used on adapter terminate()). */
	async function terminateAll(reason = 'adapter termination') {
		const ids = [...sessions.entries()].filter(([, entry]) => !entry.terminatedAt).map(([id]) => id);
		for (const id of ids) await terminate(id, reason);
		return safariResult('initialized', { data: { terminated: ids.length } });
	}

	/** Attach a driver handle to a session (used by the adapter's createSession). */
	function attachDriver(sessionId, driver) {
		const entry = sessions.get(sessionId);
		if (!entry) return false;
		entry.driver = driver;
		return true;
	}

	/**
	 * Bind (or re-bind for the same owner) an owner to a session record —
	 * Phase 14 #24099 bind-on-first-touch. Honest: false when the session
	 * is unknown or owned by a DIFFERENT user; the record copy returned by
	 * lookup() reflects the new owner afterwards.
	 */
	function bindOwner(sessionId, userId) {
		const entry = sessions.get(sessionId);
		if (!entry) return false;
		if (entry.record.ownerUserId && entry.record.ownerUserId !== userId) return false;
		entry.record.ownerUserId = userId;
		return true;
	}

	/** Test-only: how many sessions are live (not terminated). */
	function liveCount() { return [...sessions.values()].filter(entry => !entry.terminatedAt).length; }

	/** The single live session entry, or null (single-session rule). */
	function liveSession() {
		for (const entry of sessions.values()) {
			if (!entry.terminatedAt) return entry;
		}
		return null;
	}

	/**
	 * Failure sweep (Phase 02 #23525): terminate every live session whose
	 * owning controller aborted or which is known-orphaned. Called on
	 * execution failure paths — interrupted executions must not leave live
	 * browser processes. Idempotent.
	 */
	async function sweepOrphaned(reason = 'failure sweep') {
		const orphaned = [...sessions.entries()].filter(([, entry]) => {
			if (entry.terminatedAt) return false;
			const signal = entry.controller?.signal ?? entry.controller;
			return !signal || signal.aborted === true;
		}).map(([id]) => id);
		let terminated = 0;
		for (const id of orphaned) {
			await terminate(id, reason);
			terminated++;
		}
		if (terminated) logger.event('session.swept', 'initialized', { terminated, reason });
		return safariResult('initialized', { data: { swept: terminated } });
	}

	return { create, lookup, list, terminate, terminateAll, attachDriver, bindOwner, liveCount, liveSession, sweepOrphaned };
}

export { TERMINATED };
