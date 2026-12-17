/**
 * Edge DOM Intelligence Engine — real-Edge availability probe
 * (PROMPT 00, ticket #24334; mirrors server/safari/realAvailability.js).
 *
 * TTL-cached, launch-free availability check: reads the local browser
 * registry's version-only probe (never launches a browser — hot-path safe).
 * Feeds the Edge support overlay in browserSupportResolution.js so support
 * resolution reports launch-verified facts (registry-present binary) without
 * fabricating a connection.
 */
import { localBrowserEntry } from '../localBrowserRegistry.js';

export const EDGE_REAL_STATUS = Object.freeze({
	READY: 'ready',
	UNAVAILABLE: 'unavailable',
});

const DEFAULT_TTL_MS = 30_000;

let cache = null; // { status, reason, executablePath, version, checkedAt }

/** Test hook — clears the TTL cache. */
export function resetEdgeRealAvailabilityCache() {
	cache = null;
}

/**
 * Resolve real-Edge availability (registry probe, bounded, cached).
 *
 * @param {object} [options]
 * @param {object} [options.env] process-style env (default process.env).
 * @param {number} [options.ttlMs] cache TTL (default 30s).
 * @param {boolean} [options.force] bypass the cache.
 * @param {object} [options.logger]
 * @returns {Promise<{status: 'ready'|'unavailable', reason: string, executablePath: string|null, version: string|null, checkedAt: string}>}
 */
export async function resolveEdgeRealAvailability(options = {}) {
	const env = options.env ?? process.env;
	const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
	const force = options.force === true;
	const now = options.now ?? Date.now; // injectable clock for tests
	const log = (event, fields) => { try { options.logger?.info?.(event, fields); } catch { /* never break resolution */ } };

	if (!force && cache && (now() - cache.checkedAtMs) < ttlMs) {
		return { ...cache, checkedAt: new Date(cache.checkedAtMs).toISOString() };
	}

	// Layer disabled → honest unavailable (no probe claims).
	if (String(env.QASE_EDGE_ENABLED ?? '') !== 'true') {
		return {
			status: EDGE_REAL_STATUS.UNAVAILABLE,
			reason: 'Edge layer disabled (QASE_EDGE_ENABLED is not "true").',
			executablePath: null,
			version: null,
			checkedAt: new Date().toISOString(),
		};
	}

	// Explicit override beats the registry.
	const override = String(env.QASE_EDGE_EXECUTABLE_PATH ?? '').trim();
	if (override) {
		const result = {
			status: EDGE_REAL_STATUS.READY,
			reason: 'Explicit Edge executable override configured.',
			executablePath: override,
			version: null,
			checkedAt: new Date().toISOString(),
		};
		cache = { ...result, checkedAtMs: now() };
		return result;
	}

	try {
		const entry = await localBrowserEntry('edge');
		if (entry?.status === 'present' && entry.executablePath) {
			const result = {
				status: EDGE_REAL_STATUS.READY,
				reason: 'Real Microsoft Edge binary present in the local browser registry.',
				executablePath: entry.executablePath,
				version: entry.version ?? null,
				checkedAt: new Date(now()).toISOString(),
			};
			cache = { ...result, checkedAtMs: now() };
			log('edge.real_availability.ready', { executablePath: entry.executablePath });
			return result;
		}
		const result = {
			status: EDGE_REAL_STATUS.UNAVAILABLE,
			reason: `No Edge binary in the local browser registry (${entry ? `status: ${entry.status}` : 'probe failed'}).`,
			executablePath: null,
			version: null,
			checkedAt: new Date().toISOString(),
		};
		log('edge.real_availability.unavailable', { reason: result.reason });
		return result;
	} catch (error) {
		return {
			status: EDGE_REAL_STATUS.UNAVAILABLE,
			reason: `Edge registry probe failed: ${String(error?.message ?? error).split('\n')[0]}`,
			executablePath: null,
			version: null,
			checkedAt: new Date().toISOString(),
		};
	}
}

/** Apply only an already-cached READY probe (sync, never probes). */
export function edgeRealAvailabilitySync() {
	if (!cache || cache.status !== EDGE_REAL_STATUS.READY) return null;
	return { ...cache, checkedAt: new Date(cache.checkedAtMs).toISOString() };
}

/**
 * Edge support overlay (mirrors safariSupportOverlay in
 * browserSupportResolution.js): a resolution-shaped upgrade carrying the
 * probe facts — only when the probe says ready; unavailable real Edge stays
 * honest (no overlay claims).
 */
export function edgeSupportOverlay(availability) {
	if (!availability || availability.status !== EDGE_REAL_STATUS.READY) return null;
	return {
		status: 'supported',
		provider: 'local-playwright',
		engine: 'chromium',
		engineEquivalent: false,
		realEdge: true,
		edge: {
			executablePath: availability.executablePath,
			version: availability.version,
			checkedAt: availability.checkedAt,
			note: 'Real Microsoft Edge binary (launch-verified facts from the adapter when initialized; this overlay is launch-free).',
		},
	};
}
