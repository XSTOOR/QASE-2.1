/**
 * Safari connection health monitoring (Phase 02 · ticket #23527, Prompt 02 §8).
 *
 * Modeled on server/qa/browserHealth.js but for the W3C WebDriver
 * connection: bounded probes against the live Safari session, connection
 * status vocabulary (Initializing / Connecting / Connected / Healthy /
 * Degraded / Disconnected / Failed / Terminating / Terminated — a health
 * vocabulary SEPARATE from the frozen Safari 00 execution statuses),
 * response-time recording, repeated-failure detection with hysteresis
 * (Degraded before Disconnected), and an OPT-IN polling interval
 * (QASE_SAFARI_HEALTH_INTERVAL_MS, default 0 = off).
 *
 * Rules honored:
 *  - never auto-creates or auto-replaces a valid session (no respawn)
 *  - avoids excessive health checks (opt-in interval, bounded per check)
 *  - no leaked timers after stop()/terminate
 *  - status transitions are logged and recorded — never silently healthy
 */
import { safariResult } from './errors.js';
import { createSafariLogger } from './logging.js';
import { resolveSafariConnectionConfig } from './connectionConfig.js';

/** Connection health statuses (Prompt 02 §8) — separate vocabulary. */
export const SAFARI_CONNECTION_HEALTH_STATUSES = Object.freeze([
	'initializing', 'connecting', 'connected', 'healthy', 'degraded',
	'disconnected', 'failed', 'terminating', 'terminated'
]);

const HEALTH_STATUS = Object.fromEntries(SAFARI_CONNECTION_HEALTH_STATUSES.map(s => [s.toUpperCase(), s]));

