/**
 * Snapshot record model for the DOM Snapshot & Change Detection Engine
 * (Phase 4.1).
 *
 * Mirrors the Phase 3 inspection record contract (inspection.js): frozen
 * version, honest status enum WITH SPACE ('partially completed'), strict
 * validation, unknown statuses rejected.
 */

export const SNAPSHOT_VERSION = '1.0.0';

export const SNAPSHOT_STATUS = Object.freeze({
	COMPLETED: 'completed',
	PARTIAL: 'partially completed',
	FAILED: 'failed',
	SKIPPED: 'skipped',
});

const STATUSES = new Set(Object.values(SNAPSHOT_STATUS));

export const SNAPSHOT_CODES = Object.freeze({
	INVALID_RECORD: 'DOM_SNAPSHOT_INVALID_RECORD',
	INVALID_STATUS: 'DOM_SNAPSHOT_INVALID_STATUS',
});

/** Stable snapshot ids: <sequence>.<runId>.<sequenceNumber> (Phase 3 shape). */
export function newSnapshotId(runId, sequenceNumber) {
	const run = String(runId ?? '').replace(/[^a-z0-9-]/gi, '').slice(0, 24) || 'run';
	return `${sequenceNumber}.${run}.${sequenceNumber}`;
}

/**
 * Creates and freezes a snapshot header record. Fields follow the Phase 4
 * spec: identity (projectId, runId, snapshotId), capture context
 * (pageUrl, frameId handled per-document at element level; header carries
 * pageUrl), checkpoint context (sequenceNumber, testStep), capture outcome
 * (status, reason, code, limits), and timing.
 *
 * Extra fields (documents, counts, decode notes) are preserved via spread.
 */
export function createSnapshotRecord(input = {}) {
	const status = input.snapshotStatus ?? input.status;
	if (!STATUSES.has(status)) {
		throw Object.assign(new Error(`A snapshot record needs a valid snapshotStatus (received ${JSON.stringify(status)}).`), { code: SNAPSHOT_CODES.INVALID_STATUS });
	}
	for (const required of ['projectId', 'runId', 'pageUrl', 'snapshotId', 'sequenceNumber', 'timestamp']) {
		if (input[required] === undefined || input[required] === null || input[required] === '') {
			throw Object.assign(new Error(`A snapshot record requires ${required}.`), { code: SNAPSHOT_CODES.INVALID_RECORD });
		}
	}
	const record = {
		snapshotVersion: SNAPSHOT_VERSION,
		projectId: input.projectId,
		runId: input.runId,
		pageUrl: input.pageUrl,
		snapshotId: input.snapshotId,
		sequenceNumber: Number(input.sequenceNumber),
		testStep: input.testStep ?? null,
		snapshotStatus: status,
		reason: input.reason ?? null,
		code: input.code ?? null,
		limits: input.limits ?? null,
		// Phase 05.1: checkpoint name and optional document readiness state.
		checkpoint: input.checkpoint ?? null,
		readinessState: input.readinessState ?? null,
		timestamp: input.timestamp,
		...input,
	};
	return Object.freeze(record);
}

/** Summary shape stored alongside the header (counts stay honest). */
export function createSnapshotSummary(input = {}) {
	return Object.freeze({
		snapshotVersion: SNAPSHOT_VERSION,
		snapshotId: input.snapshotId,
		sequenceNumber: input.sequenceNumber,
		status: input.snapshotStatus,
		documents: input.documents ?? 0,
		elements: input.elements ?? 0,
		approxBytes: input.approxBytes ?? 0,
		truncated: input.truncated ?? false,
		reason: input.reason ?? null,
	});
}
