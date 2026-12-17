/**
 * Edge orchestration per-module timeout table (PROMPT A §10.1, ticket #24973).
 *
 * Each module gets a timeout derived from its registry budget
 * (edgeModuleRegistry timeoutMs defaults), overridable per module via
 * QASE_EDGE_TIMEOUT_<ID> (e.g. QASE_EDGE_TIMEOUT_EDGE-07) and clamped to a
 * floor so a misconfigured env value can never disable timeouts entirely.
 */
import { EDGE_MODULE_ROWS, getEdgeModuleRow } from './edgeModuleRegistry.js';

export const EDGE_TIMEOUTS_VERSION = '1.0.0';

/** Absolute floor: no module timeout may fall below this, whatever env says. */
export const TIMEOUT_FLOOR_MS = 1000;

/** Human labels for the §10.1 timeout table (reporting surface). */
export const TIMEOUT_LABELS = Object.freeze({
	'EDGE-01': 'browser connection/init',
	'EDGE-02': 'DOM inspection',
	'EDGE-03': 'shadow/frame inspection',
	'EDGE-04': 'snapshot capture',
	'EDGE-05': 'CSS/layout inspection',
	'EDGE-06': 'accessibility inspection',
	'EDGE-07': 'interaction validation',
	'EDGE-08': 'dynamic monitoring',
	'EDGE-09': 'network collection',
	'EDGE-10': 'AI test generation',
	'EDGE-11': 'bug analysis',
});

function envKeyFor(moduleId) {
	return `QASE_EDGE_TIMEOUT_${moduleId}`;
}

function clamp(value, floor = TIMEOUT_FLOOR_MS) {
	const n = Number(value);
	if (!Number.isFinite(n) || n <= 0) return floor;
	return Math.max(Math.floor(n), floor);
}

function readEnvOverride(env, moduleId) {
	if (!env || !(envKeyFor(moduleId) in env)) return null;
	const raw = String(env[envKeyFor(moduleId)]).trim();
	if (raw === '') return null;
	return raw;
}

/**
 * Resolve the effective timeout for one module.
 * @returns {{ moduleId, label, timeoutMs, defaultMs, source: 'registry'|'env'|'floor', overridden: boolean }}
 */
export function timeoutFor(moduleId, env = process.env) {
	const row = getEdgeModuleRow(moduleId);
	if (!row) throw Object.assign(new Error(`unknown module id '${moduleId}'`), { code: 'UNKNOWN_MODULE' });
	const defaultMs = row.timeoutMs;
	const override = readEnvOverride(env, moduleId);
	if (override === null) {
		return { moduleId, label: TIMEOUT_LABELS[moduleId] ?? row.name, timeoutMs: clamp(defaultMs), defaultMs, source: 'registry', overridden: false };
	}
	const parsed = Number(override);
	if (!Number.isFinite(parsed) || parsed <= 0) {
		// Misconfigured override is IGNORED (not silently zero) — registry default stands.
		return {
			moduleId, label: TIMEOUT_LABELS[moduleId] ?? row.name,
			timeoutMs: clamp(defaultMs), defaultMs,
			source: 'registry', overridden: false,
			envOverrideRejected: `invalid QASE_EDGE_TIMEOUT value '${override}' ignored`,
		};
	}
	return {
		moduleId, label: TIMEOUT_LABELS[moduleId] ?? row.name,
		timeoutMs: clamp(parsed), defaultMs,
		source: 'env', overridden: true,
	};
}

/**
 * The full §10.1 timeout table (frozen). One row per registered module.
 */
export function buildEdgeTimeoutTable(env = process.env) {
	const rows = EDGE_MODULE_ROWS.map(m => Object.freeze(timeoutFor(m.id, env)));
	return Object.freeze({
		version: EDGE_TIMEOUTS_VERSION,
		floorMs: TIMEOUT_FLOOR_MS,
		rows: Object.freeze(rows),
		for: (moduleId) => rows.find(r => r.moduleId === moduleId)?.timeoutMs ?? null,
	});
}

/**
 * Run fn with the module's timeout. On expiry the returned error carries
 * code 'MODULE_TIMEOUT' and the moduleId — honest Timed Out classification.
 */
export async function withModuleTimeout(moduleId, fn, env = process.env) {
	const { timeoutMs } = timeoutFor(moduleId, env);
	let timer = null;
	try {
		return await new Promise((resolve, reject) => {
			timer = setTimeout(() => {
				reject(Object.assign(new Error(`module ${moduleId} exceeded its timeout of ${timeoutMs}ms`), { code: 'MODULE_TIMEOUT', moduleId, timeoutMs }));
			}, timeoutMs);
			Promise.resolve(fn()).then(resolve, reject);
		});
	} finally {
		if (timer) clearTimeout(timer);
	}
}