function withTimeout(promise, ms) {
	let timer;
	const timeout = new Promise((_, reject) => {
		timer = setTimeout(() => reject(new Error(`health probe timed out after ${ms}ms`)), ms);
	});
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * @param {object} options
 * @param {object} options.webDriverManager  The Safari WebDriver manager.
 * @param {object} [options.sessionManager]  Session manager (live-session awareness).
 * @param {object} [options.env]             Injected env (tests).
 * @param {object} [options.logger]          Structured Safari logger.
 * @param {object} [options.timers]          Injectable timers {setInterval, clearInterval} for tests.
 * @param {object} [options.clock]           Injectable clock {now()}.
 */
export function createSafariHealthMonitor(options = {}) {
	const webDriverManager = options.webDriverManager;
	const sessionManager = options.sessionManager ?? null;
	const env = options.env ?? process.env;
	const logger = options.logger ?? createSafariLogger();
	const timers = options.timers ?? globalThis;
	const now = options.clock?.now ?? Date.now;
	const log = (event, status, fields) => {
		try { logger.event(event, status, fields); } catch { /* logging must never break a connection */ }
	};

	const cfg = resolveSafariConnectionConfig(env);
	const intervalMs = cfg.healthIntervalMs;
	const probeTimeoutMs = cfg.healthTimeoutMs;
	const failureThreshold = cfg.healthFailureThreshold;

	const state = {
		status: HEALTH_STATUS.INITIALIZING,
		connectedAt: undefined,
		lastHealthCheck: undefined,          // timestamp of the last check (any result)
		lastSuccessfulCheck: undefined,      // timestamp of the last PASSING check
		lastResponseTimeMs: undefined,
		consecutiveFailures: 0,
		probeCount: 0,
		probeTimeouts: 0,
		disconnections: []                    // { at, reason } — most recent 10
	};

	let timer = null;
	let probeInFlight = false;
	let stopped = false;
	let firstPassConfirmed = false; // Connected stays Connected only until the first passing check

	function setStatus(next, reason) {
		if (state.status === next) return;
		const previous = state.status;
		state.status = next;
		log('safari.health.status', 'initialized', { from: previous, to: next, reason: reason ?? null });
	}

	function noteDisconnection(reason) {
		state.disconnections.push({ at: now(), reason: reason ?? 'unknown' });
		if (state.disconnections.length > 10) state.disconnections.shift();
	}

	/**
	 * Bounded liveness probe: cheapest W3C command against the live driver
	 * (getCurrentUrl — touches no page state). Resolves {ok, ms, reason} —
	 * never throws, never creates anything.
	 */
	async function probe() {
		if (probeInFlight) return { ok: state.status !== HEALTH_STATUS.DISCONNECTED, ms: 0, skipped: 'in-flight' };
		probeInFlight = true;
		const started = now();
		try {
			if (!webDriverManager?.isAlive?.()) {
				return { ok: false, ms: 0, reason: 'No live WebDriver driver (connection is not established).' };
			}
			const result = await withTimeout(
				webDriverManager.execute('health-probe-current-url', (driver) => driver.getCurrentUrl?.()),
				probeTimeoutMs
			);
			const ms = now() - started;
			if (result?.ok) return { ok: true, ms, reason: null };
			return { ok: false, ms, reason: result?.reason ?? 'WebDriver command failed.' };
		} catch (error) {
			const ms = now() - started;
			const message = String(error?.message ?? error);
			if (/timed out/i.test(message)) state.probeTimeouts++;
			return { ok: false, ms, reason: message };
		} finally {
			probeInFlight = false;
		}
	}

	/**
	 * Run ONE health check and update the state machine:
	 *   pass → Connected (first) / Healthy (steady)
	 *   1..failureThreshold-1 consecutive failures → Degraded (hysteresis)
	 *   >= failureThreshold consecutive failures → Disconnected (with reason)
	 */
	async function check() {
		if (stopped) return safariResult('initialization_failed', { reason: 'The health monitor is stopped.' });
		const before = state.status;
		state.lastHealthCheck = now();
		state.probeCount++;
		const result = await probe();
		if (result.ok) {
			state.consecutiveFailures = 0;
			state.lastSuccessfulCheck = now();
			state.lastResponseTimeMs = result.ms;
			// First passing check after connect keeps Connected (session is
			// confirmed alive); every subsequent pass → Healthy (steady state,
			// including recovery from Degraded).
			if (state.status === HEALTH_STATUS.CONNECTED && !firstPassConfirmed) {
				firstPassConfirmed = true;
				setStatus(HEALTH_STATUS.CONNECTED, 'first health check passed');
			} else {
				setStatus(HEALTH_STATUS.HEALTHY, before === HEALTH_STATUS.DEGRADED ? 'recovered' : null);
			}
			log('safari.health.check', 'initialized', { ok: true, responseTimeMs: result.ms });
		} else {
			state.consecutiveFailures++;
			state.lastResponseTimeMs = result.ms;
			if (state.status === HEALTH_STATUS.CONNECTED) {
				// A session that never passed its first check is Failed, not Degraded.
				setStatus(HEALTH_STATUS.FAILED, result.reason);
				noteDisconnection(result.reason);
			} else if (state.consecutiveFailures >= failureThreshold) {
				setStatus(HEALTH_STATUS.DISCONNECTED, result.reason);
				noteDisconnection(result.reason);
			} else {
				setStatus(HEALTH_STATUS.DEGRADED, result.reason); // hysteresis
			}
			log('safari.health.check', 'partially_supported', {
				ok: false, responseTimeMs: result.ms, consecutiveFailures: state.consecutiveFailures, reason: result.reason
			});
		}
		return safariResult('initialized', { data: snapshot() });
	}

	/** Public state snapshot (no secrets — times, counters, status only). */
	function snapshot() {
		return {
			version: '1.0.0',
			status: state.status,
			connectedAt: state.connectedAt,
			lastHealthCheck: state.lastHealthCheck,
			lastSuccessfulCheck: state.lastSuccessfulCheck,
			lastResponseTimeMs: state.lastResponseTimeMs,
			consecutiveFailures: state.consecutiveFailures,
			probeCount: state.probeCount,
			probeTimeouts: state.probeTimeouts,
			disconnections: [...state.disconnections],
			intervalMs
		};
	}

	/** Lifecycle transitions driven by the connection owner (adapter). */
	function markConnecting() { if (!stopped) setStatus(HEALTH_STATUS.CONNECTING, 'connect() in progress'); }
	function markConnected() {
		if (stopped) return;
		state.connectedAt = now();
		state.consecutiveFailures = 0;
		setStatus(HEALTH_STATUS.CONNECTED, 'session established');
	}
	function markTerminating() { setStatus(HEALTH_STATUS.TERMINATING, 'session termination in progress'); }
	function markTerminated() {
		stopped = true;
		stopPolling();
		setStatus(HEALTH_STATUS.TERMINATED, 'session terminated');
	}

	/** Start opt-in polling (no-op when healthIntervalMs is 0/default). */
	function startPolling() {
		if (stopped || timer || !intervalMs) return;
		timer = timers.setInterval(() => { void check(); }, intervalMs);
		if (typeof timer?.unref === 'function') timer.unref();
		log('safari.health.polling-started', 'initialized', { intervalMs });
	}

	function stopPolling() {
		if (timer) {
			timers.clearInterval?.(timer);
			timer = null;
			log('safari.health.polling-stopped', 'initialized', {});
		}
	}

	return {
		check,
		snapshot,
		markConnecting,
		markConnected,
		markTerminating,
		markTerminated,
		startPolling,
		stopPolling,
		get intervalMs() { return intervalMs; }
	};
}

export { HEALTH_STATUS };
