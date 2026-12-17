/**
 * Edge orchestration execution-state store (PROMPT A §9, ticket #24974).
 *
 * §9.1 overall states — 13 frozen values with legal-transition validation:
 *   Created → Validating → Planning Execution → Initializing Browser →
 *   Running Modules → Processing Findings → Collecting Evidence →
 *   Consolidating Results → Generating Report → terminal
 *   (Completed | Partially Completed | Failed | Cancelled).
 * The controller's O3 11-state ladder remains the in-process view; this
 * store is the durable, honest one (§9.1 states, persisted via O5 rows).
 *
 * §9.2 module-level tracking per module: status (full 14-value result
 * vocabulary), currentOperation, startedAt/endedAt/durationMs, attempts,
 * error, dependencyStatuses, findingCount, evidenceCount, lastHeartbeat,
 * completionSummary. NO invented percentages — progress is measurable
 * stages and real module events only (completedModules/totalModules).
 *
 * Persistence: append-only events + row updates through the injected
 * repository (postgres mode); a null repository means local mode — the
 * store stays in-memory and surfacePersistenceUnavailable() reports it
 * honestly (never fake rows).
 *
 * Live progress: every transition is published on the injected events bus
 * keyed by runId (services.events.publish shape), so the EXISTING SSE
 * transport GET /api/sessions/:id/events carries orchestration progress
 * — no new transport.
 */
import { MODULE_RESULT_STATUSES } from './edgeModuleRegistry.js';

export const EDGE_STATE_VERSION = '1.0.0';

export const OVERALL_STATES = Object.freeze([
	'Created', 'Validating', 'Planning Execution', 'Initializing Browser', 'Running Modules',
	'Processing Findings', 'Collecting Evidence', 'Consolidating Results', 'Generating Report',
	'Completed', 'Partially Completed', 'Failed', 'Cancelled',
]);

const TERMINAL_STATES = Object.freeze(new Set(['Completed', 'Partially Completed', 'Failed', 'Cancelled']));

/** Legal transitions (§9.1). Terminal states are absorbing. */
const LEGAL_TRANSITIONS = Object.freeze({
	'Created': ['Validating', 'Failed', 'Cancelled'],
	'Validating': ['Planning Execution', 'Failed', 'Cancelled'],
	'Planning Execution': ['Initializing Browser', 'Failed', 'Cancelled'],
	'Initializing Browser': ['Running Modules', 'Failed', 'Cancelled'],
	'Running Modules': ['Processing Findings', 'Consolidating Results', 'Failed', 'Cancelled', 'Partially Completed'],
	'Processing Findings': ['Collecting Evidence', 'Consolidating Results', 'Failed', 'Cancelled', 'Partially Completed'],
	'Collecting Evidence': ['Consolidating Results', 'Failed', 'Cancelled', 'Partially Completed'],
	'Consolidating Results': ['Generating Report', 'Failed', 'Cancelled', 'Partially Completed'],
	'Generating Report': ['Completed', 'Partially Completed', 'Failed', 'Cancelled'],
	'Completed': [],
	'Partially Completed': [],
	'Failed': [],
	'Cancelled': [],
});

const DB_STATE = Object.freeze({
	'Created': 'created',
	'Validating': 'validating',
	'Planning Execution': 'planning-execution',
	'Initializing Browser': 'initializing-browser',
	'Running Modules': 'running-modules',
	'Processing Findings': 'processing-findings',
	'Collecting Evidence': 'collecting-evidence',
	'Consolidating Results': 'consolidating-results',
	'Generating Report': 'generating-report',
	'Completed': 'completed',
	'Partially Completed': 'partially-completed',
	'Failed': 'failed',
	'Cancelled': 'cancelled',
});

export function dbStateOf(overallState) {
	const mapped = DB_STATE[overallState];
	if (!mapped) throw new Error(`unknown overall state '${overallState}'`);
	return mapped;
}

