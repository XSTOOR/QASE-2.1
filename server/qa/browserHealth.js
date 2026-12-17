/**
 * Browser connection health monitor for the DOM Intelligence Engine
 * (Phase 02 · ticket #22409).
 *
 * One monitor per run browser, created inside createQaBrowser. It reuses the
 * browser's EXISTING lifecycle listeners (browser 'disconnected', CDP context
 * page-close marks, cdp.session.* events) — it never registers a second
 * listener for an event some other layer already owns. The single addition
 * is ONE opt-in bounded health poll (QASE_BROWSER_HEALTH_INTERVAL_MS > 0)
 * probing cheap liveness with QASE_BROWSER_HEALTH_TIMEOUT_MS.
 *
 * Status vocabulary (superset of the CDP manager's):
 *   initializing · connecting · connected · reconnecting · disconnected ·
 *   unresponsive · failed · closed
 * CDP statuses are MAPPED into this vocabulary, never renamed.
 *
 * The monitor never throws into the engine: every path is guarded.
 */
import { resolveConnectionConfig } from './connectionConfig.js';
import { CDP_STATUS } from './cdp/errors.js';

export const HEALTH_VERSION = '1.0.0';

export const HEALTH_STATUS = Object.freeze({
	INITIALIZING: 'initializing',
	CONNECTING: 'connecting',
	CONNECTED: 'connected',
	RECONNECTING: 'reconnecting',
	DISCONNECTED: 'disconnected',
	UNRESPONSIVE: 'unresponsive',
	FAILED: 'failed',
	CLOSED: 'closed'
});

/** Maps a CDP manager status onto the health vocabulary (no renames there). */
export function mapCdpStatus(status) {
	switch (status) {
		case CDP_STATUS.CONNECTED: return HEALTH_STATUS.CONNECTED;
		case CDP_STATUS.RECONNECTING: return HEALTH_STATUS.RECONNECTING;
		case CDP_STATUS.FAILED: return HEALTH_STATUS.FAILED;
		case CDP_STATUS.CLOSED: return HEALTH_STATUS.CLOSED;
		case CDP_STATUS.DISCONNECTED: return HEALTH_STATUS.DISCONNECTED;
		case CDP_STATUS.INITIALIZING: return HEALTH_STATUS.INITIALIZING;
		case 'unsupported': return HEALTH_STATUS.INITIALIZING; // capability answer, not health
		default: return HEALTH_STATUS.INITIALIZING;
	}
}

/**
 * @param {object} options
 * @param {object} options.browser    The per-run Playwright browser object.
 * @param {object} [options.cdp]      The per-run CDP connection manager.
 * @param {object} [options.env]      process-style env (injectable for tests).
 * @param {object} [options.logger]   Operational logger ({ info(event, fields) }).
 * @param {string} [options.runId]    QASE run id for log correlation.
 * @param {() => boolean} [options.isClosing] Callback: true once browser.close() began.
 */
