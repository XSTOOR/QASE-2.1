/**
 * Phase 10N · #24358 — Issue classification engine.
 *
 * Maps the monitor analyses from the execution engine (runtime records,
 * WebSocket findings, streaming findings, API validation findings,
 * resource-size findings, vitals observations) to the spec §12 issue
 * vocabulary and builds the full spec §12 issue record — masked metadata
 * only. Severity is impact-based: Critical ONLY when essential functionality
 * is verifiably prevented. Intentional 401/403 (auth-gated) and expected
 * rejections never auto-Critical; cancelled/aborted requests are never
 * defects without additional evidence.
 */

import { createHash } from 'node:crypto';

/** Spec §12 category vocabulary — the issue-class mapping is total. */
export const ISSUE_CATEGORIES = [
	'failed-http-request',
	'http-4xx-response',
	'http-5xx-response',
	'network-connection-failure',
	'request-timeout',
	'javascript-resource-failure',
	'css-resource-failure',
	'image-resource-failure',
	'font-resource-failure',
	'console-error',
	'uncaught-js-exception',
	'unhandled-promise-rejection',
	'cors-failure',
	'mixed-content',
	'websocket-connection-failure',
	'streaming-failure',
	'api-response-failure',
	'api-performance-issue',
	'slow-resource-loading',
	'duplicate-network-request',
	'browser-runtime-failure',
	'page-crash',
	'media-resource-failure',
];

export const ISSUE_CATEGORY_LABELS = {
	'failed-http-request': 'Failed HTTP Request',
	'http-4xx-response': 'HTTP 4xx Response',
	'http-5xx-response': 'HTTP 5xx Response',
	'network-connection-failure': 'Network Connection Failure',
	'request-timeout': 'Request Timeout',
	'javascript-resource-failure': 'JavaScript Resource Failure',
	'css-resource-failure': 'CSS Resource Failure',
	'image-resource-failure': 'Image Resource Failure',
	'font-resource-failure': 'Font Resource Failure',
	'console-error': 'Console Error',
	'uncaught-js-exception': 'Uncaught JS Exception',
	'unhandled-promise-rejection': 'Unhandled Promise Rejection',
	'cors-failure': 'CORS Failure',
	'mixed-content': 'Mixed Content',
	'websocket-connection-failure': 'WebSocket Connection Failure',
	'streaming-failure': 'Streaming Failure',
	'api-response-failure': 'API Response Failure',
	'api-performance-issue': 'API Performance Issue',
	'slow-resource-loading': 'Slow Resource Loading',
	'duplicate-network-request': 'Duplicate Network Request',
	'browser-runtime-failure': 'Browser Runtime Failure',
	'page-crash': 'Page Crash',
	'media-resource-failure': 'Media Resource Failure',
};

/** Resource type → resource-failure category. #24928: the 23rd family —
 *  media (audio/video), manifest, favicon, workers and eventsource map to
 *  the media-resource-failure category (the missing 23rd of the prompt's
 *  23 categories). Unknown types still fall through to the generic
 *  failed-http-request bucket — never invented categories. */
const RESOURCE_CATEGORY_BY_TYPE = {
	script: 'javascript-resource-failure',
	stylesheet: 'css-resource-failure',
	image: 'image-resource-failure',
	font: 'font-resource-failure',
	media: 'media-resource-failure',
	manifest: 'media-resource-failure',
	favicon: 'media-resource-failure',
	worker: 'media-resource-failure',
	'shared-worker': 'media-resource-failure',
	serviceworker: 'media-resource-failure',
	eventsource: 'media-resource-failure',
};

/** Failure text → class hints (browser-observable only, never internals).
 *  Covers both sentence forms ("Request timed out") and Chromium error
 *  codes (net::ERR_NAME_NOT_RESOLVED, net::ERR_CONNECTION_REFUSED, …). */
function classifyFailureText(failure = '') {
	const text = String(failure ?? '').toLowerCase();
	if (/timeout|timed[ _-]?out/.test(text)) return 'request-timeout';
	if (/dns|name[ _-]?not[ _-]?resolved/.test(text)) return 'network-connection-failure';
	if (/connection[ _-]?(refused|reset|unreachable|failed)|network[ _-]?changed|address unreachable/.test(text)) return 'network-connection-failure';
	if (/tls|ssl|certificate|cert_/.test(text)) return 'network-connection-failure';
	return null;
}

