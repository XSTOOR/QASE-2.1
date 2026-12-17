/**
 * Safari DOM Intelligence Engine — Phase 08 · interaction run report
 * assembly (ticket #24036; Prompt 08 §13 report integration).
 *
 * Aggregates the log layer's step records + the classifier's failure
 * classifications + evidence references into the persisted report
 * shape:
 *
 *   interactionRunId, executionId, runId, pageUrl, sessionInfo,
 *   status (completed | partially-completed | failed | blocked | error),
 *   summary { steps, byStatus, byCategory, bySeverity, appDefects,
 *             automationFailures, durationMs, startedAt, finishedAt },
 *   steps (masked log records), evidenceReferences, restrictions,
 *   capabilities (honest Safari limitations), noSyntheticPassClaim.
 *
 * HONESTY rules:
 *   - Counts come from the log layer's records — never invented.
 *   - A run with zero steps is honestly 'blocked' (nothing executed),
 *     never 'completed'.
 *   - The report carries the no-synthetic-pass claim: every Passed
 *     step validated an observed effect.
 */
import { SAFARI_INTERACTION_STATUSES } from './interactionValidation.js';
import { summarizeClassifications } from './interactionClassify.js';

const VALID_STATUSES = new Set(SAFARI_INTERACTION_STATUSES);

/**
 * Aggregate the run status from step statuses (honest precedence):
 *   any Error with no Passed/Failed → error
 *   any Failed → failed
 *   any Blocked with no Failed → blocked
 *   all Passed → completed
 *   else → partially-completed
 */
export function aggregateRunStatus(stepStatuses = []) {
	const counts = { Passed: 0, Failed: 0, Blocked: 0, Skipped: 0, 'Needs Review': 0, Error: 0 };
	for (const status of stepStatuses) {
		if (VALID_STATUSES.has(status)) counts[status]++;
	}
	const total = stepStatuses.length;
	if (total === 0) return { status: 'blocked', counts };
	if (counts.Failed > 0) return { status: 'failed', counts };
	if (counts.Passed === total) return { status: 'completed', counts };
	if (counts.Blocked > 0 && counts.Passed + counts.Blocked === total) return { status: 'blocked', counts };
	if (counts.Error > 0 && counts.Passed === 0 && counts.Failed === 0) return { status: 'error', counts };
	return { status: 'partially-completed', counts };
}

/**
 * Create the report service.
 * @param {object} options
 *   classify — classifier service or classifyInteractionFailure fn
 *   logger   — structured logger (optional)
 */
export function createSafariInteractionReportService({ classify = null, logger = null } = {}) {
	const log = logger ?? { event: () => {}, warn: () => {} };
	const classifyFn = typeof classify === 'function' ? classify : (classify?.classify ?? null);

	/**
	 * Build the report from collected data.
	 * @param {object} params
	 *   interactionRunId, executionId, runId, pageUrl, sessionInfo,
	 *   logService — the interaction log service (records()),
	 *   evidenceReferences, restrictions, startedAt, finishedAt, notes,
	 *   reliability — optional Phase 14 (#24101) taxonomy rollup
	 *   (summarizeTaxonomy output) emitted verbatim on the report.
	 */
	function buildReport({
		interactionRunId,
		executionId = null,
		runId = null,
		pageUrl = null,
		sessionInfo = null,
		logService = null,
		evidenceReferences = [],
		restrictions = [],
		startedAt = null,
		finishedAt = null,
		notes = [],
		reliability = null,
	} = {}) {
		const records = logService?.records?.() ?? [];
		const stepStatuses = records.map(record => record.status);
		const { status, counts } = aggregateRunStatus(stepStatuses);

		// Classify failures (Failed/Error only — the classifier guards).
		const classifications = [];
		if (classifyFn) {
			for (const record of records) {
				try {
					classifications.push(classifyFn(record));
				} catch (error) {
					log.warn('interaction-report.classify-failed', { testCaseId: record?.testCaseId, error: String(error?.message ?? error).slice(0, 200) });
				}
			}
		}
		const summary = summarizeClassifications(classifications);

		const durationMs = startedAt && finishedAt ? Math.max(0, Math.round(new Date(finishedAt) - new Date(startedAt))) : null;

		return {
			version: '1.0.0',
			phase: 8,
			interactionRunId,
			executionId,
			runId,
			pageUrl,
			sessionInfo: sessionInfo ? { ...sessionInfo } : null,
			status,
			summary: {
				steps: records.length,
				byStatus: counts,
				byCategory: summary.byCategory,
				bySeverity: summary.bySeverity,
				appDefects: summary.appDefects,
				automationFailures: summary.automationFailures,
				durationMs,
				startedAt: startedAt ? new Date(startedAt).toISOString() : null,
				finishedAt: finishedAt ? new Date(finishedAt).toISOString() : null,
			},
			steps: records,
			evidenceReferences: Array.isArray(evidenceReferences) ? evidenceReferences : [],
			restrictions: Array.isArray(restrictions) ? restrictions : [],
			capabilities: {
				automation: 'W3C WebDriver actions dispatched through the bounded Safari WebDriver manager — no CDP assumptions.',
				effectVerification: 'Every Passed step validated an observed effect (state read / URL / DOM diff) — dispatch alone never yields Passed.',
				liveSafari: 'A real macOS QASE_SAFARI_WEBDRIVER_URL is required for live Safari execution; without it interaction runs report environment_not_available honestly.',
				browserErrors: 'In-page window.onerror/unhandledrejection trackers + WebDriver exception classification only — Safari WebDriver exposes no console/CDP channel, and cross-origin frames are never accessed.',
			},
			noSyntheticPassClaim: 'No step reports Passed without an observed effect (dispatch ≠ success); automation failures are Error, never app defects.',
			reliability: reliability && typeof reliability === 'object' && reliability.counts ? reliability : null,
			notes: Array.isArray(notes) ? notes : [],
			finishedAt: new Date().toISOString(),
		};
	}

	return { buildReport, aggregateRunStatus };
}
