/**
 * Unified DOM Interaction Testing — dual-store persistence (#25073 Phase 1).
 *
 * Mirrors the Safari engine's interactionStorage.js: local runStore commits
 * (type 'interaction-run') + optional postgres persistence. Fixes the Edge
 * gap — unified interaction results are never in-memory-only. Honest failure
 * recording: a persist failure keeps the in-store copy with a note; a missing
 * repository method is reported, never faked.
 */
'use strict';

import { createHash } from 'node:crypto';

const LOCAL_STORAGE_TYPE = 'interaction-run';

export function interactionReportHash(report) {
	const source = [
		report?.interactionRunId ?? '',
		report?.executionId ?? '',
		report?.status ?? '',
		JSON.stringify(report?.summary ?? null),
		JSON.stringify(report?.steps ?? null)
	].join('|');
	return createHash('sha256').update(source).digest('hex').slice(0, 32);
}

export function createInteractionStorage({ runStore, repository, config = {}, logger = null } = {}) {
	const log = (...args) => { if (logger?.log) logger.log('[interaction-storage]', ...args); };
	if (!runStore && !repository) {
		throw Object.assign(new Error('Interaction storage requires a runStore or a repository backend.'), { code: 'INTERACTION_STORAGE_NO_BACKEND' });
	}
	const retentionPerRun = Number.isInteger(config.retentionPerRun) && config.retentionPerRun > 0 ? config.retentionPerRun : 50;

	// session → runId → entries[] (FIFO), plus full reports by record id.
	const byRun = new Map();
	const runs = new Map();
	const persistFailures = [];
	const duplicateSaves = [];
	const evicted = [];

	function backend() {
		return repository ? 'postgres' : 'local';
	}

	function save({ session, report }) {
		const runId = String(report?.runId ?? session?.runId ?? 'unknown');
		const recordId = String(report?.interactionRunId ?? report?.id ?? runId);
		if (runs.has(recordId)) {
			duplicateSaves.push({ interactionRunId: recordId, at: new Date().toISOString() });
			if (duplicateSaves.length > 10) duplicateSaves.shift();
			return { status: 'duplicate', interactionRunId: recordId, backend: backend(), hash: runs.get(recordId)?.hash };
		}
		const record = {
			...report,
			interactionRunId: recordId,
			runId,
			hash: interactionReportHash(report),
			savedAt: new Date().toISOString(),
			persistFailures: []
		};
		if (repository) {
			try {
				if (typeof repository.persistInteractionRun !== 'function') {
					throw Object.assign(new Error('Repository does not implement persistInteractionRun (migration 086 not applied?).'), { code: 'INTERACTION_PERSIST_UNSUPPORTED' });
				}
				repository.persistInteractionRun({ runId, payload: record });
			} catch (error) {
				record.persistFailures.push({
					at: new Date().toISOString(),
					backend: 'postgres',
					message: String(error?.message ?? error).slice(0, 200)
				});
				persistFailures.push({ interactionRunId: recordId, backend: 'postgres', message: String(error?.message ?? error).slice(0, 200), at: new Date().toISOString() });
				if (persistFailures.length > 10) persistFailures.shift();
				log('postgres persist failed for', recordId, String(error?.message ?? error).slice(0, 120));
			}
		}
		if (runStore && typeof runStore.commit === 'function') {
			try {
				runStore.commit(session, LOCAL_STORAGE_TYPE, { report: record });
			} catch (error) {
				record.persistFailures.push({
					at: new Date().toISOString(),
					backend: 'local',
					message: String(error?.message ?? error).slice(0, 200)
				});
				persistFailures.push({ interactionRunId: recordId, backend: 'local', message: String(error?.message ?? error).slice(0, 200), at: new Date().toISOString() });
				if (persistFailures.length > 10) persistFailures.shift();
				log('local commit failed for', recordId, String(error?.message ?? error).slice(0, 120));
			}
		}
		runs.set(recordId, record);
		if (!byRun.has(runId)) byRun.set(runId, []);
		byRun.get(runId).push(record);
		// FIFO retention — evict oldest with a logged event.
		while (byRun.get(runId).length > retentionPerRun) {
			const removed = byRun.get(runId).shift();
			runs.delete(removed.interactionRunId);
			evicted.push({ interactionRunId: removed.interactionRunId, runId, at: new Date().toISOString() });
			if (evicted.length > 10) evicted.shift();
			log('evicted interaction run', removed.interactionRunId, 'beyond retention', retentionPerRun);
		}
		return {
			status: record.persistFailures.length > 0 ? 'stored-with-failure' : 'stored',
			interactionRunId: recordId,
			backend: backend(),
			hash: record.hash
		};
	}

	function list({ runId = null, executionId = null } = {}) {
		let entries = [...runs.values()];
		if (runId) entries = entries.filter(e => String(e.runId) === String(runId));
		if (executionId) entries = entries.filter(e => String(e.executionId ?? '') === String(executionId));
		entries.sort((a, b) => String(a.savedAt ?? '').localeCompare(String(b.savedAt ?? '')));
		return entries;
	}

	function get(id) {
		return runs.get(String(id)) ?? null;
	}

	function latest() {
		const all = list();
		return all.length ? all[all.length - 1] : null;
	}

	function stats() {
		return {
			backend: backend(),
			retentionPerRun,
			runs: runs.size,
			entries: [...byRun.values()].reduce((sum, list) => sum + list.length, 0),
			duplicateSaves: duplicateSaves.length,
			evicted: evicted.slice(-10),
			persistFailures: persistFailures.slice(-10)
		};
	}

	return { save, list, get, latest, stats };
}