/** Map a runtime record (REAL pipeline shapes — server/runtime/collector.js,
 *  engine.js, inPageCollector.js kind strings) to a category + severity hint.
 *  Kinds produced by the pipeline:
 *    console-error, console-warning, runtime-exception, unhandled-rejection,
 *    request-failed, aborted-request, response-failure, slow-response,
 *    navigation-failure, mixed-content (security channel),
 *    cors-observation (security channel, possible-not-confirmed). */
export function classifyRuntimeRecord(record) {
	if (!record || typeof record !== 'object') return null;
	const kind = record.kind ?? record.class;
	const status = record.status ?? null;
	// Failure text: request-failed carries `failure`; navigation-failure
	// carries `text`; fetch instrumentation carries `message`.
	const failure = record.failure ?? record.text ?? record.message ?? record.failureText ?? null;
	const resourceType = record.resourceType ?? null;
	const aborted = record.aborted === true
		|| kind === 'aborted-request'
		|| /abort|cancelled|canceled/i.test(String(failure ?? ''));

	// Cancelled/aborted requests are never defects without evidence.
	if (aborted) return { category: null, reason: 'intentionally cancelled — not a failure', informational: true };

	switch (kind) {
		case 'console-error': {
			// Browsers log a console error for every 4xx/5xx response
			// ("Failed to load resource: ...401"). When the text names an
			// auth-gated status, that echo is informational — the response
			// classification above already decided the status outcome.
			if (/\b(401|403)\b/.test(String(failure ?? ''))) {
				return { category: null, reason: 'console echo of an auth-gated 401/403 — the response classification owns the verdict', informational: true };
			}
			return { category: 'console-error', severity: 'low' };
		}
		case 'console-warning': return { category: null, reason: 'console warning — informational, not an issue', informational: true };
		case 'runtime-exception': return { category: 'uncaught-js-exception', severity: record.errorType === 'TypeError' ? 'medium' : 'low' };
		case 'unhandled-rejection': return { category: 'unhandled-promise-rejection', severity: 'low' };
		case 'handled-rejection': return { category: null, reason: 'handled promise rejection — the app recovered, not an issue', informational: true };
		case 'aborted-request': return { category: null, reason: 'intentionally cancelled — not a failure', informational: true };
		case 'request-failed': {
			if (failure) {
				const mapped = classifyFailureText(failure);
				if (mapped) return { category: mapped, severity: 'medium' };
			}
			if (resourceType && RESOURCE_CATEGORY_BY_TYPE[resourceType]) return { category: RESOURCE_CATEGORY_BY_TYPE[resourceType], severity: 'medium' };
			return { category: 'failed-http-request', severity: 'medium' };
		}
		case 'response-failure': {
			if (status !== null && status >= 500) return { category: 'http-5xx-response', severity: status >= 503 ? 'high' : 'medium' };
			if (status !== null && status >= 400) {
				if (status === 401 || status === 403) return { category: null, reason: `intentional ${status} — auth-gated, not an auto-defect`, informational: true };
				return { category: 'http-4xx-response', severity: status === 404 ? 'low' : 'medium' };
			}
			if (failure) {
				const mapped = classifyFailureText(failure);
				if (mapped) return { category: mapped, severity: 'medium' };
			}
			return { category: 'failed-http-request', severity: 'medium' };
		}
		case 'navigation-failure': {
			if (failure) {
				const mapped = classifyFailureText(failure);
				if (mapped) return { category: mapped, severity: 'medium' };
			}
			return { category: 'network-connection-failure', severity: 'high' };
		}
		case 'slow-response': return { category: null, reason: 'slow response — classified by the slow-API layer as a performance band, not a runtime defect', informational: true };
		case 'mixed-content': return { category: 'mixed-content', severity: record.state === 'blocked' ? 'medium' : 'low' };
		case 'cors-observation': return { category: 'cors-failure', severity: 'medium', possible: true };
		// Legacy/synthetic shapes kept for backwards compatibility.
		case 'response': {
			if (status !== null && status >= 500) return { category: 'http-5xx-response', severity: status >= 503 ? 'high' : 'medium' };
			if (status !== null && status >= 400) {
				if (status === 401 || status === 403) return { category: null, reason: `intentional ${status} — auth-gated, not an auto-defect`, informational: true };
				return { category: 'http-4xx-response', severity: status === 404 ? 'low' : 'medium' };
			}
			return null;
		}
		case 'failedRequest': {
			if (failure) {
				const mapped = classifyFailureText(failure);
				if (mapped) return { category: mapped, severity: 'medium' };
			}
			if (resourceType && RESOURCE_CATEGORY_BY_TYPE[resourceType]) return { category: RESOURCE_CATEGORY_BY_TYPE[resourceType], severity: 'medium' };
			return { category: 'failed-http-request', severity: 'medium' };
		}
		case 'console': return { category: 'console-error', severity: 'low' };
		case 'pageError':
		case 'runtime': return { category: 'uncaught-js-exception', severity: record.errorType === 'TypeError' ? 'medium' : 'low' };
		case 'rejection': return { category: 'unhandled-promise-rejection', severity: 'low' };
		default: {
			// Security observations carry `class` from securityClasses.js.
			const classValue = String(record.class ?? '');
			if (classValue === 'mixed-content') return { category: 'mixed-content', severity: record.state === 'blocked' ? 'medium' : 'low' };
			if (classValue === 'cors-observation') return { category: 'cors-failure', severity: 'medium', possible: true };
			if (record.violationType) {
				const v = String(record.violationType);
				if (/mixed-content/i.test(v)) return { category: 'mixed-content', severity: record.blocked ? 'low' : 'medium' };
				if (/csp/i.test(v)) return { category: null, reason: 'CSP violation — classified by the Phase 9 layer', informational: true };
			}
			if (failure) {
				const mapped = classifyFailureText(failure);
				if (mapped) return { category: mapped, severity: 'medium' };
			}
			if (status >= 500) return { category: 'http-5xx-response', severity: 'medium' };
			if (status >= 400) {
				if (status === 401 || status === 403) return { category: null, reason: `intentional ${status} — auth-gated`, informational: true };
				return { category: 'http-4xx-response', severity: 'medium' };
			}
			return null;
		}
	}
}

