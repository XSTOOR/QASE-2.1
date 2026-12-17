/**
 * Safari real-browser availability probe (Phase 13 S2, #23581).
 *
 * Feeds `browserSupportResolution.js` and the launch path with an honest
 * real-Safari resolution: real Safari via a remote macOS W3C WebDriver
 * endpoint (QASE_SAFARI_ENABLED='true' + QASE_SAFARI_WEBDRIVER_URL) when
 * configured AND reachable; otherwise the existing engine-equivalent WebKit
 * resolution stands, unchanged. Never probes unless the layer is enabled —
 * zero overhead and zero behavior change when off. Results are cached with
 * a TTL so hot paths don't dial the endpoint per request.
 */
import { createSafariLogger } from './logging.js';

const DEFAULT_TTL_MS = 30_000;
const DEFAULT_PROBE_TIMEOUT_MS = 4_000;

/** In-memory probe cache: { status, checkedAt, reason, webdriverUrl }. */
let cache = null;

export const SAFARI_REAL_STATUS = Object.freeze({
	READY: 'ready',
	UNAVAILABLE: 'unavailable'
});

function isSafariLayerEnabled(env) {
	return (env ?? process.env).QASE_SAFARI_ENABLED === 'true';
}

/**
 * Check the remote WebDriver endpoint with a bounded HTTP request.
 * A W3C WebDriver endpoint answers `GET /status` with 200 + a JSON body
 * containing a `value` object (per the W3C spec). We do NOT require the body
 * shape — a 200 from the endpoint is proof the remote end is alive; the
 * session handshake during the run validates the rest.
 *
 * @returns {Promise<{ ready: boolean, reason: string, endpoint: string|null }>}
 */
async function probeWebdriverEndpoint(url, timeoutMs, fetchImpl = fetch) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const response = await fetchImpl(new URL('status', url), { signal: controller.signal, headers: { accept: 'application/json' } });
		if (response.ok) return { ready: true, reason: 'Remote macOS Safari WebDriver endpoint is reachable.', endpoint: url };
		return { ready: false, reason: `Remote Safari WebDriver endpoint answered HTTP ${response.status} at /status — real Safari execution is unavailable.`, endpoint: url };
	} catch (error) {
		const cause = error?.name === 'AbortError' ? `timed out after ${timeoutMs}ms` : String(error?.message ?? error).split('\n')[0];
		return { ready: false, reason: `Cannot reach the remote Safari WebDriver endpoint (${cause}) — real Safari execution is unavailable.`, endpoint: url };
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Resolve real-Safari availability. Returns a cacheable, structured result:
 *  - layer disabled (`QASE_SAFARI_ENABLED` !== 'true') → unavailable, NOT the
 *    engine-equivalent fallback's fault; the Safari DOM engine stays on the
 *    engine-equivalent WebKit path exactly as today.
 *  - no endpoint configured → unavailable (environment_not_available semantics).
 *  - endpoint reachable → ready (real WebDriver execution level).
 *
 * @param {object} [options] { env, ttlMs, probeTimeoutMs, force, logger, fetchImpl }
 */
export async function resolveSafariRealAvailability(options = {}) {
	const env = options.env ?? process.env;
	const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
	if (cache && !options.force && (Date.now() - cache.checkedAt) < ttlMs) {
		return { ...cache };
	}
	const logger = options.logger ?? createSafariLogger();
	const fetchImpl = options.fetchImpl ?? fetch;
	const webdriverUrl = (env.QASE_SAFARI_WEBDRIVER_URL ?? '').trim();
	let result;
	if (!isSafariLayerEnabled(env)) {
		result = {
			status: SAFARI_REAL_STATUS.UNAVAILABLE,
			ready: false,
			reason: 'The Safari real-browser layer is not enabled (QASE_SAFARI_ENABLED is not "true"); Safari runs on the engine-equivalent WebKit engine, never the branded browser.',
			webdriverUrl: null,
			checkedAt: Date.now()
		};
	} else if (!webdriverUrl) {
		result = {
			status: SAFARI_REAL_STATUS.UNAVAILABLE,
			ready: false,
			reason: 'No remote Safari WebDriver endpoint configured (QASE_SAFARI_WEBDRIVER_URL unset); Safari runs on the engine-equivalent WebKit engine.',
			webdriverUrl: null,
			checkedAt: Date.now()
		};
	} else {
		const probe = await probeWebdriverEndpoint(webdriverUrl, options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS, fetchImpl);
		result = {
			status: probe.ready ? SAFARI_REAL_STATUS.READY : SAFARI_REAL_STATUS.UNAVAILABLE,
			ready: probe.ready,
			reason: probe.reason,
			webdriverUrl: probe.endpoint,
			checkedAt: Date.now()
		};
	}
	logger.event('safari-real-availability', result.status, { ready: result.ready, endpoint: result.webdriverUrl });
	cache = result;
	return { ...result };
}

/**
 * Resolution-shaped overlay for browserSupportResolution: when real Safari is
 * READY, the safari family's support gains a realWebDriver marker (status stays
 * engine_equivalent-compatible for the vocabulary, but `realSafari: true` and
 * an honest reason). Kept additive — existing fields are never overwritten.
 */
export function safariSupportOverlay(availability) {
	if (!availability?.ready) return null;
	return {
		status: 'supported',
		reason: `REAL Safari on the remote macOS WebDriver endpoint (Safari uses WebDriver, never CDP); the engine label remains webkit for engine-vocabulary compatibility.`,
		provider: 'safari-webdriver',
		engine: 'webkit',
		engineEquivalent: false,
		realSafari: true,
		detectedVersion: null,
		safariWebDriver: {
			endpoint: availability.webdriverUrl,
			checkedAt: availability.checkedAt
		}
	};
}

/** Test hook: clear the cache. */
export function resetSafariRealAvailabilityCache() {
	cache = null;
}

/**
 * Sync read of the cached availability for the SYNC resolution path: returns
 * the overlay ONLY when a READY result is already cached (never dials the
 * endpoint; never invents readiness).
 */
export function safariSupportOverlaySync() {
	const cached = cache?.status === SAFARI_REAL_STATUS.READY ? cache : null;
	return cached ? safariSupportOverlay(cached) : null;
}
