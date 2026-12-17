/**
 * Edge DOM Intelligence Engine — session health monitor (PHASE 02, #24435).
 *
 * Prompt 02 §7: health statuses HEALTHY/DEGRADED/UNHEALTHY/DISCONNECTED/
 * UNKNOWN, covering process availability, connection state, page
 * availability, CDP state, unexpected termination; exposed to the phase
 * execution controller.
 *
 * REUSE, not duplication: the probe machinery, status transitions and poll
 * (QASE_BROWSER_HEALTH_INTERVAL_MS / _TIMEOUT_MS, default OFF) come from the
 * SHARED monitor (server/qa/browserHealth.js createBrowserHealthMonitor) —
 * this module is an Edge-facing VIEW over it that:
 *   1. maps the shared 8-state vocabulary onto the Prompt-02 5-state
 *      vocabulary (no renames in the shared layer),
 *   2. folds in Edge-session-level evidence (page availability, CDP state)
 *      supplied via injectable checks,
 *   3. reports a structured verdict the phase controller consumes.
 *
 * The monitor never throws; every path is guarded.
 */

import { createBrowserHealthMonitor, HEALTH_STATUS } from '../qa/browserHealth.js';

export const EDGE_HEALTH_VERSION = '1.0.0';

export const EDGE_HEALTH_STATUSES = Object.freeze([
	'HEALTHY',
	'DEGRADED',
	'UNHEALTHY',
	'DISCONNECTED',
	'UNKNOWN',
]);

/** Shared → Prompt-02 vocabulary mapping (documented, lossless at a glance). */
export function mapSharedHealthToEdge(sharedStatus, extras = {}) {
	switch (sharedStatus) {
		case HEALTH_STATUS.CONNECTED:
		case HEALTH_STATUS.INITIALIZING:
		case HEALTH_STATUS.CONNECTING:
		case HEALTH_STATUS.RECONNECTING: {
			// Within a live connection: page/CDP evidence decides HEALTHY vs DEGRADED.
			if (extras.pageAvailable === false) return 'DEGRADED';
			if (extras.cdpAvailable === false) return 'DEGRADED'; // optional layer: degrades, never kills
			return 'HEALTHY';
		}
		case HEALTH_STATUS.UNRESPONSIVE:
			return 'UNHEALTHY';
		case HEALTH_STATUS.DISCONNECTED:
		case HEALTH_STATUS.FAILED:
			return 'DISCONNECTED';
		case HEALTH_STATUS.CLOSED:
			return 'DISCONNECTED'; // intentional close is still a disconnection fact
		default:
			return 'UNKNOWN';
	}
}

/**
 * @param {object} options
 * @param {object} options.browser  Playwright browser object (shared monitor target).
 * @param {object} [options.cdp]    Edge CDP session service (#24436) — status() checked for CDP state.
 * @param {object} [options.page]   Session page (page availability evidence).
 * @param {object} [options.env]    process-style env (injectable).
 * @param {object} [options.logger] Operational logger.
 * @param {string} [options.sessionId] Edge session id for correlation.
 * @param {() => boolean} [options.isClosing] true once a close began (suppresses probe noise).
 */
export function createEdgeSessionHealthMonitor(options = {}) {
	const browser = options.browser;
	const sessionId = options.sessionId ?? null;
	const shared = createBrowserHealthMonitor({
		browser,
		cdp: options.cdp ? { status: () => (options.cdp.status?.()?.state ?? 'unknown') } : undefined,
		env: options.env,
		logger: options.logger,
		runId: sessionId,
		isClosing: options.isClosing ?? (() => false),
	});

	/** Cheap page-availability evidence (guarded — closed pages report false). */
	async function pageAvailable() {
		const page = options.page;
		if (!page) return null; // unknown — no page bound yet
		try {
			await page.evaluate(() => true);
			return true;
		} catch {
			return false;
		}
	}

	/** CDP availability evidence from the Edge CDP service (optional layer). */
	function cdpAvailable() {
		if (!options.cdp?.status) return null;
		try {
			const status = options.cdp.status();
			return status?.state === 'available' || status?.connected === true ? true : false;
		} catch {
			return false;
		}
	}

	/** Guarded, terminal-disconnect detection for unexpected termination. */
	function browserIsGone() {
		try { return !browser.isConnected(); } catch { return true; }
	}

	/**
	 * One structured health check: probes process/connection liveness via the
	 * shared monitor, folds in page + CDP evidence, maps to the Prompt-02
	 * vocabulary. Records onto the session manager via onHealth (optional).
	 * Never throws.
	 */
	async function check() {
		let sharedSnapshot = null;
		let probe = null;
		try {
			probe = await shared.probe();
			sharedSnapshot = shared.snapshot();
		} catch {
			sharedSnapshot = shared.snapshot();
		}
		const sharedStatus = sharedSnapshot?.status ?? HEALTH_STATUS.INITIALIZING;

		// Unexpected termination: the browser object is gone but the shared
		// monitor has not necessarily caught the event yet.
		if (browserIsGone()) {
			const verdict = {
				status: 'DISCONNECTED',
				reason: 'browser object is no longer connected (unexpected termination or closed)',
				sharedStatus,
				probe: probe ? { ok: probe.ok, ms: probe.ms, timedOut: probe.timedOut } : null,
				pageAvailable: await pageAvailable(),
				cdpAvailable: cdpAvailable(),
				checkedAt: new Date().toISOString(),
				sessionId,
			};
			options.onHealth?.(verdict);
			return verdict;
		}

		const extras = { pageAvailable: await pageAvailable(), cdpAvailable: cdpAvailable() };
		let status = mapSharedHealthToEdge(sharedStatus, extras);
		let reason = null;
		if (status === 'HEALTHY' && probe && !probe.ok) {
			// Probe failed but the browser still reports connected — DEGRADED.
			status = 'DEGRADED';
			reason = `liveness probe failed (${probe.timedOut ? 'timed out' : 'error'}) while connection remains`;
		}
		if (status === 'HEALTHY' && extras.pageAvailable === false) {
			status = 'DEGRADED';
			reason = 'session page unavailable';
		}
		if (status === 'DEGRADED' && probe && !probe.ok && extras.pageAvailable === false) {
			status = 'UNHEALTHY';
			reason = 'probe failure plus page unavailability';
		}

		const verdict = {
			status,
			reason,
			sharedStatus,
			probe: probe ? { ok: probe.ok, ms: probe.ms, timedOut: probe.timedOut } : null,
			pageAvailable: extras.pageAvailable,
			cdpAvailable: extras.cdpAvailable,
			lastResponseTimeMs: sharedSnapshot?.lastResponseTimeMs ?? null,
			probeCount: sharedSnapshot?.probeCount ?? null,
			checkedAt: new Date().toISOString(),
			sessionId,
		};
		options.onHealth?.(verdict);
		return verdict;
	}

	return {
		version: EDGE_HEALTH_VERSION,
		start: () => shared.start(),
		stop: () => shared.stop(),
		check,
		markConnected: (reason) => shared.markConnected(reason),
		markDisconnected: (reason) => shared.markDisconnected(reason),
		markClosing: (reason) => shared.markClosing(reason),
		reflectCdp: (cdpStatus) => shared.reflectCdp(cdpStatus),
		sharedSnapshot: () => shared.snapshot(),
		EDGE_HEALTH_STATUSES,
	};
}