/**
 * Impact-based severity. Critical is reserved for verifiably prevented
 * essential functionality (page crash, blocked navigation on the primary
 * flow). A 5xx alone is NEVER Critical.
 */
export function severityOf({ category, status, active, pageCrash, primaryFlowBlocked } = {}) {
	if (pageCrash === true || category === 'page-crash') return 'critical';
	if (category === 'mixed-content' && active) return 'high';
	if (primaryFlowBlocked === true && ['failed-http-request', 'request-timeout', 'network-connection-failure', 'http-5xx-response'].includes(category)) return 'critical';
	if (category === 'http-5xx-response') return status >= 503 ? 'high' : 'medium';
	if (category === 'websocket-connection-failure') return 'high';
	if (category === 'api-response-failure') return status >= 500 ? 'high' : 'medium';
	if (category === 'cors-failure') return 'medium';
	if (['failed-http-request', 'network-connection-failure', 'request-timeout'].includes(category)) return 'medium';
	if (['javascript-resource-failure', 'css-resource-failure', 'image-resource-failure', 'font-resource-failure', 'media-resource-failure'].includes(category)) return 'medium';
	if (['console-error', 'uncaught-js-exception', 'unhandled-promise-rejection'].includes(category)) return 'low';
	if (['api-performance-issue', 'slow-resource-loading', 'duplicate-network-request'].includes(category)) return 'low';
	if (category === 'streaming-failure') return 'medium';
	return 'medium';
}

/** Issue fingerprint — same underlying failure merges, never repeated. */
export function issueFingerprint({ category, url, method, status, source, line, evidenceKey }) {
	const key = [category, url, method, status, source, line, evidenceKey].map(v => String(v ?? '').toLowerCase()).join('|');
	return createHash('sha256').update(key).digest('hex').slice(0, 24);
}

const maskable = (value, max = 2000) => String(value ?? '').trim().slice(0, max);

/**
 * Build the spec §12 issue record from a classification + context.
 * All URLs/headers must already be masked upstream (QA policy / collector);
 * this function never unmasks, and it caps every free-text field.
 */
