/**
 * DOM Intelligence — Phase 12: shared execution context (#22122).
 *
 * One per-run context object that carries every identity + resource the
 * modules share: execution/project/run ids, browser refs, cancellation
 * signal, runStore/artifactStore, the shared DOM data manager, and module
 * statuses. Modules never mutate each other's state through the context —
 * they read the shared fields and write to their OWN slots in
 * `moduleStates` (enforced by moduleState()).
 *
 * Stale-context guard: a context is bound to its runId; the orchestrator
 * rejects a second execution reusing a COMPLETED context (a common bug
 * when run objects are reused across retries).
 */
import { randomUUID } from 'node:crypto';

export const CONTEXT_VERSION = '1.0.0';

const VALID_STATUS = new Set(['pending', 'initializing', 'running', 'waiting', 'completed', 'partially completed', 'failed', 'skipped', 'cancelled']);

export function createExecutionContext({ projectId, testRunId, sessionId, mode, config, runStore, artifactStore, signal, coverage, env } = {}) {
	const context = {
		contextId: randomUUID(),
		version: CONTEXT_VERSION,
		createdAt: Date.now(),
		executionId: `domexec-${randomUUID().slice(0, 12)}`,
		projectId: projectId ?? null,
		testRunId: testRunId ?? null,
		sessionId: sessionId ?? null,
		runId: sessionId ?? testRunId ?? null, // binding for the stale guard
		mode: mode ?? 'qa',
		env: env ?? process.env,
		coverage,
		config,
		signal: signal ?? null,
		runStore: runStore ?? null,
		artifactStore: artifactStore ?? null,
		// Browser lifecycle is owned by the ENGINE (createQaBrowser result).
		// The orchestrator records the shared handle here once connected.
		browser: null,
		browserConnectedAt: null,
		pages: new Map(), // role name → page ref (owned by the engine)
		url: null,
		viewport: null,
		// Shared DOM data manager (data.js) — set by the orchestrator.
		data: null,
		// Phase 02 (#22409): standardized connection result from the browser
		// layer (connectionResult.js) — engine/method/status/capabilities.
		connectionInfo: null,
		// Module status slots — only manager.js writes through moduleState().
		moduleStates: new Map(),
		status: 'initializing',
		finishedAt: null,
		closed: false,
	};
	return context;
}

/**
 * Module status slot. ONLY the module's own execution path (via manager)
 * writes; other modules can read via context.moduleStates. Statuses are
 * the 9 honest values; anything else is rejected.
 */
export function moduleState(context, moduleId, status, detail = null) {
	const slot = { moduleId, status: 'pending', startedAt: null, completedAt: null, detail, attempts: 0 };
	const existing = context.moduleStates.get(moduleId);
	if (!existing) {
		context.moduleStates.set(moduleId, slot);
	} else if (status === undefined) {
		return existing;
	}
	const target = context.moduleStates.get(moduleId);
	if (status === undefined) return target;
	if (status !== null && !VALID_STATUS.has(status)) {
		throw new Error(`invalid module status '${status}' for ${moduleId}`);
	}
	if (status !== null) {
		target.status = status;
		if (status === 'running' && !target.startedAt) target.startedAt = Date.now();
		if (['completed', 'partially completed', 'failed', 'skipped', 'cancelled'].includes(status)) {
			target.completedAt = Date.now();
		}
	}
	if (detail !== null) target.detail = detail;
	return target;
}

export function moduleStatus(context, moduleId) {
	const slot = context.moduleStates.get(moduleId);
	return slot ? slot.status : 'pending';
}

/**
 * Stale-context guard: marks the context closed at teardown. Any later
 * attempt to start work on a closed context throws a clear error instead
 * of silently writing into a dead run's records.
 */
export function closeContext(context) {
	context.closed = true;
	context.finishedAt = Date.now();
	context.status = 'closed';
}

export function assertContextUsable(context, { forRunId } = {}) {
	if (!context || context.closed) throw new Error('This DOM execution context is closed; start a new execution.');
	if (forRunId !== undefined && context.runId !== forRunId) {
		throw new Error(`Execution context is bound to run ${context.runId}, not ${forRunId}; refusing to reuse across runs.`);
	}
	return true;
}

export function contextSummary(context) {
	const modules = [...context.moduleStates.entries()].map(([id, s]) => ({ id, status: s.status, durationMs: s.completedAt && s.startedAt ? s.completedAt - s.startedAt : null }));
	return {
		contextId: context.contextId,
		executionId: context.executionId,
		runId: context.runId,
		mode: context.mode,
		status: context.status,
		browserConnected: context.browserConnectedAt !== null,
		connection: context.connectionInfo ? {
			method: context.connectionInfo.connectionMethod,
			status: context.connectionInfo.connectionStatus,
			engine: context.connectionInfo.browserEngine
		} : null,
		url: context.url,
		modules,
	};
}
