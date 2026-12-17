/**
 * Edge module lifecycle manager (PROMPT A §3.3, ticket #24971).
 *
 * register / initialize / validate / enable / disable / execute (stub — O3
 * fills the real adapters) / pause / resume / retry / cancel / reset /
 * unregister. The lifecycle REFUSES to execute unavailable, disabled, or
 * uninitialized modules; unregister requires an authorized role.
 *
 * Each instance owns its own registration map (no cross-test/global state).
 */
import { EDGE_MODULE_ROWS, buildEdgeModuleRegistry, GATE_ENV_NAMES, MODULE_RESULT_STATUSES } from './edgeModuleRegistry.js';

const AUTHORIZED_ROLES = new Set(['owner', 'admin']); // unregister/enable/disable mutations

export const EDGE_LIFECYCLE_VERSION = '1.0.0';

export function createEdgeLifecycle(env = process.env, options = {}) {
	const log = options.log ?? (() => {});
	const assertRole = options.assertRole
		?? ((role) => { if (!AUTHORIZED_ROLES.has(role)) throw new Error(`unauthorized role '${role}' — lifecycle mutations require owner/admin`); });

	const registered = new Map(EDGE_MODULE_ROWS.map(m => [
		m.id,
		{ row: m, initialized: false, lifecycleState: 'registered', executor: null, disabled: false },
	]));

	function requireRegistered(moduleId) {
		const entry = registered.get(moduleId);
		if (!entry) throw new Error(`unknown module id '${moduleId}' — not registered in the Edge lifecycle`);
		return entry;
	}

	function registryView(moduleId) {
		const view = buildEdgeModuleRegistry(env).modules.find(m => m.id === moduleId);
		if (!view) throw new Error(`unknown module id '${moduleId}' — not in the Edge registry`);
		return view;
	}

	return {
		version: EDGE_LIFECYCLE_VERSION,

		register(moduleDef) {
			if (!moduleDef?.id) throw new Error('register: moduleDef.id required');
			if (registered.has(moduleDef.id)) {
				throw new Error(`duplicate registration prevented: module '${moduleDef.id}' is already registered`);
			}
			if (!EDGE_MODULE_ROWS.some(m => m.id === moduleDef.id)) {
				throw new Error(`register: unknown module id '${moduleDef.id}' — Edge lifecycle only accepts the 11 registry module ids (got this among the 11 registry module ids: no match)`);
			}
			registered.set(moduleDef.id, { row: Object.freeze({ ...moduleDef }), initialized: false, lifecycleState: 'registered', executor: null, disabled: false });
			log({ event: 'module-registered', moduleId: moduleDef.id });
			return { moduleId: moduleDef.id, registered: true };
		},

		list() {
			return EDGE_MODULE_ROWS.map(m => {
				const entry = registered.get(m.id);
				return entry ? {
					moduleId: m.id,
					initialized: entry.initialized,
					lifecycleState: entry.lifecycleState,
					enabled: !entry.disabled,
				} : { moduleId: m.id, registered: false };
			});
		},

		/** Initialize: validate metadata + attach the (O3) executor. */
		async initialize(moduleId, executor) {
			const entry = requireRegistered(moduleId);
			const view = registryView(moduleId);
			if (entry.disabled) {
				entry.lifecycleState = 'disabled';
				throw new Error(`module '${moduleId}' is disabled (manually disabled) — initialization refused`);
			}
			if (!view.enabled) {
				entry.lifecycleState = 'disabled';
				throw new Error(`module '${moduleId}' is disabled (gate ${view.gateName}: ${view.disabledReason}) — initialization refused`);
			}
			if (executor) entry.executor = executor;
			entry.initialized = true;
			entry.lifecycleState = 'initialized';
			log({ event: 'module-initialized', moduleId });
			return { moduleId, initialized: true };
		},

		validate(moduleId) {
			const entry = requireRegistered(moduleId);
			const row = entry.row;
			const problems = [];
			for (const dep of [...(row.requiredDeps ?? []), ...(row.optionalDeps ?? [])]) {
				if (!registered.has(dep)) problems.push(`dependency '${dep}' not registered`);
			}
			if (!MODULE_RESULT_STATUSES.length) problems.push('result vocabulary empty');
			if ((row.timeoutMs ?? 0) <= 0) problems.push('timeoutMs must be positive');
			return { moduleId, valid: problems.length === 0, problems };
		},

		/** Gate-aware enable/disable with role authorization. */
		enable(moduleId, role) {
			assertRole(role);
			const entry = requireRegistered(moduleId);
			entry.disabled = false;
			entry.lifecycleState = entry.initialized ? 'initialized' : 'registered';
			log({ event: 'module-enabled', moduleId });
			return { moduleId, enabled: true };
		},

		disable(moduleId, role, reason) {
			assertRole(role);
			const entry = requireRegistered(moduleId);
			entry.disabled = true;
			entry.lifecycleState = 'disabled';
			log({ event: 'module-disabled', moduleId, reason: reason ?? null });
			return { moduleId, enabled: false, reason: reason ?? null };
		},

		/**
		 * Execute stub (O3 wires real adapters). Refuses unavailable /
		 * disabled / uninitialized modules — the core §3.3 guard.
		 */
		async execute(moduleId, input) {
			const entry = requireRegistered(moduleId);
			const view = registryView(moduleId);
			if (entry.disabled || !view.enabled) {
				return { moduleId, status: 'Skipped', reason: `module disabled: ${entry.disabled ? 'manually disabled' : view.disabledReason}` };
			}
			if (!entry.initialized) {
				throw new Error(`module '${moduleId}' is not initialized — execution refused`);
			}
			if (!entry.executor) {
				throw new Error(`module '${moduleId}' has no executor attached (O3 adapter wiring) — execution refused`);
			}
			if (input?.cancellation?.cancelled) {
				return { moduleId, status: 'Cancelled', reason: 'cancellation signalled before start' };
			}
			return entry.executor(input);
		},

		pause(moduleId) {
			const entry = requireRegistered(moduleId);
			if (!entry.row.capabilities?.includes('pause')) {
				throw new Error(`module '${moduleId}' does not declare pause support`);
			}
			entry.lifecycleState = 'paused';
			log({ event: 'module-paused', moduleId });
			return { moduleId, lifecycleState: 'paused' };
		},

		resume(moduleId) {
			const entry = requireRegistered(moduleId);
			if (entry.lifecycleState !== 'paused') throw new Error(`module '${moduleId}' is not paused — resume refused`);
			entry.lifecycleState = 'initialized';
			log({ event: 'module-resumed', moduleId });
			return { moduleId, lifecycleState: 'initialized' };
		},

		cancel(moduleId) {
			const entry = requireRegistered(moduleId);
			entry.lifecycleState = 'cancelled';
			log({ event: 'module-cancelled', moduleId });
			return { moduleId, lifecycleState: 'cancelled' };
		},

		reset(moduleId) {
			const entry = requireRegistered(moduleId);
			entry.lifecycleState = 'registered';
			entry.initialized = false;
			entry.executor = null;
			log({ event: 'module-reset', moduleId });
			return { moduleId, lifecycleState: 'registered' };
		},

		unregister(moduleId, role) {
			assertRole(role);
			requireRegistered(moduleId);
			registered.delete(moduleId);
			log({ event: 'module-unregistered', moduleId });
			return { moduleId, unregistered: true };
		},
	};
}

export { GATE_ENV_NAMES, MODULE_RESULT_STATUSES as MODULE_STATUSES };
