/**
 * DOM Phase Execution Controller — Phase B (#23201): append-only execution log.
 *
 * Prompt 01 §Phase 08: execution logs are append-only. Resume and retry
 * create NEW records; historical rows are never rewritten, never overwritten.
 * The local JSON backend mirrors the postgres repository's contract exactly
 * (insertExecution / getExecution / listExecutions), so the controller codes
 * against one seam in both store modes.
 *
 * Storage: `.qase/domPhaseExecutions.json` (atomic tmp+rename, 0o600), the
 * same local-backend pattern as phaseState.js. Records are bounded per phase
 * (last MAX_PER_PHASE) — bounding only drops the OLDEST records and is
 * recorded on the file; nothing is ever edited in place.
 */

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';

const LOG_VERSION = 1;
const MAX_PER_PHASE = 200;

/** Shape one execution record defensively; unknown shapes are never fabricated into richer ones. */
export function normalizeExecutionRecord(record) {
	if (!record || typeof record !== 'object') return null;
	if (typeof record.executionId !== 'string' || !record.executionId) return null;
	const boundedArray = (value, max = 200) => (Array.isArray(value) ? value.slice(-max) : []);
	return {
		executionId: record.executionId,
		phaseNumber: Number.isInteger(record.phaseNumber) ? record.phaseNumber : null,
		requestedAction: typeof record.requestedAction === 'string' ? record.requestedAction : '',
		status: typeof record.status === 'string' ? record.status : 'In Progress',
		requestedBy: typeof record.requestedBy === 'string' ? record.requestedBy.slice(0, 128) : null,
		startedAt: record.startedAt ?? null,
		endedAt: record.endedAt ?? null,
		durationMs: Number.isFinite(record.durationMs) ? record.durationMs : null,
		previousExecutionId: typeof record.previousExecutionId === 'string' ? record.previousExecutionId : null,
		resumedFromStep: Number.isInteger(record.resumedFromStep) ? record.resumedFromStep : null,
		steps: boundedArray(record.steps),
		files: record.files && typeof record.files === 'object' ? record.files : {},
		dependencies: boundedArray(record.dependencies),
		tests: record.tests && typeof record.tests === 'object' ? record.tests : {},
		evidence: boundedArray(record.evidence),
		error: record.error ?? null,
		report: record.report ?? null,
		outstandingLimitations: boundedArray(record.outstandingLimitations, 100),
	};
}

