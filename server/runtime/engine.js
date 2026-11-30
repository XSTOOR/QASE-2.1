/**
 * Runtime diagnostics engine (DOM Intelligence Engine Phase 9, #22033).
 *
 * One passive harvest of the browser layer's per-page log, converted into
 * masked structured records, correlated, classified honestly, and (when a
 * run store is available) committed as 'runtime-diagnostic' records.
 * Never throws — every failure lands as an honest status on the report.
 */
import { createOperationalLogger } from '../operationalLogger.js';
import { createRuntimeReport, aggregateRuntimeStatus, RUNTIME_STATUS, RUNTIME_CLASSES } from './status.js';
import { collectRuntimeRecords, maskSensitive } from './collector.js';
import { correlateRuntime } from './correlate.js';
import { classifyResponse, classifyFailedRequest, toFindingCandidate } from './classifier.js';

const logger = createOperationalLogger({ component: 'runtime-engine' });

const DEFAULT_RUNTIME_OPTIONS = {
	slowResponseMs: 1500,
	correlationWindowMs: 5000,
	maxRecords: 500,
};

/**
 * @param {object} params
 * @param {object} params.session      Run session ({ runId, projectId, currentStepId }).
 * @param {object} params.runStore     Store with commit(type, payload) for persistence.
 * @param {object} params.log          The browser layer's per-page log (from openPage).
 * @param {object} [params.page]       Optional page (url only; log is the source).
 * @param {object} [params.interactions] Recorded interactions for correlation.
 * @param {object} [params.mutationGroups] UI-update groups (from the dynamic engine) for no-update detection.
 * @param {object} [params.signal]     AbortSignal — checked once at start.
 */
export async function runRuntimeDiagnostics({ session, runStore, log, page, interactions = [], mutationGroups = [], signal, options = {} } = {}) {
	const effective = { ...DEFAULT_RUNTIME_OPTIONS, ...options };
	const { report, finalize } = createRuntimeReport();
	const runId = session?.runId ?? session?.id ?? null;
	const projectId = session?.projectId ?? null;
	const stepId = session?.currentStepId ?? null;
	try {
		report.pageUrl = safe(() => page?.url()) ?? null;
		if (signal?.aborted) {
			report.status = RUNTIME_STATUS.SKIPPED;
			report.reasons.push('Runtime diagnostics aborted before collection.');
			return finalize();
		}

		// 1. Collect (masking happens inside).
		const collected = collectRuntimeRecords(log, { stepId, limits: { maxTextLength: effective.maxTextLength } });
		report.summary.requests = collected.summary.requests;
		report.summary.failedRequests = collected.summary.failedRequests;
		report.summary.consoleErrors = collected.summary.consoleErrors;
		report.summary.consoleWarnings = collected.summary.consoleWarnings;
		report.summary.runtimeExceptions = collected.summary.runtimeExceptions;
		if (collected.summary.dropped > 0) {
			report.reasons.push(`${collected.summary.dropped} event(s) dropped at collection caps — honest partial.`);
			report.status = RUNTIME_STATUS.PARTIAL;
		}

		// 2. Classify responses into records.
		const classified = [];
		for (const response of collected.responses ?? []) {
			const result = classifyResponse(response, { slowResponseMs: effective.slowResponseMs });
			if (result) classified.push({ ...response, ...result });
		}
		for (const record of collected.records) {
			if (record.kind === 'request-failed' || record.kind === 'aborted-request') {
				const result = classifyFailedRequest(record);
				if (result) Object.assign(record, result, { class: result.class, status: null });
			}
		}

		// 3. Correlate errors with requests and interactions with updates.
		const errorRecords = collected.records.filter(r => r.kind === 'console-error' || r.kind === 'runtime-exception');
		const correlations = correlateRuntime({
			errorRecords,
			responses: [...(collected.responses ?? []), ...classified],
			mutationGroups,
			interactions,
			windowMs: effective.correlationWindowMs,
		});
		report.correlations = correlations.slice(0, effective.maxRecords);
		report.summary.correlations = correlations.length;

		// 4. Assemble final records: collected + classified failures.
		const allRecords = [...collected.records, ...classified.map(r => ({
			kind: 'response-failure',
			ts: r.ts,
			stepId,
			url: r.url,
			status: r.status,
			resourceType: r.resourceType,
			class: r.class,
			severity: r.severity,
			informational: r.informational,
		}))];
		report.records = allRecords.slice(0, effective.maxRecords);
		if (allRecords.length > effective.maxRecords) {
			report.reasons.push(`${allRecords.length - effective.maxRecords} record(s) truncated at the max-records cap.`);
			report.status = aggregateRuntimeStatus([report.status, RUNTIME_STATUS.PARTIAL]);
		}
		report.summary.informational = report.records.filter(r => r.informational !== false).length;

		// 5. Finding candidates: only non-informational records that ALSO have
		// a failed correlation (an error or a missing-update ties the failure
		// to user impact). A bare 500 with no observable user impact stays a
		// record, not a bug — honest classification, per the phase contract.
		const correlatedUrls = new Set(
			report.correlations.filter(c => c.failed || c.kind === 'no-dom-update-after-response').map(c => c.url).filter(Boolean)
		);
		const candidates = [];
		for (const record of report.records) {
			if (record.informational !== false) continue;
			if (!correlatedUrls.has(record.url)) continue;
			const candidate = toFindingCandidate({ record, correlatedWith: report.correlations.filter(c => c.url === record.url).map(c => c.kind) });
			if (candidate) candidates.push(candidate);
		}
		report.findings = candidates;
		report.summary.findings = candidates.length;

		// 6. Persist (best effort — a store failure is honest partial, not a crash).
		if (runStore && typeof runStore.commit === 'function' && report.records.length > 0) {
			try {
				for (const record of report.records) {
					await runStore.commit(session, 'runtime-diagnostic', {
						diagnosticId: `rt-${record.kind}-${record.ts ?? 'unknown'}-${stableHash(record.url ?? record.text ?? '')}`,
						kind: record.kind,
						class: record.class ?? null,
						severity: record.severity ?? 'info',
						informational: record.informational !== false,
						url: record.url ?? null,
						status: record.status ?? null,
						resourceType: record.resourceType ?? null,
						stepId: record.stepId ?? null,
						text: record.text ?? null,
						observedAt: record.ts ? new Date(record.ts).toISOString() : null,
					});
				}
			} catch (error) {
				report.status = aggregateRuntimeStatus([report.status, RUNTIME_STATUS.PARTIAL]);
				report.reasons.push(`Persistence failed: ${String(error?.message).split('\n')[0].slice(0, 200)}`);
			}
		}

		report.status = aggregateRuntimeStatus([report.status]);
		return finalize();
	} catch (error) {
		report.status = RUNTIME_STATUS.FAILED;
		report.reasons.push(`Runtime diagnostics failed: ${String(error?.message).split('\n')[0].slice(0, 200)}`);
		logger.warn('runtime-diagnostics-failed', { runId });
		return finalize();
	}
}

function stableHash(value) {
	let hash = 0;
	const text = String(value);
	for (let i = 0; i < text.length; i++) {
		hash = (hash * 31 + text.charCodeAt(i)) | 0;
	}
	return String(Math.abs(hash));
}

function safe(fn) { try { return fn(); } catch { return null; } }
