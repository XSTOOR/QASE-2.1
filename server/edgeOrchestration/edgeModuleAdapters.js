/**
 * Edge module adapters (PROMPT A §6/§4, ticket #24972).
 *
 * Thin adapters that invoke the REAL per-module implementations on the
 * shared Edge session — never via server/qa/engine.js cycles. Each adapter
 * is honest about unsupported states: a disabled gate returns Not Supported
 * with the reason, never a fabricated result.
 *
 * EDGE-02 DOM inspection · EDGE-03 shadow/frames · EDGE-04 snapshot ·
 * EDGE-05 layout · EDGE-06 a11y · EDGE-07 interaction (page lock) ·
 * EDGE-08 dynamic · EDGE-09 network/runtime on the SHARED session CDP ·
 * EDGE-10 AI test generation over stored evidence · EDGE-11 bug detection.
 */
import { getEdgeModuleRow } from './edgeModuleRegistry.js';

export const EDGE_ADAPTERS_VERSION = '1.0.0';

const GATES = {
	'EDGE-07': 'QASE_EDGE_INTERACTION_ENABLED',
	'EDGE-09': 'QASE_NETWORK_RUNTIME_VALIDATION',
	'EDGE-11': 'QASE_BUG_DETECTION',
};

/**
 * Create the adapter map. `services` injects the real per-module run
 * functions (dependency-injected so tests can mock them and the controller
 * wires the production ones).
 */
export function createEdgeModuleAdapters(options = {}) {
	const services = options.services ?? {};
	const env = options.env ?? process.env;
	const log = options.log ?? (() => {});

	function gateCheck(moduleId) {
		const gate = GATES[moduleId];
		if (!gate) return { ok: true };
		// Same convention as the registry: unset/empty = enabled, only explicit 'true' enables gated work.
		if (gate in env && env[gate] !== 'true') {
			return { ok: false, status: 'Not Supported', reason: `gate ${gate} is not enabled` };
		}
		return { ok: true };
	}

	async function runAdapter(moduleId, input, fn) {
		const row = getEdgeModuleRow(moduleId);
		const startedAt = new Date().toISOString();
		const gate = gateCheck(moduleId);
		if (!gate.ok) {
			return {
				moduleId,
				status: gate.status,
				startedAt,
				completedAt: new Date().toISOString(),
				executionMode: input?.executionMode ?? 'sequential',
				skippedChecks: [gate.reason],
				summary: gate.reason,
			};
		}
		const impl = fn ?? services[moduleId];
		if (typeof impl !== 'function') {
			return {
				moduleId,
				status: 'Not Supported',
				startedAt,
				completedAt: new Date().toISOString(),
				executionMode: input?.executionMode ?? 'sequential',
				skippedChecks: [`no adapter implementation wired for ${moduleId} yet`],
				summary: `module ${moduleId} has no implementation wired`,
			};
		}
		try {
			const raw = await impl(input);
			return { moduleId, startedAt, ...(raw ?? {}) };
		} catch (error) {
			return {
				moduleId,
				status: 'Errored',
				startedAt,
				completedAt: new Date().toISOString(),
				executionMode: input?.executionMode ?? 'sequential',
				errors: [String(error?.message ?? error)],
				summary: `adapter for ${moduleId} threw`,
			};
		}
	}

	const adapters = {};
	for (const row of Object.values(GATES).length ? ADAPTER_IDS : ADAPTER_IDS) {
		const id = row;
		adapters[id] = (input) => runAdapter(id, input, services[id]);
	}

	return {
		version: EDGE_ADAPTERS_VERSION,
		adapters,
		gateCheck,
		get: (moduleId) => adapters[moduleId] ?? null,
	};
}

const ADAPTER_IDS = [
	'EDGE-01', 'EDGE-02', 'EDGE-03', 'EDGE-04', 'EDGE-05', 'EDGE-06',
	'EDGE-07', 'EDGE-08', 'EDGE-09', 'EDGE-10', 'EDGE-11',
];

/**
 * EDGE-07 interaction and EDGE-04 snapshot are page-changing: the adapter
 * runs the implementation body INSIDE the shared session's page lock.
 * The controller passes input.sharedBrowser (the session) — the adapter
 * wraps the service call in withPageLock when the module is page-changing.
 */
export async function runWithLockPolicy(moduleId, input, impl) {
	const row = getEdgeModuleRow(moduleId);
	const session = input?.sharedBrowser ?? input?.sharedSession ?? null;
	const lock = session?.lock ?? null;
	if (row?.pageChanging && lock && typeof impl === 'function') {
		return lock.withPageLock(moduleId, () => impl(input), { purpose: row.pageChangingPurpose ?? 'page-changing module' });
	}
	return impl(input);
}
