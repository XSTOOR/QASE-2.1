/**
 * Safari DOM Intelligence Engine — Phase 08 · interaction run storage
 * (ticket #24036; Prompt 08 §12 storage).
 *
 * Dual-store persistence exactly on the existing seams
 * (snapshotStorage.js convention):
 *   - local mode:   runStore.commit(session, 'interaction-run', { … })
 *   - postgres mode: repository.persistInteractionRun
 * Safari identity rides the payload (browser: 'Safari').
 *
 * Integrity invariants:
 *   - runId-duplicate prevention: re-saving the same interaction run id
 *     reports the existing record (idempotent, never double-stored).
 *   - FIFO retention per run (retentionPerRun) with a logged reason —
 *     never a silent drop.
 *   - Retrieval is by runId / executionId; in-memory session copies
 *     survive persistence failures (the failure is on the record, the
 *     run summary still closes honestly).
 *   - No new tables: local mode rides the runStore commit stream,
 *     postgres mode rides the repository method if present — absent
 *     method honestly reports unavailability.
 */
import { createSafariLogger } from './logging.js';
import { createHash } from 'node:crypto';

const DEFAULT_CONFIG = Object.freeze({ retentionPerRun: 50 });

/**
 * Create the interaction run storage.
 * @param {object} options
 *   runStore   — runs store with commit (local mode) (required in local mode)
 *   repository — runRepository (postgres mode) (optional)
 *   config     — { retentionPerRun }
 *   logger     — structured logger
 */
export function createSafariInteractionStorage({ runStore = null, repository = null, config = null, logger = null } = {}) {
	const mergedConfig = { ...DEFAULT_CONFIG, ...(config ?? {}) };
	const log = logger ?? createSafariLogger();
	const state = {
		// runId → [{ runRecordId, storedAt, executionId, status, stepCount }]
		byRun: new Map(),
		// runRecordId → run report record
		runs: new Map(),
		persistFailures: [],
		duplicateSaves: 0,
		evicted: 0,
	};

	if (!runStore && !repository) {
		throw Object.assign(new Error('createSafariInteractionStorage needs a runStore (local) or a repository (postgres).'), { code: 'SAFARI_INTERACTION_STORAGE_NO_BACKEND' });
	}

	function backend() {
		return repository ? 'postgres' : 'local';
	}

	function runRecordIdOf(report) {
		return report?.interactionRunId ?? report?.runId ?? null;
	}

	/**
	 * Save one interaction run report. Idempotent by run record id.
	 * @param {object} params { session, report } — report carries
	 *   interactionRunId, executionId, runId, summary, steps, evidence refs.
	 */
	async function save({ session, report }) {
		const runRecordId = runRecordIdOf(report);
		if (!runRecordId) {
			return { status: 'invalid', reason: 'The interaction run report carries no interactionRunId — nothing to save.' };
		}
		const owningRun = report.runId ?? session?.runId ?? session?.id ?? 'adhoc';
		const entries = state.byRun.get(owningRun) ?? [];
		const duplicate = entries.find(entry => entry.runRecordId === runRecordId);
		if (duplicate) {
			state.duplicateSaves++;
			return { status: 'duplicate', runRecordId, reason: 'interaction run id already stored for this run — not stored twice' };
		}
		const entry = {
			runRecordId,
			storedAt: new Date().toISOString(),
			executionId: report.executionId ?? null,
			runId: owningRun,
			status: report.status ?? null,
			stepCount: Array.isArray(report.steps) ? report.steps.length : 0,
		};
		let persistFailed = false;
		let persistFailureReason = null;
		try {
			if (backend() === 'postgres') {
				if (typeof repository.persistInteractionRun === 'function') {
					await repository.persistInteractionRun({ runId: owningRun, payload: { ...report, browser: 'Safari' } });
				} else {
					// Honest: the postgres repository does not expose the
					// interaction-run seam (no migration yet) — reported, not
					// silently dropped, and the in-memory copy survives.
					throw new Error('The postgres repository does not expose persistInteractionRun — Safari interaction runs persist in local mode only until the migration lands.');
				}
			} else {
				await runStore.commit(session, 'interaction-run', { report: { ...report, browser: 'Safari' } });
			}
		} catch (error) {
			persistFailed = true;
			persistFailureReason = String(error?.message ?? 'persist threw');
			state.persistFailures.push({ runRecordId, at: new Date().toISOString(), reason: persistFailureReason });
			log.event('interaction-storage.save-failed', 'failed', { runRecordId, error: persistFailureReason.slice(0, 200) });
		}
		// The in-memory copy survives either way (failure is on the record).
		state.byRun.set(owningRun, [...entries, entry]);
		state.runs.set(runRecordId, report);
		// FIFO retention with a logged reason.
		const cap = mergedConfig.retentionPerRun;
		const all = state.byRun.get(owningRun);
		if (all.length > cap) {
			const evicted = all.slice(0, all.length - cap);
			state.evicted += evicted.length;
			log.event('interaction-storage.retention-evicted', 'initialized', { runId: owningRun, evicted: evicted.length, cap });
			for (const removed of evicted) state.runs.delete(removed.runRecordId);
			state.byRun.set(owningRun, all.slice(all.length - cap));
		}
		if (persistFailed) {
			return { status: 'stored-with-failure', runRecordId, persistFailed: true, persistFailureReason };
		}
		return { status: 'stored', runRecordId };
	}

	/** List stored interaction run entries (chronological, filterable). */
	function list({ runId = null, executionId = null } = {}) {
		const sources = runId ? [state.byRun.get(runId) ?? []] : [...state.byRun.values()];
		let entries = sources.flat();
		if (executionId) entries = entries.filter(entry => entry.executionId === executionId);
		return [...entries].sort((a, b) => String(a.storedAt).localeCompare(String(b.storedAt)));
	}

	/** Get one stored interaction run report (or null — honest). */
	function get(runRecordId) {
		return state.runs.get(runRecordId) ?? null;
	}

	/** Latest stored interaction run entry (or null). */
	function latest() {
		const entries = list();
		return entries.length ? entries[entries.length - 1] : null;
	}

	function stats() {
		return {
			backend: backend(),
			runs: state.runs.size,
			entries: [...state.byRun.values()].reduce((sum, entries) => sum + entries.length, 0),
			duplicateSaves: state.duplicateSaves,
			evicted: state.evicted,
			persistFailures: state.persistFailures.slice(-10),
		};
	}

	return { save, list, get, latest, stats, isPostgres: backend() === 'postgres' };
}

/**
 * Content hash for a run report (dedup guard for callers that want
 * report-content idempotency in addition to id idempotency).
 */
export function interactionReportHash(report) {
	const parts = [
		report?.interactionRunId ?? '',
		report?.executionId ?? '',
		report?.status ?? '',
		JSON.stringify(report?.summary ?? {}),
		JSON.stringify((report?.steps ?? []).map(step => [step.testCaseId, step.status, step.reason ?? '', step.timestamp ?? ''])),
	];
	return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
}