/** §9.2 module record — every field honest, nothing invented. */
export function createModuleRecord(moduleId, { dependencyStatuses = {} } = {}) {
	return {
		moduleId,
		status: 'Never Ran',
		currentOperation: null,
		startedAt: null,
		endedAt: null,
		durationMs: null,
		attempts: 0,
		error: null,
		dependencyStatuses: { ...dependencyStatuses },
		findingsCount: 0,
		evidenceCount: 0,
		lastHeartbeat: null,
		completionSummary: null,
	};
}

/**
 * Create a state store for one execution.
 * @param {object} opts { executionId, runId, totalModules, moduleIds, repository (nullable),
 *                        eventsBus (nullable: { publish(sessionId, type, payload) }),
 *                        clock (default Date.now), log }
 */
export function createEdgeExecutionStateStore(opts = {}) {
	const { executionId, runId, totalModules, repository = null, eventsBus = null, log = () => {}, clock = () => Date.now() } = opts;
	if (!executionId || !runId) throw new Error('createEdgeExecutionStateStore: executionId and runId required');
	const moduleIds = opts.moduleIds ?? [];
	const modules = new Map(moduleIds.map(id => [id, createModuleRecord(id)]));
	const history = [];
	let overall = 'Created';
	let interruptedNote = null;
	let persistenceAvailable = repository !== null;

	function record(state, note = null) {
		history.push({ state, at: new Date(clock()).toISOString(), note });
	}

	async function persistEvent(moduleId, state, detail) {
		if (!repository) return; // local mode — honest in-memory only
		try {
			await repository.appendEvent({ executionId, moduleId, state, detail, at: new Date(clock()).toISOString() });
		} catch (error) {
			log({ event: 'edge-state-persist-event-failed', executionId, state, error: String(error?.message ?? error) });
		}
	}

	async function persistRow(patch) {
		if (!repository) return;
		try {
			await repository.update(executionId, patch);
		} catch (error) {
			log({ event: 'edge-state-persist-row-failed', executionId, error: String(error?.message ?? error) });
		}
	}

	function publishEvent(type, payload) {
		if (!eventsBus || typeof eventsBus.publish !== 'function') return;
		try {
			eventsBus.publish(runId, type, { executionId, ...payload });
		} catch (error) {
			log({ event: 'edge-state-publish-failed', executionId, error: String(error?.message ?? error) });
		}
	}

	/** Create the persisted row (postgres mode) — called once at start. */
	async function initialize(execution = {}) {
		if (repository) {
			try {
				await repository.create({
					executionId,
					runId,
					projectId: execution.projectId ?? null,
					requestedBy: execution.requestedBy ?? null,
					edgeVersion: execution.edgeVersion ?? null,
					mode: execution.mode ?? 'hybrid',
					selectedModules: execution.selectedModules ?? moduleIds,
					plan: execution.plan ?? null,
					moduleStates: {},
					overallState: dbStateOf(overall),
					reportAvailable: false,
					issues: [],
				});
				persistenceAvailable = true;
			} catch (error) {
				persistenceAvailable = false;
				log({ event: 'edge-state-persist-create-failed', executionId, error: String(error?.message ?? error) });
			}
		}
		record('Created', 'execution created');
		publishEvent('edge-orchestration-created', { overallState: overall });
		await persistEvent(null, 'created', { runId });
	}

	/** Transition the overall state with validation; terminal absorbs. */
	async function transitionTo(next, note = null) {
		if (!OVERALL_STATES.includes(next)) throw new Error(`unknown overall state '${next}'`);
		if (overall === next) return false;
		const legal = LEGAL_TRANSITIONS[overall] ?? [];
		if (TERMINAL_STATES.has(overall)) {
			// Terminal states are absorbing — a later terminal stays first result.
			if (TERMINAL_STATES.has(next)) return false;
			throw new Error(`illegal transition ${overall} → ${next} (terminal states are absorbing)`);
		}
		if (!legal.includes(next)) {
			throw new Error(`illegal transition ${overall} → ${next} (legal: ${legal.join(', ')})`);
		}
		const previous = overall;
		overall = next;
		record(next, note);
		publishEvent('edge-orchestration-state', { from: previous, overallState: next, note });
		await persistEvent(null, dbStateOf(next), { from: previous, note: note ?? undefined });
		await persistRow({ overallState: dbStateOf(next) });
		return true;
	}

	/** §9.2 module updates — only honest, observed fields. */
	async function moduleEvent(moduleId, event) {
		const record0 = modules.get(moduleId);
		if (!record0) throw new Error(`module ${moduleId} is not part of this execution`);
		const { type } = event;
		if (type === 'started') {
			record0.status = 'Interrupted'; // in-flight until a terminal result arrives
			record0.currentOperation = event.operation ?? 'running';
			record0.startedAt = new Date(clock()).toISOString();
			record0.attempts = event.attempt ?? 1;
			record0.error = null;
			record0.lastHeartbeat = record0.startedAt;
		} else if (type === 'heartbeat') {
			record0.lastHeartbeat = new Date(clock()).toISOString();
			if (event.operation) record0.currentOperation = event.operation;
		} else if (type === 'finished') {
			const status = event.status;
			if (!MODULE_RESULT_STATUSES.includes(status)) throw new Error(`unknown module result status '${status}'`);
			record0.status = status;
			record0.currentOperation = null;
			record0.endedAt = new Date(clock()).toISOString();
			if (record0.startedAt) {
				record0.durationMs = new Date(record0.endedAt).getTime() - new Date(record0.startedAt).getTime();
			}
			record0.error = event.error ? String(event.error).slice(0, 500) : null;
			record0.completionSummary = event.summary ? String(event.summary).slice(0, 500) : null;
			record0.findingsCount = event.findingsCount ?? record0.findingsCount;
			record0.evidenceCount = event.evidenceCount ?? record0.evidenceCount;
			record0.dependencyStatuses = event.dependencyStatuses ? { ...event.dependencyStatuses } : record0.dependencyStatuses;
		} else {
			throw new Error(`unknown module event type '${type}'`);
		}
		publishEvent('edge-orchestration-module', { moduleId, type, status: record0.status, ...(type === 'finished' ? { summary: record0.completionSummary } : {}) });
		await persistEvent(moduleId, `module-${type}`, { status: record0.status, ...(type === 'finished' ? { summary: record0.completionSummary ?? undefined } : {}) });
		await persistRow({ moduleStates: snapshotModules() });
		return true;
	}

	function snapshotModules() {
		const out = {};
		for (const [id, r] of modules) out[id] = { ...r };
		return out;
	}

	/** Measurable progress — completed vs total, never a percentage. */
	function progress() {
		const completed = [...modules.values()].filter(r => ['Passed', 'Failed', 'Errored', 'Timed Out', 'Blocked', 'Skipped', 'Not Supported', 'Cancelled', 'Invalid', 'Partially Completed', 'Recoverable Failure'].includes(r.status)).length;
		return {
			completedModules: completed,
			totalModules: totalModules ?? moduleIds.length,
			// no percentage — stages and counts only
		};
	}

	function markInterrupted(note) {
		interruptedNote = String(note).slice(0, 300);
	}

	function snapshot() {
		return Object.freeze({
			version: EDGE_STATE_VERSION,
			executionId,
			runId,
			overallState: overall,
			isTerminal: TERMINAL_STATES.has(overall),
			history: [...history],
			modules: snapshotModules(),
			progress: progress(),
			interruptedNote,
			persistence: persistenceAvailable ? 'postgres' : 'unavailable',
		});
	}

	return {
		version: EDGE_STATE_VERSION,
		executionId,
		runId,
		initialize,
		transitionTo,
		moduleEvent,
		markInterrupted,
		snapshot,
		surfacePersistenceUnavailable: () => (persistenceAvailable ? null : 'persistence is unavailable in this deployment mode (in-memory only)'),
	};
}