export function buildIssueRecord({ classification, context = {}, occurrenceCount = 1 }) {
	const category = classification.category;
	if (!ISSUE_CATEGORIES.includes(category)) return null;
	const severity = classification.severity ?? severityOf({ category, status: context.status });
	return {
		id: `nr-${issueFingerprint({ category, url: context.url, method: context.method, status: context.status, source: context.source, line: context.line, evidenceKey: classification.evidenceKey })}`,
		category,
		title: `${ISSUE_CATEGORY_LABELS[category] ?? category}: ${maskable(context.title ?? context.url ?? 'unknown target', 180)}`,
		description: maskable(classification.description ?? classification.reason ?? `${ISSUE_CATEGORY_LABELS[category]} detected during the Network & Runtime validation cycle.`, 2000),
		browser: {
			name: maskable(context.browserName ?? 'Microsoft Edge', 120),
			version: maskable(context.browserVersion, 60),
		},
		pageUrl: maskable(context.pageUrl, 2000) || undefined,
		requestUrl: maskable(context.url, 2000) || undefined,
		method: maskable(context.method, 10) || undefined,
		status: Number.isFinite(context.status) ? context.status : undefined,
		resourceType: maskable(context.resourceType, 40) || undefined,
		failureReason: maskable(context.failure, 300) || undefined,
		runtimeErrorType: maskable(context.errorType, 80) || undefined,
		source: maskable(context.source, 2000) || undefined,
		line: Number.isFinite(context.line) ? context.line : undefined,
		relatedRequestId: maskable(context.requestId, 100) || undefined,
		relatedInteractionId: maskable(context.interactionId, 100) || undefined,
		// #24924: correlation outcome — related DOM finding ids (linked, not
		// duplicated) plus the correlation label (verified/probable). Never
		// invents links: absent evidence stays absent.
		relatedFindings: Array.isArray(context.relatedFindings) && context.relatedFindings.length
			? context.relatedFindings.slice(0, 10).map(link => ({
				findingId: maskable(link.findingId, 100),
				category: maskable(link.category, 40) || undefined,
				title: maskable(link.title, 180) || undefined,
				relationship: link.relationship === 'verified' ? 'verified' : 'probable',
			}))
			: undefined,
		correlation: context.correlationLabel ? maskable(context.correlationLabel, 40) : undefined,
		detectedAt: new Date(context.detectedAt ?? recordTsOf(context) ?? Date.now()).toISOString(),
		executionDurationMs: Number.isFinite(context.durationMs) ? Math.round(context.durationMs) : undefined,
		severity,
		expected: maskable(context.expected, 800) || 'The request completes without a browser-observable failure.',
		actual: maskable(context.actual ?? classification.reason ?? failureText(context), 2000) || undefined,
		screenshotRef: context.screenshotRef ?? undefined, // artifact id when captured, honest absence otherwise
		remediation: maskable(classification.remediation ?? defaultRemediation(category), 1500) || undefined,
		occurrences: occurrenceCount,
		fingerprint: issueFingerprint({ category, url: context.url, method: context.method, status: context.status, source: context.source, line: context.line, evidenceKey: classification.evidenceKey }),
	};
}

function failureText(context) {
	if (context.failure) return String(context.failure);
	if (Number.isFinite(context.status)) return `HTTP ${context.status}`;
	return undefined;
}

/** Detection timestamp: the RECORD's ts when present (detection time),
 *  not the classification time. */
function recordTsOf(context) {
	return Number.isFinite(context.ts) ? context.ts : (Number.isFinite(context.detectedTs) ? context.detectedTs : undefined);
}

