/**
 * Phase 14 P14-6 (#25133) — Edge operational status.
 *
 * A READ-ONLY operational snapshot for the monitoring surface: the launch-free
 * Edge layer status (availability verdict, executable evidence, session
 * occupancy) combined with the P14-6 production-config validation checks and
 * the module registry count. Never launches a browser; a missing layer is an
 * honest 'unconfigured' status, never a fabricated healthy one.
 */
import { validateEdgeProductionConfig, edgeRequiredFlag } from './productionConfig.js';

export const EDGE_OPERATIONAL_STATUS_VERSION = '1.0.0';

const STATUS_RANK = Object.freeze({ ok: 0, degraded: 1, unconfigured: 1, failed: 2, unmeasurable: 1 });
const OVERALL_RANK = Object.freeze({ healthy: 0, degraded: 1, unhealthy: 2 });

function worstStatus(list) {
	let worst = 'ok';
	for (const item of list) {
		const candidate = item?.status ?? 'unmeasurable';
		if ((STATUS_RANK[candidate] ?? 1) > (STATUS_RANK[worst] ?? 0)) worst = candidate;
	}
	return worst;
}

/**
 * @param {object} [options]
 * @param {object|null} [options.edgeLayer] services.edgeLayer (launch-free facade or null).
 * @param {object} [options.env] process-style env (default process.env).
 * @param {() => Promise<object|null>} [options.registryEntry] registry accessor override.
 * @param {() => number} [options.moduleCount] Edge module registry count supplier.
 * @param {() => boolean} [options.evidenceStorageWritable] writable-probe supplier.
 */
export async function buildEdgeOperationalStatus(options = {}) {
	const env = options.env ?? process.env;
	const config = await validateEdgeProductionConfig({
		env,
		...(options.registryEntry ? { registryEntry: options.registryEntry } : {}),
	});

	// Launch-free layer status — only meaningful when a layer exists.
	let layerStatus = null;
	try {
		layerStatus = options.edgeLayer ? await options.edgeLayer.status() : null;
	} catch {
		layerStatus = null;
	}

	const checks = [
		{ id: 'edge-config', status: config.ok ? 'ok' : 'failed', detail: config.ok ? 'production config validated' : 'production config validation failed' },
		...(layerStatus ? [{ id: 'edge-layer', status: 'ok', detail: `layer ${layerStatus.version ?? 'unknown'} connected` }] : []),
	];
	if (!layerStatus && edgeRequiredFlag(env)) {
		checks.push({ id: 'edge-layer', status: 'failed', detail: 'Edge required by config but the Edge layer is not configured' });
	} else if (!layerStatus) {
		checks.push({ id: 'edge-layer', status: 'unconfigured', detail: 'Edge layer not configured (advisory when not required)' });
	}

	// Module registry count — honest null when the supplier is absent.
	const moduleCount = typeof options.moduleCount === 'function' ? safeNumber(options.moduleCount, null) : null;
	checks.push({
		id: 'edge-module-registry',
		status: moduleCount === null ? 'unmeasurable' : (moduleCount > 0 ? 'ok' : 'degraded'),
		detail: moduleCount === null ? 'registry count supplier not configured' : `${moduleCount} Edge modules registered`,
	});

	// Evidence storage writability — honest null when unprobed.
	const evidenceWritable = typeof options.evidenceStorageWritable === 'function' ? safeBoolean(options.evidenceStorageWritable, null) : null;
	checks.push({
		id: 'edge-evidence-storage',
		status: evidenceWritable === null ? 'unmeasurable' : (evidenceWritable ? 'ok' : 'failed'),
		detail: evidenceWritable === null ? 'writability probe not configured' : (evidenceWritable ? 'evidence storage writable' : 'evidence storage NOT writable'),
	});

	const worst = worstStatus(checks);
	const healthy = worst === 'ok';
	const degraded = worst === 'degraded' || worst === 'unconfigured' || worst === 'unmeasurable';
	return {
		code: 'EDGE_OPERATIONAL_STATUS',
		version: EDGE_OPERATIONAL_STATUS_VERSION,
		status: healthy ? 'healthy' : (degraded ? 'degraded' : 'unhealthy'),
		required: config.required,
		config,
		layer: layerStatus,
		checks,
		checkedAt: new Date().toISOString(),
	};
}

function safeNumber(supplier, fallback) {
	try {
		const value = Number(supplier());
		return Number.isFinite(value) ? value : fallback;
	} catch { return fallback; }
}

function safeBoolean(supplier, fallback) {
	try { return Boolean(supplier()); } catch { return fallback; }
}

export { OVERALL_RANK };