export function createBrowserHealthMonitor({ browser, cdp, env = process.env, logger, runId, isClosing = () => false, timers = globalThis } = {}) {
	const cfg = resolveConnectionConfig(env);
	const log = (event, fields) => { try { logger?.info?.(event, { runId, ...fields }); } catch { /* logging must never break a run */ } };

	const state = {
		version: HEALTH_VERSION,
		status: HEALTH_STATUS.INITIALIZING,
		connectedAt: undefined,
		lastHealthCheck: undefined,
		lastSuccessfulCommunication: undefined,
		lastResponseTimeMs: undefined,
		recentDisconnections: [],
		probeCount: 0,
		probeTimeouts: 0
	};

	let timer = undefined;
	let pollInFlight = false;

	function setStatus(next, reason) {
		if (state.status === next) return;
		const previous = state.status;
		state.status = next;
		log('browser.health.status', { from: previous, to: next, reason: reason ?? null });
	}

	function noteDisconnection(reason) {
		state.recentDisconnections.push({ at: Date.now(), reason: reason ?? 'unknown' });
		if (state.recentDisconnections.length > 10) state.recentDisconnections.shift();
	}

	/** Cheap liveness probe with a bounded timeout. Resolves {ok, ms} — never throws. */
	async function probe(timeoutMs = cfg.healthTimeoutMs) {
		const started = Date.now();
		try {
			const value = await withTimeout(
				(async () => {
					// Cheapest protocol-level probe: browser.version() works for every engine.
					// The active page is not touched, so the probe cannot mutate app state.
					await browser.version();
					return true;
				})(),
				timeoutMs
			);
			const ms = Date.now() - started;
			return { ok: value === true, ms, timedOut: false };
		} catch (error) {
			return { ok: false, ms: Date.now() - started, timedOut: error?.code === 'HEALTH_TIMEOUT' };
		}
	}

	function withTimeout(promise, ms) {
		return new Promise((resolve, reject) => {
			const t = setTimeout(() => reject(Object.assign(new Error('health probe timed out'), { code: 'HEALTH_TIMEOUT' })), ms);
			t.unref?.();
			promise.then(v => { clearTimeout(t); resolve(v); }, e => { clearTimeout(t); reject(e); });
		});
	}

	async function poll() {
		if (pollInFlight || isClosing()) return;
		pollInFlight = true;
		try {
			state.probeCount++;
			const result = await probe();
			state.lastHealthCheck = Date.now();
			if (result.ok) {
				state.lastSuccessfulCommunication = state.lastHealthCheck;
				state.lastResponseTimeMs = result.ms;
				if ([HEALTH_STATUS.UNRESPONSIVE, HEALTH_STATUS.RECONNECTING, HEALTH_STATUS.CONNECTING].includes(state.status)) {
					setStatus(HEALTH_STATUS.CONNECTED, 'health probe recovered');
				}
			} else if (result.timedOut) {
				state.probeTimeouts++;
				if (state.status !== HEALTH_STATUS.DISCONNECTED && state.status !== HEALTH_STATUS.CLOSED) {
					setStatus(HEALTH_STATUS.UNRESPONSIVE, `probe timed out after ${cfg.healthTimeoutMs}ms`);
				}
			}
			// A probe that fails without timing out (closed browser) is covered by the
			// disconnected listener; no status change here.
		} catch {
			// The monitor must never throw into the engine.
		} finally {
			pollInFlight = false;
		}
	}

	function start() {
		if (timer || cfg.healthIntervalMs <= 0) return; // OFF by default
		setStatus(HEALTH_STATUS.CONNECTING, 'health monitor attached');
			timer = timers.setInterval(() => poll().catch(() => {}), cfg.healthIntervalMs);
		timer.unref?.();
	}

	function stop() {
		if (timer) { try { timers.clearInterval(timer); } catch { /* already gone */ } }
		timer = undefined;
	}

	/** External lifecycle notifications (reusing existing listeners, not new ones). */
	const api = {
		start,
		stop,
		probe,
		/** The browser surfaced a connection: flip to connected. */
		markConnected(reason = 'browser connected') {
			if (state.status !== HEALTH_STATUS.CLOSED) {
				if (!state.connectedAt) state.connectedAt = Date.now();
				setStatus(HEALTH_STATUS.CONNECTED, reason);
			}
		},
		/** The browser's existing 'disconnected' listener fired. */
			markDisconnected(reason = 'browser disconnected') {
				// CLOSED is terminal: browser.close() fires 'disconnected' after
				// markClosing, and that must not resurrect a closed connection.
				if (state.status === HEALTH_STATUS.CLOSED) { noteDisconnection(reason); return; }
				noteDisconnection(reason);
				setStatus(HEALTH_STATUS.DISCONNECTED, reason);
			},
		markClosing(reason = 'browser closing') {
			setStatus(HEALTH_STATUS.CLOSED, reason);
			stop();
		},
		/** Map a CDP manager status onto the health vocabulary. */
		reflectCdp(cdpStatus) {
			const mapped = mapCdpStatus(cdpStatus);
			if (mapped === HEALTH_STATUS.CONNECTED && state.status !== HEALTH_STATUS.CLOSED) {
				if (!state.connectedAt) state.connectedAt = Date.now();
			}
			// CDP statuses refine, never override, the browser-level status.
			if ([HEALTH_STATUS.RECONNECTING, HEALTH_STATUS.FAILED].includes(mapped) && state.status === HEALTH_STATUS.CONNECTED) {
				setStatus(mapped, 'cdp session state');
			}
		},
		snapshot() {
			return {
				version: state.version,
				status: state.status,
				connectedAt: state.connectedAt,
				lastHealthCheck: state.lastHealthCheck,
				lastSuccessfulCommunication: state.lastSuccessfulCommunication,
				lastResponseTimeMs: state.lastResponseTimeMs,
				probeCount: state.probeCount,
				probeTimeouts: state.probeTimeouts,
				recentDisconnections: [...state.recentDisconnections],
				healthPollEnabled: cfg.healthIntervalMs > 0,
				healthIntervalMs: cfg.healthIntervalMs,
				healthTimeoutMs: cfg.healthTimeoutMs
			};
		}
	};

	return api;
}