function defaultRemediation(category) {
	switch (category) {
		case 'http-5xx-response': return 'Investigate the server error on the affected endpoint; a 5xx is a server-side failure, never a client fix.';
		case 'http-4xx-response': return 'Verify the request URL, method and authentication state that produced the 4xx.';
		case 'request-timeout': return 'Check server latency and the request timeout configuration for the affected endpoint.';
		case 'network-connection-failure': return 'Verify DNS, connectivity and TLS for the affected origin.';
		case 'mixed-content': return 'Serve the affected resource over HTTPS (active mixed content blocks execution).';
		case 'cors-failure': return 'Add the required CORS response headers on the affected origin (browser-observable failure).';
		case 'websocket-connection-failure': return 'Verify the WebSocket endpoint accepts the upgrade and stays connected.';
		case 'streaming-failure': return 'Verify the SSE/streaming endpoint health and termination behavior.';
		case 'api-response-failure': return 'Align the endpoint response with the configured API expectation (status, content type, schema).';
		case 'uncaught-js-exception': return 'Fix the uncaught exception at the reported source location.';
		case 'unhandled-promise-rejection': return 'Add rejection handling for the reported promise.';
		case 'console-error': return 'Address the console error at the reported source.';
		case 'duplicate-network-request': return 'Cache or deduplicate the repeated download of the same resource.';
		case 'slow-resource-loading': return 'Optimize or reduce the resource load time above the configured threshold.';
		case 'media-resource-failure': return 'Verify the media/manifest/favicon/worker resource loads (a broken video, audio track, app manifest, favicon or worker script degrades the page without failing navigation).';
		default: return 'Investigate the affected request or runtime event in the evidence panel.';
	}
}

/**
 * Classify a full execution report's analyses into issue records, merging
 * duplicates by fingerprint (occurrence counts), in canonical category order.
 * Consumes the REAL pipeline shapes: report.records (collector/engine kinds),
 * report.security.observations (securityClasses output), and the #24355-#24357
 * monitor analyses.
 */
