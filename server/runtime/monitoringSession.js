/**
 * DOM Intelligence Phase 10 A — monitoring-session record (§15).
 *
 * One record per monitoring capture cycle: standardized lifecycle statuses,
 * identifiers, timestamps, captured-event counts, correlation status,
 * evidence references, and honest errors/limitations. Never reports
 * "completed" when relevant events could not be captured.
 */
import { randomUUID } from 'node:crypto';

export const MONITORING_SESSION_STATUS = Object.freeze([
	'pending',
	'initializing',
	'monitoring',
	'completed',
	'partially-completed',
	'failed',
	'blocked',
	'cancelled',
	'not-verified',
]);

export const MONITORING_SESSION_STATUS_LIST = MONITORING_SESSION_STATUS;

export function isMonitoringSessionStatus(value) {
	return MONITORING_SESSION_STATUS.includes(value);
}

/**
 * Creates the monitoring-session record at cycle start.
 */
export function createMonitoringSessionRecord({ session, runId, projectId, testCaseId, testStepId, browserSessionId, pageUrl } = {}) {
	return {
		monitoringSessionId: `rtm-${randomUUID().slice(0, 8)}`,
		status: 'pending',
		startedAt: new Date().toISOString(),
		endedAt: null,
		runId: runId ?? session?.runId ?? session?.id ?? null,
		projectId: projectId ?? session?.projectId ?? null,
		testCaseId: testCaseId ?? session?.testCaseId ?? null,
		testStepId: testStepId ?? session?.currentStepId ?? null,
		browserSessionId: browserSessionId ?? null,
		pageUrl: pageUrl ?? null,
		counts: {
			networkEvents: 0,
			runtimeEvents: 0,
			consoleEvents: 0,
			requests: 0,
			failedRequests: 0,
			correlations: 0,
			dropped: 0,
		},
		correlationStatus: 'uncorrelated',
		evidenceRefs: [],
		errors: [],
		limitations: [],
	};
}

/**
 * Finalizes the record from a runtime engine report (the passive cycle
 * output). Honest rules:
 *  - a cycle whose report status is 'partially completed' keeps
 *    'partially-completed' regardless of counts (events were missed).
 *  - a skipped/failed cycle records why — never a zero-event "completed".
 *  - counts come from the actual report summary, never derived guesses.
 */
export function finalizeMonitoringSessionRecord(record, report = {}) {
	if (!record) return record;
	const summary = report.summary ?? {};
	const out = { ...record, counts: { ...record.counts } };
	out.endedAt = new Date().toISOString();

	out.counts.networkEvents = (summary.requests ?? 0) + (summary.failedRequests ?? 0);
	out.counts.requests = summary.requests ?? 0;
	out.counts.failedRequests = summary.failedRequests ?? 0;
	out.counts.consoleEvents = (summary.consoleErrors ?? 0) + (summary.consoleWarnings ?? 0);
	out.counts.runtimeEvents = (summary.runtimeExceptions ?? 0) + out.counts.consoleEvents;
	out.counts.correlations = summary.correlations ?? 0;
	out.counts.dropped = summary.dropped ?? 0;
	if (Array.isArray(report.evidenceIds) && report.evidenceIds.length) {
		out.evidenceRefs = report.evidenceIds.slice(0, 20);
	}
	if (Array.isArray(report.reasons)) {
		out.limitations = report.reasons.slice(0, 10).map(reason => String(reason).slice(0, 200));
	}
	if (Array.isArray(report.errors) && report.errors.length) {
		out.errors = report.errors.slice(0, 10).map(error => String(error).slice(0, 200));
	}

	const correlations = out.counts.correlations;
	out.correlationStatus = correlations > 0
		? ((summary.correlationsHigh ?? 0) + (summary.correlationsMedium ?? 0) > 0 ? 'correlated' : 'weakly-correlated')
		: 'uncorrelated';

	switch (report.status) {
		case 'completed':
			out.status = 'completed';
			break;
		case 'partially completed':
			out.status = 'partially-completed';
			break;
		case 'failed':
			out.status = 'failed';
			break;
		case 'skipped':
			// A skipped cycle never observed anything — not verified, not completed.
			out.status = out.limitations.length || out.errors.length ? 'not-verified' : 'not-verified';
			break;
		default:
			out.status = 'partially-completed';
	}
	return out;
}

/**
 * Aggregates several monitoring-session records (multi-cycle / multi-page
 * runs) into one summary row. Honest: any partial or failure anywhere
 * downgrades the aggregate; "not-verified" propagates when nothing was
 * observed at all.
 */
export function aggregateMonitoringSessions(records = []) {
	if (!records.length) return { status: 'not-verified', cycles: 0, counts: null };
	const counts = records.reduce((acc, r) => {
		acc.networkEvents += r.counts?.networkEvents ?? 0;
		acc.runtimeEvents += r.counts?.runtimeEvents ?? 0;
		acc.requests += r.counts?.requests ?? 0;
		acc.failedRequests += r.counts?.failedRequests ?? 0;
		acc.correlations += r.counts?.correlations ?? 0;
		acc.dropped += r.counts?.dropped ?? 0;
		return acc;
	}, { networkEvents: 0, runtimeEvents: 0, requests: 0, failedRequests: 0, correlations: 0, dropped: 0 });
	const statuses = records.map(r => r.status);
	let status = 'completed';
	if (statuses.some(s => s === 'failed')) status = 'failed';
	else if (statuses.some(s => s === 'partially-completed' || s === 'monitoring' || s === 'initializing' || s === 'pending')) status = 'partially-completed';
	else if (statuses.every(s => s === 'not-verified' || s === 'cancelled' || s === 'blocked')) status = statuses.every(s => s === 'not-verified') ? 'not-verified' : 'cancelled';
	return { status, cycles: records.length, counts };
}