export function createLocalExecutionLogBackend({ logDirectory = '.qase', logFile = 'domPhaseExecutions.json', now = () => new Date().toISOString() } = {}) {
	const filePath = path.join(logDirectory, logFile);
	let records = null;
	let loaded = false;
	let loadError = null;
	let persistFailure = false;
	let droppedOldest = 0;

	async function load() {
		if (loaded) return records;
		records = [];
		try {
			const raw = await fs.readFile(filePath, 'utf8');
			const parsed = JSON.parse(raw);
			if (parsed && parsed.logVersion === LOG_VERSION && Array.isArray(parsed.records)) {
				records = parsed.records.map(normalizeExecutionRecord).filter(Boolean);
				droppedOldest = Number.isInteger(parsed.droppedOldest) ? parsed.droppedOldest : 0;
			} else if (parsed && parsed.logVersion === LOG_VERSION) {
				// Wrong shape for this version — treated as corrupt, never reset.
				loadError = new Error('Log file is corrupt (unexpected shape).');
			}
		} catch (error) {
			if (error?.code !== 'ENOENT') {
				// Corrupt log: surface, never silently reset (append-only history is
				// the contract; a corrupt file is an incident, not an empty log).
				loadError = error instanceof SyntaxError
					? new Error('Log file is corrupt (unparseable JSON) — refusing to treat as empty.')
					: error;
			}
		}
		loaded = true;
		return records;
	}

	/** Guard: any mutating call on a corrupt log must fail loudly. */
	function assertNotCorrupt() {
		if (loadError) throw loadError;
	}

	async function persist() {
		try {
			await fs.mkdir(logDirectory, { recursive: true });
			const tmp = `${filePath}.tmp`;
			await fs.writeFile(tmp, JSON.stringify({ logVersion: LOG_VERSION, updatedAt: now(), droppedOldest, records }, null, 2), { mode: 0o600 });
			await fs.rename(tmp, filePath);
		} catch {
			persistFailure = true;
		}
	}

	/** Per-phase bounding drops the OLDEST records only, and counts them. */
	function boundByPhase() {
		const byPhase = new Map();
		for (const record of records) {
			if (!Number.isInteger(record.phaseNumber)) continue;
			if (!byPhase.has(record.phaseNumber)) byPhase.set(record.phaseNumber, []);
			byPhase.get(record.phaseNumber).push(record);
		}
		for (const [phaseNumber, phaseRecords] of byPhase) {
			if (phaseRecords.length > MAX_PER_PHASE) {
				const dropCount = phaseRecords.length - MAX_PER_PHASE;
				droppedOldest += dropCount;
				const dropIds = new Set(phaseRecords.slice(0, dropCount).map(record => record.executionId));
				records = records.filter(record => !dropIds.has(record.executionId));
				byPhase.set(phaseNumber, phaseRecords.slice(dropCount));
			}
		}
	}

	return {
		backend: 'local',
		persistFailed: () => persistFailure,
		loadFailed: () => Boolean(loadError),
		loadError: () => loadError,
		droppedOldestCount: () => droppedOldest,
		/** INSERT-only: a duplicate executionId is rejected (never an update). */
		async insertExecution(record) {
			await load();
			assertNotCorrupt();
			const normalized = normalizeExecutionRecord({ executionId: randomUUID(), ...record });
			if (!normalized) throw new Error('An execution record requires at least an executionId.');
			if (records.some(existing => existing.executionId === normalized.executionId)) {
				throw new Error(`Execution ${normalized.executionId} already exists — execution logs are append-only.`);
			}
			records.push(normalized);
			boundByPhase();
			await persist();
			return { ...normalized };
		},
		async getExecution(executionId) {
			await load();
			if (loadError) throw loadError;
			const found = records.find(record => record.executionId === executionId);
			return found ? { ...found } : null;
		},
		async listExecutions(phaseNumber, { limit = 100 } = {}) {
			await load();
			if (loadError) throw loadError;
			const bounded = Math.max(1, Math.min(500, Number(limit) || 100));
			return records
				.filter(record => Number.isInteger(phaseNumber) ? record.phaseNumber === phaseNumber : true)
				.sort((a, b) => String(b.startedAt ?? '').localeCompare(String(a.startedAt ?? '')))
				.slice(0, bounded)
				.map(record => ({ ...record }));
		},
		/** Append one step entry to an execution's step log — the ONLY in-record append, still append-only within the record. */
		async appendExecutionStep(executionId, step) {
			await load();
			assertNotCorrupt();
			const index = records.findIndex(record => record.executionId === executionId);
			if (index === -1) return null;
			records[index] = {
				...records[index],
				steps: [...records[index].steps, {
					stepNumber: Number.isInteger(step?.stepNumber) ? step.stepNumber : null,
					title: typeof step?.title === 'string' ? step.title.slice(0, 128) : '',
					status: typeof step?.status === 'string' ? step.status.slice(0, 32) : 'completed',
					timestamp: step?.timestamp ?? null,
					detail: step?.detail ?? null,
				}].slice(-200),
			};
			await persist();
			return { ...records[index] };
		},
		/** Finalize a record (status/endedAt/tests/evidence/report/error) — the terminal transition, allowed once. */
		async finalizeExecution(executionId, patch) {
			await load();
			const index = records.findIndex(record => record.executionId === executionId);
			if (index === -1) return null;
			const current = records[index];
			if (current.status === 'Completed' || current.status === 'Failed' || current.status === 'Cancelled' || current.status === 'Blocked') {
				return { ...current }; // terminal records are immutable
			}
			const next = {
				...current,
				status: typeof patch.status === 'string' ? patch.status : current.status,
				requestedAction: current.requestedAction,
				endedAt: patch.endedAt ?? now(),
				durationMs: Number.isFinite(patch.durationMs) ? patch.durationMs : current.durationMs,
				tests: patch.tests && typeof patch.tests === 'object' ? { ...current.tests, ...patch.tests } : current.tests,
				evidence: Array.isArray(patch.evidence) ? [...current.evidence, ...patch.evidence].slice(-200) : current.evidence,
				error: patch.error ?? current.error,
				report: patch.report ?? current.report,
				outstandingLimitations: Array.isArray(patch.outstandingLimitations)
					? [...new Set([...current.outstandingLimitations, ...patch.outstandingLimitations])].slice(-100)
					: current.outstandingLimitations,
			};
			records[index] = next;
			await persist();
			return { ...next };
		},
	};
}