export function classifyIssues(report = {}) {
	const built = [];

	// #24924: correlation lookup — URL → { interactionId, label } from the
	// runtime engine's correlation pass (interactions with failed responses
	// carry selector + interaction evidence). Labels are verified/probable
	// per the runtime confidence rules; temporal proximity never yields a
	// confirmed causation.
	const correlationsByUrl = new Map();
	for (const correlation of report.correlations ?? []) {
		if (!correlation?.url) continue;
		const label = correlation.confidence === 'high' ? 'verified' : 'probable';
		const entry = correlationsByUrl.get(correlation.url) ?? { label: null, interactionId: null, kinds: [] };
		if (correlation.confidence === 'high') entry.label = 'verified';
		else if (!entry.label) entry.label = 'probable';
		if (correlation.interactionId) entry.interactionId = correlation.interactionId;
		if (correlation.selector && !entry.interactionId) entry.selector = correlation.selector;
		entry.kinds.push(correlation.kind);
		correlationsByUrl.set(correlation.url, entry);
	}
	// #24924: DOM-finding links keyed by URL for issue lookup.
	const findingLinksByUrl = new Map();
	for (const link of report.relatedFindings ?? []) {
		if (!link?.url) continue;
		const list = findingLinksByUrl.get(link.url) ?? [];
		list.push(link);
		findingLinksByUrl.set(link.url, list);
	}

	// 1. Runtime records (Phase 9 pipeline kinds — see classifyRuntimeRecord).
	for (const record of report.records ?? []) {
		const classification = classifyRuntimeRecord(record);
		if (!classification || classification.category === null) continue; // intentional/informational → no issue
		const correlation = correlationsByUrl.get(record.url);
		const findingLinks = findingLinksByUrl.get(record.url) ?? [];
		built.push(buildIssueRecord({
			classification,
			occurrenceCount: Number.isFinite(record.count) ? record.count : 1,
			context: {
				url: record.url, method: record.method, status: record.status, resourceType: record.resourceType,
				failure: record.failure ?? record.text, errorType: record.errorType, source: record.source ?? record.location?.source,
				line: record.line ?? record.location?.line, requestId: record.id, pageUrl: record.pageUrl ?? report.pageUrl,
				browserName: report.engine?.browserName ?? 'Microsoft Edge', browserVersion: report.engine?.browserVersion,
				expected: record.expected, actual: record.actual ?? record.message, durationMs: record.durationMs, ts: record.ts,
				// #24924: correlation context → related interaction id, label,
				// and DOM-finding links (linked findings, never duplicates).
				interactionId: correlation?.interactionId ?? correlation?.selector ?? undefined,
				correlationLabel: correlation?.label ?? undefined,
				relatedFindings: findingLinks.length ? findingLinks : undefined,
			},
		}));
	}

	// 2. Security observations (mixed content + CORS from the Phase 9 layer).
	for (const observation of report.security?.observations ?? []) {
		const classification = classifyRuntimeRecord(observation);
		if (!classification || classification.category === null) continue;
		built.push(buildIssueRecord({
			classification,
			context: {
				url: observation.url, pageUrl: report.pageUrl,
				browserName: report.engine?.browserName ?? 'Microsoft Edge', browserVersion: report.engine?.browserVersion,
				actual: observation.evidence, ts: observation.ts,
			},
		}));
	}

	// 2. WebSocket findings (#24356 shapes).
	for (const finding of report.websockets?.findings ?? []) {
		built.push(buildIssueRecord({
			classification: { category: 'websocket-connection-failure', severity: finding.severity, evidenceKey: 'ws' },
			context: { url: finding.evidence?.url, pageUrl: report.pageUrl, browserName: report.engine?.browserName, browserVersion: report.engine?.browserVersion, actual: finding.message },
		}));
	}

	// 3. Streaming findings.
	for (const finding of report.streaming?.findings ?? []) {
		built.push(buildIssueRecord({
			classification: { category: 'streaming-failure', severity: finding.severity, evidenceKey: 'sse' },
			context: { url: finding.evidence?.url, status: finding.evidence?.status, pageUrl: report.pageUrl, browserName: report.engine?.browserName, browserVersion: report.engine?.browserVersion, actual: finding.message },
		}));
	}

	// 4. API validation findings (#24357 shapes) — also API Performance for
	// duration-band shape (kind 'api-performance-issue').
	for (const finding of report.apiValidation?.findings ?? []) {
		const category = finding.kind === 'api-performance-issue' ? 'api-performance-issue' : 'api-response-failure';
		built.push(buildIssueRecord({
			classification: { category, severity: finding.severity, evidenceKey: `api:${finding.evidence?.field ?? finding.evidence?.status ?? ''}` },
			context: { url: finding.evidence?.urlPath, status: finding.evidence?.status, pageUrl: report.pageUrl, browserName: report.engine?.browserName, browserVersion: report.engine?.browserVersion, actual: finding.message, durationMs: finding.evidence?.durationMs },
		}));
	}

	// 4b. UCB-10 (#24469) derived-baseline findings — malformed JSON on an
	// observed application/json endpoint (no explicit expectations configured).
	// Same category/severity mapping as explicit expectation failures.
	for (const finding of report.apiDerived ?? []) {
		if (finding?.kind !== 'api-response-failure') continue;
		built.push(buildIssueRecord({
			classification: { category: 'api-response-failure', severity: finding.severity ?? 'high', description: finding.message, evidenceKey: `derived:${finding.evidence?.urlPath ?? ''}` },
			context: { url: finding.evidence?.urlPath, status: finding.evidence?.status, pageUrl: report.pageUrl, browserName: report.engine?.browserName, browserVersion: report.engine?.browserVersion, actual: finding.message },
		}));
	}

	// 5. Resource-size findings (#24355 shapes) — slow → API/perf issue class,
	// duplicates → duplicate request; cache-hit is informational.
	for (const finding of report.resourceSizes?.findings ?? []) {
		const category = finding.category === 'slow-resource' ? 'slow-resource-loading' : finding.category === 'duplicate-download' ? 'duplicate-network-request' : null;
		if (!category) continue;
		built.push(buildIssueRecord({
			classification: { category, severity: 'low', evidenceKey: finding.category },
			context: { url: finding.evidence?.url, pageUrl: report.pageUrl, browserName: report.engine?.browserName, browserVersion: report.engine?.browserVersion, actual: finding.message, durationMs: finding.evidence?.durationMs },
		}));
	}

	// Merge duplicates by fingerprint — occurrences accumulate.
	const merged = new Map();
	for (const issue of built.filter(Boolean)) {
		const existing = merged.get(issue.fingerprint);
		if (existing) { existing.occurrences++; continue; }
		merged.set(issue.fingerprint, issue);
	}

	// Canonical category order, then severity.
	const order = new Map(ISSUE_CATEGORIES.map((c, i) => [c, i]));
	const severityOrder = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
	return [...merged.values()].sort((a, b) => (order.get(a.category) ?? 99) - (order.get(b.category) ?? 99) || (severityOrder[a.severity] ?? 9) - (severityOrder[b.severity] ?? 9));
}
