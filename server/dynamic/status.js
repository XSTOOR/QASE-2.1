/**
 * Status and version model for the Dynamic DOM, SPA and Animation Testing
 * Engine (Phase 8.1).
 *
 * Conventions match Phase 3 (inspection), Phase 4 (snapshot) and Phase 7
 * (functional): 'partially completed' is written WITH a space; statuses are
 * frozen; honest reporting is the contract.
 */

export const DYNAMIC_VERSION = '1.0.0';

export const DYNAMIC_STATUS = Object.freeze({
	COMPLETED: 'completed',
	PARTIAL: 'partially completed',
	FAILED: 'failed',
	SKIPPED: 'skipped',
});

/**
 * Creates a stable event id for dynamic history records
 * (de-<run>-<seq>-<rand4> style, matching artifact/run id conventions).
 */
export function dynamicEventId(runId, sequence, random = Math.random().toString(36).slice(2, 6)) {
	return `de-${runId}-${sequence}-${random}`;
}

/**
 * Aggregates a list of status strings into one honest overall status.
 * Any failed → failed; any partially completed → partially completed;
 * all skipped → skipped; otherwise completed. Empty input → skipped
 * (nothing ran, and we never claim success for nothing).
 */
export function aggregateDynamicStatus(statuses) {
	if (!statuses.length) return DYNAMIC_STATUS.SKIPPED;
	const counts = { failed: 0, partial: 0, completed: 0, skipped: 0, other: 0 };
	for (const s of statuses) {
		if (s === DYNAMIC_STATUS.FAILED) counts.failed++;
		else if (s === DYNAMIC_STATUS.PARTIAL) counts.partial++;
		else if (s === DYNAMIC_STATUS.COMPLETED) counts.completed++;
		else if (s === DYNAMIC_STATUS.SKIPPED) counts.skipped++;
		else counts.other++;
	}
	if (counts.failed > 0) return DYNAMIC_STATUS.FAILED;
	if (counts.partial > 0) return DYNAMIC_STATUS.PARTIAL;
	if (counts.completed > 0) return DYNAMIC_STATUS.COMPLETED;
	return DYNAMIC_STATUS.SKIPPED;
}

/**
 * Creates the Phase 8 top-level report skeleton every orchestration consumer
 * extends. status starts as skipped and must be set honestly by the caller.
 */
export function createDynamicReport({ runId, projectId, pageUrl, frameId = 'main', startedAt = new Date().toISOString(), options = {} } = {}) {
	return {
		version: DYNAMIC_VERSION,
		runId: runId ?? null,
		projectId: projectId ?? null,
		pageUrl: pageUrl ?? null,
		frameId,
		startedAt,
		completedAt: null,
		status: DYNAMIC_STATUS.SKIPPED,
		reasons: [],
		summary: {
			events: 0,
			mutations: 0,
			lifecycleEvents: 0,
			animationEvents: 0,
			spNavigations: 0,
			componentsDetected: 0,
			renderingObservations: 0,
			stuckStates: 0,
			findings: 0,
			droppedRecords: 0,
			// Phase 09 D (#22753): taxonomy + lifecycle breakdowns, populated by
			// the engine at finalize time. Absent (undefined) when nothing ran —
			// never fabricated.
			classCounts: null,
			findingLifecycleCounts: null,
		},
		options,
	};
}
