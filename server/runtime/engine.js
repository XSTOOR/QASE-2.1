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
import { deriveRequestLifecycle } from './requestLifecycle.js';
import { deriveConfidence } from './confidence.js';
import { analyzeRepeats } from './repeatAnalysis.js';
import { createMonitoringSessionRecord, finalizeMonitoringSessionRecord } from './monitoringSession.js';
import { buildReproSteps } from './reproSteps.js';
import { classifySlowApi } from './slowApi.js';
import { classifySecurityEvents, classifyCorsFromFailures, resolveMixedContentState } from './securityClasses.js';

const logger = createOperationalLogger({ component: 'runtime-engine' });

const DEFAULT_RUNTIME_OPTIONS = {
	slowResponseMs: 1500,
	correlationWindowMs: 5000,
	maxRecords: 500,
	// Phase 10 SFN3 (#23331): per-endpoint slow-API threshold configuration
	// (three bands: warn/fail/timeout). Empty = default band only.
	slowApiEndpoints: [],
	slowApiDefaultBand: null,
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
	// Phase 10 A (§15): one monitoring-session record per capture cycle.
	const monitoringSession = createMonitoringSessionRecord({
		session, runId, projectId,
		testCaseId: session?.testCaseId ?? null,
		testStepId: stepId,
		browserSessionId: session?.browserSessionId ?? null,
	});
	const correlationContext = {
		stepId,
		testCaseId: session?.testCaseId ?? null,
		browserSessionId: session?.browserSessionId ?? null,
		pageUrl: session?.pageUrl ?? null,
		interactions: Array.isArray(interactions) ? interactions : [],
	};
	try {
		report.pageUrl = safe(() => page?.url()) ?? null;
		if (signal?.aborted) {
			report.status = RUNTIME_STATUS.SKIPPED;
			report.reasons.push('Runtime diagnostics aborted before collection.');
			report.monitoringSession = finalizeMonitoringSessionRecord(monitoringSession, report);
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
		// Phase 10 A: the passive cycle observes ONE page log, so every record
		// genuinely belongs to that browser session when the context knows it.
		for (const record of collected.records) {
			if (record.browserSessionId == null) record.browserSessionId = correlationContext.browserSessionId;
		}
		const errorRecords = collected.records.filter(r => ['console-error', 'runtime-exception', 'unhandled-rejection'].includes(r.kind));
		const correlations = correlateRuntime({
			errorRecords,
			responses: [...(collected.responses ?? []), ...classified],
			mutationGroups,
			interactions,
			windowMs: effective.correlationWindowMs,
		});
		// Phase 10 B (§10): stamp confidence on every correlation; temporal
		// proximity alone can never reach high (see confidence.js).
		for (const correlation of correlations) {
			const sourceRecord = correlation.kind === 'error-request'
				? errorRecords.find(r => r.ts === correlation.ts && r.kind === correlation.error)
				: null;
			correlation.confidence = deriveConfidence(
				sourceRecord ?? { ts: correlation.ts, url: correlation.url, stepId },
				correlationContext,
				{ windowMs: effective.correlationWindowMs },
			);
		}
		report.correlations = correlations.slice(0, effective.maxRecords);
		report.summary.correlations = correlations.length;
		report.summary.correlationsHigh = correlations.filter(c => c.confidence === 'high').length;
		report.summary.correlationsMedium = correlations.filter(c => c.confidence === 'medium').length;
		report.summary.correlationsLow = correlations.filter(c => c.confidence === 'low').length;
		report.summary.correlationsUncorrelated = correlations.filter(c => c.confidence === 'uncorrelated').length;

		// 4. Assemble final records: collected + classified failures.
		const allRecords = [...collected.records, ...classified.map(r => ({
			kind: 'response-failure',
			ts: r.ts,
			stepId,
			url: r.url,
			status: r.status,
			resourceType: r.resourceType,
			latencyMs: r.latencyMs ?? null,
			requestStartedAt: r.requestStartedAt ?? null,
			class: r.class,
			severity: r.severity,
			informational: r.informational,
		}))];
		// Phase 10 A (§3C): every request-shaped record carries its lifecycle state.
		for (const record of allRecords) {
			const lifecycle = deriveRequestLifecycle(record);
			if (lifecycle) record.requestLifecycle = lifecycle;
		}
		// Lifecycle breakdown for the report surfaces (real counts only).
		const lifecycleCounts = {};
		for (const record of allRecords) {
			if (record.requestLifecycle) lifecycleCounts[record.requestLifecycle] = (lifecycleCounts[record.requestLifecycle] ?? 0) + 1;
		}
		report.summary.requestLifecycleCounts = lifecycleCounts;
		report.records = allRecords.slice(0, effective.maxRecords);
		if (allRecords.length > effective.maxRecords) {
			report.reasons.push(`${allRecords.length - effective.maxRecords} record(s) truncated at the max-records cap.`);
			report.status = aggregateRuntimeStatus([report.status, RUNTIME_STATUS.PARTIAL]);
		}

		// Phase 10 A (§5/§8): repeated failed / slow request analysis —
		// verification-only flags, never auto-findings.
		const repeatResult = analyzeRepeats(report.records, { slowResponseMs: effective.slowResponseMs });
		report.repeats = repeatResult.repeats;
		report.summary.repeatedFailures = repeatResult.summary.failedRepeats;
		report.summary.repeatedSlow = repeatResult.summary.slowRepeats;
		report.summary.informational = report.records.filter(r => r.informational !== false).length;

		// Phase 10 SFN3 (#23331): slow-API classification with per-endpoint
		// configurable thresholds. Works on responses carrying latencyMs —
		// the in-page provider is the timing authority (Layer 1); the
		// browser-layer log has no latency stamps, and those responses
		// honestly land in 'notObservable'.
		const slowApiResult = classifySlowApi(collected.responses ?? [], {
			endpoints: effective.slowApiEndpoints,
			defaultBand: effective.slowApiDefaultBand,
		});
		report.slowApi = slowApiResult;
		report.summary.slowApiBands = slowApiResult.summary;
		for (const limitation of slowApiResult.limitations ?? []) {
			if (limitation && !report.reasons.includes(limitation)) report.reasons.push(limitation);
		}

		// Phase 10 SFN3 (#23331): security observations (mixed content,
		// CSP/SRI) from the log's security channel — observable evidence
		// only, informational by default.
		const securityResult = classifySecurityEvents(log?.security ?? []);
		const mixedContent = resolveMixedContentState(log?.security ?? [], report.pageUrl);
		// Phase 10 Stage 4 (#23970): CORS observations from REAL failed-request
		// evidence only (cross-origin network-refused fetches). Page origin
		// comes from the live page URL when available — otherwise the caller's
		// session pageUrl — never guessed.
		const corsPageOrigin = safe(() => (page?.url ? page.url() : null)) ?? correlationContext.pageUrl ?? report.pageUrl ?? null;
		const corsObservations = classifyCorsFromFailures(log?.failedRequests ?? [], { pageOrigin: corsPageOrigin });
		report.security = {
			observations: [...securityResult.observations, ...corsObservations],
			summary: { ...securityResult.summary, corsObservations: corsObservations.length, mixedContentState: mixedContent.state },
			limitations: [...securityResult.limitations, mixedContent.evidence],
		};
		report.summary.securityObservations = securityResult.observations.length + corsObservations.length;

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

		// Phase 10 B (§14): reproduction steps from captured facts only —
		// absent facts render 'not recorded', nothing is fabricated.
		report.reproSteps = candidates.map(candidate => buildReproSteps(candidate, {
			...correlationContext,
			pageUrl: report.pageUrl,
		}));

		// Phase 10 A (§15): finalize the monitoring-session record from the
		// real report outcome (skipped/failed cycles never report completed).
		const correlationForRecord = new Map();
		for (const correlation of report.correlations) {
			if (correlation.url) correlationForRecord.set(correlation.url, correlation);
		}
		for (const candidate of candidates) {
			const correlation = correlationForRecord.get(candidate.evidence?.url);
			if (correlation) candidate.confidence = correlation.confidence;
		}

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
						requestLifecycle: record.requestLifecycle ?? null,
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
		report.monitoringSession = finalizeMonitoringSessionRecord(monitoringSession, report);
		return finalize();
	} catch (error) {
		report.status = RUNTIME_STATUS.FAILED;
		report.reasons.push(`Runtime diagnostics failed: ${String(error?.message).split('\n')[0].slice(0, 200)}`);
		logger.warn('runtime-diagnostics-failed', { runId });
		report.monitoringSession = finalizeMonitoringSessionRecord(monitoringSession, report);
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
