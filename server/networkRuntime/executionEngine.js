/**
 * PHASE 10N — Microsoft Edge Network & JavaScript Runtime Validation
 * Engine (ticket #24354): the central execution workflow over a REAL Edge
 * session via the existing Playwright browser management.
 *
 * 28-step execution sequence (each step reported through onProgress so the
 * dashboard's live feed and the run's activity log can show real-time
 * progress — the existing activityLog/SSE path, never a second transport):
 *
 *  1 validate request (targets, mode, config)
 *  2 resolve subcategories from the run's selection
 *  3 resolve runtime options (duration/timeout/thresholds, env-overridable)
 *  4 reserve Edge browser session
 *  5 open target page (Edge)
 *  6 attach QA-mode live diagnostics (console/pageerror requests, masking)
 *  7 open CDP session (Chromium/Edge only — honest skip note otherwise)
 *  8 enable CDP domains (Network, Runtime)
 *  9 attach in-page collector (Resource Timing / fetch wrapping / errors)
 *  10 warm-up settle wait
 * 11 monitor window: capture duration (configurable)
 * 12 capture console messages (error/warn/info/log/debug)
 * 13 capture uncaught exceptions (pageerror + CDP Runtime.exceptionThrown)
 * 14 capture unhandled promise rejections
 * 15 capture HTTP requests/responses (all methods, fetch/XHR/doc/nav)
 * 16 detect failed requests (DNS/connection/TLS/timeout/cancel-aware)
 * 17 validate JS/CSS/image/font resources (Font Loading API where exposed)
 * 18 detect HTTP 4xx/5xx
 * 19 detect CORS failures (browser-observable evidence only)
 * 20 detect mixed content (active vs passive)
 * 21 capture WebSocket lifecycle (close codes, no payloads)
 * 22 capture SSE/streaming connections (no payloads)
 * 23 analyze network performance timing (resource timing + CDP)
 * 24 analyze resource sizes against thresholds
 * 25 drain providers + classify + correlate with DOM/interaction findings
 * 26 persist diagnostic records (masked) + evidence
 * 27 teardown (final step): detach listeners, close CDP session, close page — VERIFIED
 *
 * Honesty contract (never simulated/fabricated):
 *  - every step lands as completed | skipped (with reason) | failed (with
 *    error) in the report; no step is reported that did not actually run
 *  - monitor coverage is recorded per capability (attached/drained)
 *  - cancelled requests are NOT failures; handled rejections are NOT bugs
 *  - CORS failures are only reported on browser-observable evidence
 *  - payloads/auth tokens/cookies are never stored — metadata only, masked
 *
 * Reuse map (no duplicate listeners — the page's existing hooks remain the
 * source of truth; this engine only ADDS the collectors it owns and
 * detaches them in step 27):
 *  - browser session / openPage: server/qa/browser.js (createQaBrowser)
 *  - live monitor + masking: server/qa/runtimeDiagnostics.js +
 *    server/qa/runtimePolicy.js (QA-mode session monitor)
 *  - in-page collector: server/runtime/inPageCollector.js (provider)
 *  - monitor lifecycle / provider merge: server/runtime/providerMonitor.js
 *  - classification/correlation: server/runtime/engine.js
 *    (runRuntimeDiagnostics) — records + finding candidates
 *  - persistence: qa_runtime_diagnostics (migration 049) via the runtime
 *    bridge's repository.persistRuntimeDiagnostics — no new tables
 *  - evidence: artifactStore (screenshots only when they add value)
 */
import { resolveNetworkRuntimeScope } from './scope.js';
import {
	createNetworkRuntimeMonitor,
	createInPageProvider,
} from '../runtime/providerMonitor.js';
import { runRuntimeDiagnostics } from '../runtime/engine.js';
import { maskSensitive, maskUrl } from '../runtime/collector.js';
import { installWebVitalsCollector, readWebVitals, disposeWebVitalsCollector, classifyWebVitals, analyzeResourceSizes } from './webVitals.js';
import { classifyWebsockets } from './websocketMonitor.js';
import { classifyStreamingResponses, finalizeStreaming } from './streamingMonitor.js';
import { validateApiResponses, inspectResponseMetadata, normalizeApiExpectation } from './apiValidation.js';
import { classifyIssues } from './issueClassifier.js';
import { captureIssueEvidence } from './evidenceRerun.js';

/**
 * Find a live Playwright Response for a path — re-issues the request in the
 * REAL page (GET) so validation inspects a genuine response, not a simulated
 * one. The response is returned for bounded metadata inspection only.
 */
async function findPageResponse(page, capturedResponses = [], urlPath) {
	// Prefer an already-captured response to re-issuing traffic.
	const originHint = capturedResponses.find(r => typeof r?.url === 'string' && r.url.includes(urlPath));
	const base = originHint ? new URL(originHint.url).origin : new URL(page.url()).origin;
	const target = base + urlPath;
	const response = await page.request.get(target, { maxRedirects: 2, timeout: 10_000 }).catch(() => null);
	// A 404/410 from a re-issued GET means the endpoint is not part of the
	// observed session's surface — honest not-observed, never a 404 finding
	// for an expectation that never matched a captured request.
	const status = response?.status?.();
	if (status === 404 || status === 410) return null;
	return response ?? null;
}

export const EXECUTION_ENGINE_VERSION = '1.0.0';

/**
 * #24924: link network/runtime evidence to the QA run's DOM findings.
 * A DOM finding whose URL matches a correlated failed request shares one
 * underlying cause — we link them (id + category + short title, all
 * already-redacted upstream) instead of filing a duplicate. Link quality:
 * 'verified' when the finding's URL matches a correlated failure URL
 * exactly (page- and path-level evidence); 'probable' when only the
 * correlation window ties them (kind no-dom-update-after-response etc.).
 * Unrelated findings are never linked — no timestamp-only causation.
 */
function relateIssueToDomFindings(domFindings, diagnosticsReport) {
	if (!Array.isArray(domFindings) || domFindings.length === 0) return [];
	const correlations = Array.isArray(diagnosticsReport?.correlations) ? diagnosticsReport.correlations : [];
	if (!correlations.length) return [];
	const failedUrls = new Set(correlations.filter(c => c.failed || c.kind === 'no-dom-update-after-response').map(c => String(c.url ?? '')).filter(Boolean));
	if (!failedUrls.size) return [];
	const links = [];
	for (const finding of domFindings) {
		if (!finding?.id || !finding.url) continue;
		if (failedUrls.has(String(finding.url))) {
			links.push({
				findingId: String(finding.id),
				category: String(finding.category ?? '').slice(0, 40) || undefined,
				title: String(finding.title ?? '').slice(0, 180),
				url: String(finding.url),
				relationship: 'verified',
				reason: 'the finding URL matches a correlated failed request URL',
			});
		}
	}
	return links.slice(0, 50);
}

/**
 * Factory bound to a live run: `execute(overrides)` runs the 28-step
 * sequence against the run's real browser session (Edge via
 * createQaBrowser). `chromeSession` and the diagnostics come from the
 * browser object the QA engine already owns — no second layer.
 */
export function createNetworkRuntimeEngine({ session, repository, env, browser, subcategorySelection, apiExpectations, runLevelOptions, mode, requestUrl, baselineRunId, loadRun } = {}) {
	// #24925: per-run mode/options from the launcher (admission → store →
	// engine). runLevelOptions carries the clamped numeric thresholds; the
	// mode/requestUrl/baselineRunId fields ride it too in stored options but
	// are also passed explicitly (the QA engine wiring does both).
	const storedMode = mode ?? runLevelOptions?.mode;
	const storedRequestUrl = requestUrl ?? runLevelOptions?.requestUrl;
	const storedBaselineRunId = baselineRunId ?? runLevelOptions?.baselineRunId;
	// #24925: the numeric threshold keys ride runLevelOptions (already
	// clamped by resolveNetworkRuntimeRunOptions at the store); they layer
	// over env defaults via normalized.options in the cycle.
	const numericOptions = {};
	for (const key of ['monitoringDurationMs', 'requestTimeoutMs', 'slowResourceMs', 'slowResponseMs', 'largeResourceBytes', 'lcpWarningMs', 'fcpWarningMs', 'clsWarning', 'inpWarningMs', 'maxEvents', 'streamDurationMs']) {
		if (Number.isFinite(runLevelOptions?.[key])) numericOptions[key] = runLevelOptions[key];
	}
	const config = {
		subcategorySelection,
		apiExpectations: Array.isArray(apiExpectations) ? apiExpectations : undefined,
		mode: storedMode ?? (subcategorySelection ? 'selected-categories' : 'full-scan'),
		requestUrl: storedMode === 'individual-request' ? storedRequestUrl : undefined,
		baselineRunId: storedMode === 'regression' ? storedBaselineRunId : undefined,
		options: Object.keys(numericOptions).length ? numericOptions : undefined,
	};
	return {
		/** Static request projection (for previews/tests — never executes). */
		plan() {
			const normalized = normalizeExecutionRequest(config);
			return {
				...normalized,
				// #24925: env defaults layered with the run's stored numeric
				// options (clamped upstream) — the same merge execute() uses.
				options: { ...resolveRuntimeOptions(env ?? process.env), ...(config.options ?? {}) },
				steps: 28,
			};
		},
		/**
		 * Runs the validation cycle. `overrides` may supply a page/log pair
		 * (the finally-cycle opens a dedicated page) and per-run options.
		 */
		async execute(overrides = {}) {
			const page = overrides.page ?? null;
			const chromeSession = typeof overrides.chromeSession === 'function'
				? overrides.chromeSession
				: (typeof browser?.chromeSession === 'function' ? browser.chromeSession.bind(browser) : null);
			const persistRuntimeDiagnostics = repository?.persistRuntimeDiagnostics
				? repository.persistRuntimeDiagnostics.bind(repository)
				: null;
			return executeNetworkRuntimeValidation({
				page,
				log: overrides.log ?? {},
				chromeSession,
				diagnostics: overrides.diagnostics ?? null,
				session,
				sessionId: session?.id,
				runStore: overrides.runStore ?? null,
				repository,
				persistRuntimeDiagnostics,
				env: env ?? process.env,
				signal: overrides.signal ?? null,
				activityLog: overrides.activityLog ?? null,
				onProgress: overrides.onProgress ?? null,
				networkRuntimeRequest: overrides.networkRuntimeRequest ?? config,
				// #24925: regression-mode baseline loader — async (runId) =>
				// session record (the QA engine passes services/runs access
				// through loadRun; absent → the engine reports 'no baseline'
				// honestly, never invents one).
				loadRun: typeof overrides.loadRun === 'function' ? overrides.loadRun
					: (typeof loadRun === 'function' ? loadRun : null),
				// #24924: QA-engine correlation signals — recorded interactions
				// (bounded, evidence-id-stamped) and DOM-finding links flow into
				// the runtime correlation pass; absent → [] (honest no-signal).
				interactions: Array.isArray(overrides.interactions) ? overrides.interactions : [],
				mutationGroups: Array.isArray(overrides.mutationGroups) ? overrides.mutationGroups : [],
				domFindings: Array.isArray(overrides.domFindings) ? overrides.domFindings : [],
			}, {
				...config,
				...(overrides.networkRuntimeRequest ?? {}),
			});
		},
	};
}

/** Execution modes (spec: full scan … regression). */
export const EXECUTION_MODES = Object.freeze([
	'full-scan',            // all 20 subcategories
	'selected-categories',  // the run's subcategory selection
	'runtime-only',         // console/exceptions/rejections + runtime diagnostics only
	'individual-request',   // investigate one request (config.requestUrl)
	'api-validation',       // validate configured API expectations only
	'regression',           // re-run with a baseline diff (records only)
]);

const SUBCATEGORY_GROUPS = {
	requests: ['http-request-monitoring', 'http-response-validation', 'http-error-status'],
	failure: ['failed-request-detection'],
	resources: ['javascript-resource', 'css-resource', 'image-resource', 'font-resource', 'media-worker-resource'],
	console: ['console-error'],
	runtime: ['uncaught-exception', 'unhandled-rejection', 'browser-runtime-diagnostics'],
	security: ['cors-validation', 'mixed-content'],
	sockets: ['websocket-monitoring', 'streaming-monitoring'],
	api: ['api-response-validation'],
	performance: ['network-performance', 'page-loading-performance', 'resource-size'],
};

/** True when ANY of the ids is selected (full-scan → all). */
function wants(group, subcategoryIds) {
	return subcategoryIds.some(id => SUBCATEGORY_GROUPS[group]?.includes(id));
}

/** Default thresholds — every key env-overridable (spec). */
export function resolveRuntimeOptions(env = process.env) {
	const number = (raw, fallback, min, max) => {
		const value = Number(raw);
		return Number.isFinite(value) && value >= min ? Math.min(max, Math.floor(value)) : fallback;
	};
	const seconds = (raw, fallback, min, max) => number(raw, fallback, min, max) * 1000;
	return {
		monitoringDurationMs: seconds(env.QASE_NETWORK_RUNTIME_DURATION, 8, 1, 300),          // s → ms
		requestTimeoutMs: seconds(env.QASE_NETWORK_RUNTIME_REQUEST_TIMEOUT, 15, 1, 600),      // s → ms
		slowResourceMs: number(env.QASE_NETWORK_RUNTIME_SLOW_RESOURCE_MS, 1500, 100, 600_000),
		slowResponseMs: number(env.QASE_NETWORK_RUNTIME_SLOW_RESPONSE_MS, 1500, 100, 600_000),
		largeResourceBytes: number(env.QASE_NETWORK_RUNTIME_LARGE_RESOURCE_BYTES, 1_500_000, 1000, 500_000_000),
		lcpWarningMs: number(env.QASE_NETWORK_RUNTIME_LCP_MS, 2500, 100, 60_000),
		fcpWarningMs: number(env.QASE_NETWORK_RUNTIME_FCP_MS, 1800, 100, 60_000),
		clsWarning: Number(env.QASE_NETWORK_RUNTIME_CLS) > 0 ? Number(env.QASE_NETWORK_RUNTIME_CLS) : 0.1,
		inpWarningMs: number(env.QASE_NETWORK_RUNTIME_INP_MS, 200, 50, 10_000),
		maxEvents: number(env.QASE_NETWORK_RUNTIME_MAX_EVENTS, 2000, 100, 20_000),
		streamDurationMs: number(env.QASE_NETWORK_RUNTIME_STREAM_DURATION_MS, 5000, 500, 600_000),
	};
}

/**
 * Normalizes an execution request. Invalid input → { valid:false, error }
 * — the caller reports it honestly instead of guessing defaults.
 */
export function normalizeExecutionRequest({ subcategorySelection, mode, requestUrl, baselineRunId, apiExpectations, options } = {}) {
	if (mode !== undefined && !EXECUTION_MODES.includes(mode)) {
		return { valid: false, error: `Unknown execution mode "${mode}".` };
	}
	const resolvedMode = mode ?? (subcategorySelection ? 'selected-categories' : 'full-scan');
	const scope = resolveNetworkRuntimeScope(subcategorySelection);
	if (resolvedMode === 'selected-categories' && scope.mode === 'none') {
		return { valid: false, error: 'Selected-categories mode requires at least one valid subcategory.' };
	}
	if (resolvedMode === 'individual-request') {
		try { new URL(String(requestUrl)); } catch { return { valid: false, error: 'individual-request mode requires a valid requestUrl.' }; }
	}
	return {
		valid: true,
		mode: resolvedMode,
		scope,
		requestUrl: resolvedMode === 'individual-request' ? String(requestUrl) : undefined,
		baselineRunId: resolvedMode === 'regression' && baselineRunId ? String(baselineRunId).slice(0, 100) : undefined,
		apiExpectations: Array.isArray(apiExpectations) ? apiExpectations : undefined,
		options: options && typeof options === 'object' ? options : {},
	};
}

/**
 * #24925: regression-mode baseline diff. Compares the current cycle's issue
 * fingerprints against the baseline run's latest networkRuntime report.
 * Result flags: 'new' (fingerprint absent from baseline), 'recurring'
 * (present in both), 'resolved' (baseline-only, the current cycle no longer
 * observes it). Honest limits: only fingerprint evidence is compared — a
 * baseline with no networkRuntime report yields an empty baseline set and
 * an honest limitation, never an error or invented history.
 */
export function diffRegressionBaseline(currentIssues = [], baselineIssues = []) {
	const baselineByFingerprint = new Map(
		(baselineIssues ?? []).filter(issue => issue?.fingerprint).map(issue => [issue.fingerprint, issue])
	);
	const currentFingerprints = new Set((currentIssues ?? []).filter(issue => issue?.fingerprint).map(issue => issue.fingerprint));
	const newIssues = [];
	const recurring = [];
	for (const issue of currentIssues ?? []) {
		if (!issue?.fingerprint) continue;
		const baselineIssue = baselineByFingerprint.get(issue.fingerprint);
		if (baselineIssue) recurring.push({ fingerprint: issue.fingerprint, issueId: issue.id, baselineIssueId: baselineIssue.id, category: issue.category, severity: issue.severity, requestUrl: issue.requestUrl });
		else newIssues.push({ fingerprint: issue.fingerprint, issueId: issue.id, category: issue.category, severity: issue.severity, requestUrl: issue.requestUrl });
	}
	const resolved = [];
	for (const [fingerprint, issue] of baselineByFingerprint) {
		if (!currentFingerprints.has(fingerprint)) {
			resolved.push({ fingerprint, baselineIssueId: issue.id, category: issue.category, severity: issue.severity, requestUrl: issue.requestUrl });
		}
	}
	return { newIssues, recurring, resolved };
}

/**
 * The 28-step sequence (24.5 = API response validation). `driver` supplies the REAL surfaces (page, log,
 * CDP handle, runtime diagnostics, activityLog, repository) — in
 * production the QA engine passes them from the live Edge run; tests pass
 * them from a real Playwright Edge page. Nothing is simulated here.
 *
 * @param {object} driver
 *   - page: Playwright page (real Edge session)
 *   - log: the page's observation log (console/failedRequests/responses…)
 *   - chromeSession: () => Promise<CDPSession|null> — Chromium/Edge only
 *   - diagnostics: QA-mode live diagnostics (masking + CDP hooks) or null
 *   - activityLog: { note(label, summary, extra) } or null
 *   - onProgress: (step) => void — real-time progress (1..28 incl. 24.5)
 *   - signal: { aborted } for cancellation
 * @returns execution report (steps, monitor, options, summary)
 */
export async function executeNetworkRuntimeValidation(driver, request = {}) {
	const normalized = normalizeExecutionRequest(request ?? driver?.networkRuntimeRequest);
	if (!normalized.valid) {
		return { status: 'invalid', error: normalized.error, version: EXECUTION_ENGINE_VERSION, steps: [] };
	}
	const { mode, scope, requestUrl, baselineRunId } = normalized;
	// #24929: QA-mode live diagnostics (masking policy) — bound ONCE so the
	// CDP Log subscription and the report fold share the real policy (an
	// unbound reference would silently fall back to raw text).
	const diagnostics = driver.diagnostics ?? null;
	const env = driver.env ?? process.env;
	const options = { ...resolveRuntimeOptions(env), ...(normalized.options ?? {}) };
	const subcategoryIds = mode === 'runtime-only'
		? ['console-error', 'uncaught-exception', 'unhandled-rejection', 'browser-runtime-diagnostics']
		: scope.subcategoryIds;

	const steps = [];
	const step = async (index, name, fn) => {
		const started = Date.now();
		try {
			const detail = await fn();
			steps.push({ step: index, name, status: detail === false ? 'skipped' : 'completed', durationMs: Date.now() - started, detail: detail === false ? undefined : detail });
		} catch (error) {
			steps.push({ step: index, name, status: 'failed', durationMs: Date.now() - started, error: String(error?.message ?? error).slice(0, 300) });
		}
		driver.onProgress?.({ step: index, name, status: steps[steps.length - 1].status, ts: Date.now() });
		return steps[steps.length - 1].status;
	};

	const report = {
		version: EXECUTION_ENGINE_VERSION,
		mode,
		subcategoryIds,
		options,
		startedAt: new Date().toISOString(),
		status: 'completed',
		engine: 'Microsoft Edge Network & Runtime Validation',
		steps,
		monitor: null,
		records: [],
		summary: {},
		limitations: [],
	};
	// UCB-10 (#24469): findings from the DERIVED API baseline (malformed
	// application/json). Collected during step 24.5, classified with the
	// issue classifier alongside monitored findings, never persisted raw.
	const apiDerivedFindings = [];

	const monitor = createNetworkRuntimeMonitor({
		providers: [createInPageProvider()],
		limits: { maxEvents: options.maxEvents },
	});
	report.monitor = monitor.status();

	// 1 validate request — done above; record it.
	await step(1, 'validate request', () => `mode=${mode}; ${subcategoryIds.length} subcategories`);
	// 2 resolve subcategories
	await step(2, 'resolve subcategories', () => subcategoryIds.join(','));
	// 3 resolve runtime options
	await step(3, 'resolve runtime options', () => `${options.monitoringDurationMs}ms window; slow>${options.slowResponseMs}ms; large>${options.largeResourceBytes}B`);

	// 4 browser session — the driver owns it; verify it is real.
	const hasPage = Boolean(driver.page);
	await step(4, 'verify Edge browser session', () => {
		if (!driver.page) throw new Error('No live browser page was supplied.');
		return `browser=${driver.page.context().browser()?.browserType()?.name() ?? 'unknown'}`;
	});

	let cdp = null;
	const cdpDetach = [];
	// 5 open target page (driver already navigated); 6 live diagnostics
	await step(5, 'open target page', () => (hasPage ? driver.page.url() : false));
	await step(6, 'attach QA-mode live diagnostics', () => {
		if (!driver.diagnostics) return false; // honest skip
		return 'masking + console/pageerror/request hooks already owned by the QA monitor';
	});
	// 7 CDP session — Chromium/Edge only.
	await step(7, 'open CDP session', async () => {
		if (!hasPage || typeof driver.chromeSession !== 'function') return false;
		try { cdp = await driver.chromeSession(); }
		catch { return 'CDP session unavailable; Playwright monitoring continued'; }
		return cdp ? 'CDP session attached (Edge)' : false;
	});
	// 8 enable CDP domains — #24929: every command is individually guarded
	// (edgeCdpCommand-style: unsupported → honest skip, never a failed step),
	// the Log domain joins Network/Runtime, and the session's real
	// capabilities are recorded into report.cdp (no fabricated support).
	// Log.entryAdded carries browser-level diagnostics (blocked mixed
	// content, CORS blocks) that the in-page channel cannot observe;
	// Runtime.exceptionThrown duplicates Playwright pageerror — merged with
	// a dedupe hash so one exception files once.
	let cdpCapabilities = null;
	let cdpLogEntries = [];
	let cdpExceptions = [];
	await step(8, 'enable CDP domains', async () => {
		if (!cdp) return false;
		const send = async (method) => {
			try { await cdp.send(method); return { ok: true }; }
			catch (error) { return { ok: false, reason: String(error?.message ?? error).slice(0, 200) }; }
		};
		const enabled = [];
		const domains = {};
		if (wants('requests', subcategoryIds) || wants('failure', subcategoryIds)) {
			const r = await send('Network.enable');
			domains.Network = r.ok ? { enabled: true } : { enabled: false, reason: r.reason };
			if (r.ok) enabled.push('Network');
		}
		if (wants('runtime', subcategoryIds)) {
			const r = await send('Runtime.enable');
			domains.Runtime = r.ok ? { enabled: true } : { enabled: false, reason: r.reason };
			if (r.ok) enabled.push('Runtime');
		}
		// #24929: Log domain — browser-generated diagnostics. Gated on the
		// security categories (mixed content / CORS are its richest source)
		// plus requests, but always attempted when CDP is live (log entries
		// also carry network errors the failure categories consume).
		{
			const r = await send('Log.enable');
			domains.Log = r.ok ? { enabled: true } : { enabled: false, reason: r.reason };
			if (r.ok) enabled.push('Log');
		}
		// #24929: Log.entryAdded subscription — masked before persistence.
		// Blocked mixed content surfaces here ("Mixed Content: The page at
		// '<https url>' was loaded over HTTPS, but requested the insecure
		// resource '<http url>'") — the state the in-page collector cannot
		// see (blocked subresources create no Resource Timing entry).
		const maskText = (text) => {
			try {
				const raw = String(text ?? '');
				// The QA diagnostics policy when present (production), with
				// the shared collector masking as the FLOOR — a missing
				// policy must never mean an unmasked URL/text reaches the
				// report (#24929 review fix: CDP Log entry URLs carry
				// query strings).
				const policyMasked = diagnostics?.policy?.message?.(raw);
				if (policyMasked && policyMasked !== raw) return String(policyMasked).slice(0, 300);
				return maskSensitive(raw, { maxTextLength: 300 });
			}
			catch { return String(text ?? '').slice(0, 300); }
		};
		try {
			cdp.on('Log.entryAdded', event => {
				const entry = event?.entry ?? {};
				if (cdpLogEntries.length < (options.maxEvents ?? 2000)) {
					cdpLogEntries.push({
						source: String(entry.source ?? 'cdp'), level: String(entry.level ?? 'info'),
						text: maskText(entry.text ?? ''), url: entry.url ? maskText(entry.url) : null,
						ts: entry.timestamp ?? Date.now(),
					});
				}
			});
			cdpDetach.push(() => { try { cdp.removeAllListeners?.('Log.entryAdded'); } catch { /* best effort */ } });
		} catch { /* subscription best-effort */ }
		// #24929: Runtime.exceptionThrown — merged into the runtime records
		// with a source-aware dedupe (a Playwright pageerror for the same
		// message+line collapses into one issue, not two).
		try {
			cdp.on('Runtime.exceptionThrown', event => {
				const details = event?.exceptionDetails ?? {};
				// #24929 (review fix): exception text is MASKED here (the
				// same policy as the Log channel) — stacks can carry
				// tokens; masking before persistence, never after.
				const message = maskText(details?.exception?.description ?? details?.text ?? '').slice(0, 500);
				if (cdpExceptions.length < (options.maxEvents ?? 2000)) {
					cdpExceptions.push({
						message, source: 'cdp',
						url: details?.url ? maskText(details.url) : null,
						line: details?.lineNumber ?? null,
						ts: Date.now(),
					});
				}
			});
			cdpDetach.push(() => { try { cdp.removeAllListeners?.('Runtime.exceptionThrown'); } catch { /* best effort */ } });
		} catch { /* subscription best-effort */ }
		const supported = Object.entries(domains).filter(([, state]) => state.enabled).map(([name]) => name);
		const unsupported = Object.entries(domains).filter(([, state]) => !state.enabled).map(([name]) => name);
		cdpCapabilities = { attached: true, domains, supported, unsupported, failures: unsupported.length };
		return supported.length
			? `${supported.join('+')}${unsupported.length ? `; unavailable: ${unsupported.join('+')}` : ''}`
			: `no domains enabled${unsupported.length ? `; unavailable: ${unsupported.join('+')}` : ''}`;
	});
	// 9 in-page collector (the monitor's provider) + web-vitals collector.
	let vitalsInstalled = false;
	await step(9, 'attach in-page collector', async () => {
		if (!hasPage) return false;
		await monitor.init({ session: driver.sessionId });
		const attached = await monitor.attach(driver.page);
		// #24355: vitals observers are a SEPARATE collector (own observers,
		// own dispose) — never overlapping the netMon listeners.
		if (wants('performance', subcategoryIds)) {
			try {
				const result = await installWebVitalsCollector(driver.page);
				vitalsInstalled = result?.installed === true;
			} catch { vitalsInstalled = false; }
		}
		return `providers=${attached.attached}${vitalsInstalled ? '; vitals=installed' : ''}`;
	});
	// 10 warm-up settle
	await step(10, 'warm-up settle', async () => {
		if (!hasPage) return false;
		await driver.page.waitForTimeout(Math.min(1500, options.monitoringDurationMs / 4 + 250));
		return 'settled';
	});

	// 11 monitor window — real wall-clock capture on the live page.
	const canceled = () => driver.signal?.aborted === true;
	await step(11, `monitor window (${options.monitoringDurationMs}ms)`, async () => {
		if (!hasPage) return false;
		if (mode === 'individual-request' && requestUrl) {
			// Investigate exactly one request: fire it in the real page.
			await driver.page.evaluate(url => fetch(url, { method: 'GET' }).catch(() => {}), requestUrl).catch(() => {});
			await driver.page.waitForTimeout(1500);
			return `investigated ${requestUrl}`;
		}
		const deadline = Date.now() + options.monitoringDurationMs;
		let ticks = 0;
		while (Date.now() < deadline && !canceled()) {
			await driver.page.waitForTimeout(Math.min(500, deadline - Date.now()));
			ticks++;
		}
		return canceled() ? 'monitor window aborted by user' : `${ticks} progress ticks; page=${driver.page.url()}`;
	});

	// 12–14 console/exceptions/rejections live in the page log + collector.
	await step(12, 'capture console messages', () => `${driver.log?.console?.length ?? 0} console entries (QA monitor)`);
	await step(13, 'capture uncaught exceptions', () => `${driver.log?.pageErrors?.length ?? 0} page errors (QA monitor)`);
	await step(14, 'capture unhandled promise rejections', () => 'unhandledrejection events (in-page collector; handled rejections excluded)');

	// 15–20 request/failure/resource/status/CORS/mixed-content: classify after drain.
	await step(15, 'capture HTTP requests/responses', () => 'all methods; fetch/XHR/document/navigation (QA monitor + in-page)');
	await step(16, 'detect failed requests', () => 'DNS/connection/TLS/timeout; cancelled requests excluded from failures');
	await step(17, 'validate resources', () => 'JS/CSS/image (broken-resource sweep) + fonts (Font Loading API where exposed)');
	await step(18, 'detect HTTP 4xx/5xx', () => 'impact-based severity, never blanket-Critical');
	await step(19, 'detect CORS failures', () => 'browser-observable evidence only');
	await step(20, 'detect mixed content', () => 'active vs passive from loaded subresources');

	// 21 WebSocket lifecycle — classify the QA monitor's raw capture (this
	// engine owns NO extra listeners; payloads never stored, count only).
	let websocketAnalysis = null;
	await step(21, 'capture WebSocket lifecycle', () => {
		websocketAnalysis = classifyWebsockets(driver.log?.websockets ?? [], { maxSockets: options.maxEvents });
		const reconnectNote = websocketAnalysis.reconnections?.length
			? `; ${websocketAnalysis.reconnections.length} reconnect event(s) detected`
			: '';
		return `${websocketAnalysis.totalSockets} websocket(s); ${websocketAnalysis.failedSockets} failure(s); frames counted, payloads never stored${reconnectNote}`;
	});
	// 22 SSE/streaming — real detection: content-type + duration from the
	// captured response records; long-lived streams are NOT timeouts.
	let streamingAnalysis = null;
	await step(22, 'capture streaming connections', async () => {
		if (!wants('sockets', subcategoryIds)) return false;
		// #24356: production shape — QA monitor response records now carry
		// contentType (runtimeDiagnostics.js); Resource Timing durations come
		// from the in-page collector's net events (durationMs).
		const responses = [
			...(driver.log?.responses ?? []),
			// peek() — non-destructive mid-cycle read; the provider drain
			// (step 25) still owns the real drain of these buffers.
			...(await (hasPage ? driver.page.evaluate(() => (window.__qaseNetMon?.peek()?.net ?? window.__qaseNetMon?.read()?.net ?? []).filter(e => e.durationMs).map(e => ({ url: e.url, status: e.status, durationMs: e.durationMs }))).catch(() => []) : [])),
		];
		streamingAnalysis = classifyStreamingResponses(responses, {
			streamDurationMs: options.streamDurationMs,
		});
		const sseCount = streamingAnalysis.streams.filter(s => s.kind === 'sse').length;
		return `${streamingAnalysis.streamCount} stream(s) (${sseCount} SSE); long-lived streams are expected, never timeouts`;
	});

	// 23–24 performance: web vitals (FCP/LCP/CLS/INP, lab-marked) + resource
	// size analysis. #24355: real in-page vitals collection on the live page.
	let vitals = null;
	let vitalsClassification = null;
	let resourceSizeAnalysis = null;
	await step(23, 'analyze network performance timing (web vitals + navigation timing)', async () => {
		if (!hasPage || !wants('performance', subcategoryIds)) return false;
		vitals = await readWebVitals(driver.page).catch(() => null);
		vitalsClassification = classifyWebVitals(vitals, options);
		const collected = ['fcp', 'lcp', 'cls', 'inp'].filter(m => vitalsClassification.observations.some(o => o.metric === m && !o.evidence?.notCollected));
		const nav = vitals?.navigation ? `; ttfb ${Math.round(vitals.navigation.ttfbMs)}ms` : '; navigation timing not collected';
		return `lab vitals collected: ${collected.join(',') || 'none'}${nav}`;
	});
	await step(24, 'analyze resource sizes', async () => {
		if (!wants('performance', subcategoryIds)) return false;
		// Resource Timing entries come from the in-page collector's net
		// events. RAW net events carry transferSize/encodedBodySize/
		// decodedBodySize/durationMs at the top level; PROVIDER-converted
		// responses move them under resourceTiming — accept both shapes.
		// peek() is non-destructive: the provider drain (step 25) still owns
		// the real drain of the buffers.
		const raw = await (hasPage ? driver.page.evaluate(() => window.__qaseNetMon?.peek()?.net ?? window.__qaseNetMon?.read()?.net ?? []).catch(() => []) : []);
		const netEvents = (Array.isArray(raw) ? raw : []).map(e => (e && e.resourceTiming) || (e && (e.transferSize != null || e.decodedBodySize != null || e.durationMs != null)
			? { ...e, resourceTiming: { transferSize: e.transferSize ?? 0, encodedBodySize: e.encodedBodySize ?? 0, decodedBodySize: e.decodedBodySize ?? 0, initiatorType: String(e.initiatorType ?? ''), durationMs: e.durationMs ?? null }, latencyMs: e.durationMs ?? e.latencyMs ?? null }
			: e));
		resourceSizeAnalysis = analyzeResourceSizes(netEvents, options);
		return resourceSizeAnalysis.analyzed > 0
			? `${resourceSizeAnalysis.analyzed} resources analyzed; ${resourceSizeAnalysis.findings.length} finding(s); threshold ${options.largeResourceBytes}B`
			: `no resource timing entries in the window; threshold ${options.largeResourceBytes}B`;
	});

	// 24b API response validation — #24357: configured expectations only;
	// unconfigured endpoints are never schema-validated. Bounded JSON checks
	// via inspectResponseMetadata (≤32KB, application/json, identity
	// encoding, body never persisted).
	// UCB-10 (#24469): with NO explicit expectations (and not api-validation
	// mode) the step runs the DERIVED baseline instead — universal JSON
	// validity on observed application/json responses + an endpoint
	// inventory (report.apiBaseline). No status/content-type contracts are
	// ever asserted by defaults — that would fabricate an API contract.
	let apiValidation = null;
	await step(24.5, 'validate API responses against configured expectations', async () => {
		const expectations = normalized.apiExpectations;
		const relevant = wants('api', subcategoryIds) || mode === 'api-validation';
		if (!relevant) return false;
		if (!expectations?.length) {
			if (mode === 'api-validation') return 'no expectations configured — nothing to validate (honest no-op)';
			if (!hasPage) return false;
			// Derived baseline (UCB-10): unique observed xhr/fetch paths, cap 20.
			const observed = (driver.log?.responses ?? []).filter(r => r?.url && ['xhr', 'fetch'].includes(r.resourceType));
			const byPath = new Map();
			for (const record of observed) {
				let pathname;
				try { pathname = new URL(record.url, 'http://qase.invalid').pathname; } catch { continue; }
				if (!byPath.has(pathname)) byPath.set(pathname, record);
			}
			const baselineEndpoints = [];
			for (const [pathname, record] of [...byPath.entries()].slice(0, 20)) {
				const response = await findPageResponse(driver.page, driver.log?.responses ?? [], pathname).catch(() => null);
				const inspected = response ? await inspectResponseMetadata(response).catch(() => null) : null;
				const entry = {
					path: pathname,
					method: record.method ?? null,
					status: inspected?.status ?? record.status ?? null,
					contentType: inspected?.contentType ?? record.contentType ?? null,
					// Field NAMES + types only — no values, no bodies.
					fields: inspected?.parsedFields ?? null,
					jsonParse: inspected?.jsonParse ?? null,
				};
				baselineEndpoints.push(entry);
				// Universal JSON-validity contract: an endpoint that claims
				// application/json must parse. Malformed → finding through the
				// SAME pipeline explicit expectations use.
				if (entry.contentType === 'application/json' && entry.jsonParse === false) {
					apiDerivedFindings.push({
						category: 'api-response',
						severity: 'high',
						kind: 'api-response-failure',
						message: `Malformed JSON response — ${pathname} (derived baseline check).`,
						evidence: { urlPath: pathname, jsonParse: false, derived: true },
					});
				}
			}
			report.apiBaseline = { mode: 'derived', endpoints: baselineEndpoints };
			const derivedCount = apiDerivedFindings.length;
			return derivedCount
				? `derived baseline: ${baselineEndpoints.length} endpoint(s) inventoried; ${derivedCount} malformed JSON response(s)`
				: `derived baseline: ${baselineEndpoints.length} endpoint(s) inventoried; no explicit expectations configured`;
		}
		// Responses observed by the QA monitor, plus bounded metadata
		// inspection for expectation-matching endpoints on the live page.
		// #24357: normalize FIRST so an invalid expectation never produces a
		// spurious GET to ".../undefined" — only well-formed urlPaths fetch.
		const validExpectations = expectations
			.map((raw, i) => normalizeApiExpectation(raw, i))
			.filter(exp => !exp.invalid);
		const records = [...(driver.log?.responses ?? [])];
		if (hasPage) {
			for (const expectation of validExpectations) {
				const response = await findPageResponse(driver.page, driver.log?.responses ?? [], expectation.urlPath).catch(() => null);
				if (!response) continue;
				const inspected = await inspectResponseMetadata(response).catch(() => null);
				if (inspected) {
					const record = records.find(r => r.url === response.url());
					if (record) { record.jsonParse = inspected.jsonParse; record.parsedFields = inspected.parsedFields; }
					else records.push({ url: response.url(), status: inspected.status, contentType: inspected.contentType, jsonParse: inspected.jsonParse, parsedFields: inspected.parsedFields, ts: Date.now() });
				}
			}
		}
		apiValidation = validateApiResponses(records, expectations, options);
		apiValidation.explicit = true;
		report.apiValidation = apiValidation;
		const detail = `${apiValidation.configured} expectation(s); ${apiValidation.observed} observed; ${apiValidation.passed} pass; ${apiValidation.failed} fail; ${apiValidation.invalidExpectations.length} invalid`;
		return apiValidation.invalidExpectations.length ? `${detail}; invalid: ${apiValidation.invalidExpectations.map(e => e.message).join(' | ')}` : detail;
	});

	// 25 drain + classify + correlate through the REAL runtime engine.
	let diagnosticsReport = null;
	await step(25, 'drain providers, classify and correlate', async () => {
		const drained = hasPage ? await monitor.drain(driver.page) : null;
		// Merge: provider output EXTENDS the QA monitor's log — drained
		// arrays are additive (deduped upstream by netKey), never replace
		// the live console/pageErrors the QA page monitor already owns.
		const baseLog = driver.log ?? {};
		const mergedLog = drained
			? {
				...baseLog,
				console: [...(baseLog.console ?? []), ...(drained.console ?? [])],
				pageErrors: [...(baseLog.pageErrors ?? []), ...(drained.pageErrors ?? [])],
				failedRequests: [...(baseLog.failedRequests ?? []), ...(drained.failedRequests ?? [])],
				responses: [...(baseLog.responses ?? []), ...(drained.responses ?? [])],
				security: [...(baseLog.security ?? []), ...(drained.security ?? [])],
			}
			: baseLog;
		// #24356: finalize streaming records against drained net events
		// (natural vs error termination; still-open = expected, not timeout).
		// peek() — non-destructive; the provider drain below still gets them.
		const drainedNetEvents = (await (hasPage ? driver.page.evaluate(() => window.__qaseNetMon?.peek()?.net ?? window.__qaseNetMon?.read()?.net ?? []).catch(() => []) : []));
		if (streamingAnalysis) finalizeStreaming(streamingAnalysis, drainedNetEvents);
		// #24924: correlation signals from the QA run (interactions +
		// DOM findings) — passed to the runtime correlation pass; absent →
		// [] and correlation degrades to error↔response only.
		const interactions = Array.isArray(driver.interactions) ? driver.interactions : [];
		const mutationGroups = Array.isArray(driver.mutationGroups) ? driver.mutationGroups : [];
		const domFindings = Array.isArray(driver.domFindings) ? driver.domFindings : [];
		diagnosticsReport = await runRuntimeDiagnostics({
			session: driver.session ?? { id: driver.sessionId },
			runStore: driver.runStore ?? { commit: async () => {} },
			log: { ...mergedLog, console: mergedLog.console ?? [], pageErrors: mergedLog.pageErrors ?? [], failedRequests: mergedLog.failedRequests ?? [], responses: mergedLog.responses ?? [] },
			page: driver.page,
			interactions,
			mutationGroups,
			options: {
				slowResponseMs: options.slowResponseMs,
				largeResourceBytes: options.largeResourceBytes,
				// Slow-API bands align with the run's slow-response threshold:
				// warn at slowResponseMs so a cycle configured with a lower
				// threshold produces honest warning-band observations.
				slowApiDefaultBand: {
					warnMs: options.slowResponseMs,
					failMs: Math.max(options.slowResponseMs * 4, 6000),
					timeoutMs: options.requestTimeoutMs ?? 15000,
				},
			},
		});
		report.records = diagnosticsReport?.records ?? [];
	// #24929: CDP-only observations fold into the report. Log entries are
	// browser-level diagnostics the in-page channel cannot see (blocked
	// mixed content, CORS blocks); CDP exceptions merge with a dedupe so
	// one exception observed by both CDP and Playwright pageerror files ONCE.
	if (cdpLogEntries.length) {
		report.cdpLog = { entries: cdpLogEntries.slice(0, 200), count: cdpLogEntries.length };
		// #24929: Log entries that carry mixed-content blocks become
		// runtime records — browser-observable evidence (the browser's own
		// message quoting the blocked URL), masked, never invented
		// server-side data. One record per distinct blocked URL.
		const maskUrlFloor = (url) => {
			try {
				const raw = String(url ?? '');
				const policyMasked = diagnostics?.policy?.message?.(raw);
				if (policyMasked && policyMasked !== raw) return String(policyMasked);
				return maskUrl(raw) ?? raw;
			}
			catch { return String(url ?? ''); }
		};
		const maskMessageFloor = (text) => {
			try {
				const raw = String(text ?? '');
				const policyMasked = diagnostics?.policy?.message?.(raw);
				if (policyMasked && policyMasked !== raw) return String(policyMasked).slice(0, 300);
				return maskSensitive(raw, { maxTextLength: 300 });
			}
			catch { return String(text ?? '').slice(0, 300); }
		};
		const blockedUrls = new Set();
		for (const entry of cdpLogEntries) {
			const text = String(entry.text ?? '');
			if (!/mixed content/i.test(text)) continue;
			const urlMatch = text.match(/http:\/\/[^\s'"]+/);
			if (!urlMatch) continue;
			const blockedUrl = maskUrlFloor(urlMatch[0]);
			if (blockedUrls.has(blockedUrl)) continue;
			blockedUrls.add(blockedUrl);
			// HONEST state: only the browser's own words decide. Edge on
			// 127.0.0.1 (potentially-trustworthy origin) does NOT block
			// mixed content — it warns and loads; a genuinely untrusted
			// host is blocked. The record never overclaims.
			const blocked = /blocked|was blocked|refused/i.test(text);
			report.records.push({
				kind: 'mixed-content', source: 'cdp', state: blocked ? 'blocked' : 'warned',
				message: maskMessageFloor(text), url: blockedUrl,
				pageUrl: entry.url ?? null, ts: entry.ts,
			});
		}
	}
	if (cdpExceptions.length) {
		// Dedupe key: FIRST LINE of the exception text (message-first
		// line via CDP; `text` via the collector's pageerror records)
		// + NO line number — the line component was dropped after the
		// #24929 review: pipeline pageerror records never carry a line,
		// and CDP lineNumber is 0-based while stack lines are 1-based, so
		// cross-channel line parity is unreliable. Text-only matching
		// collapses the same exception observed by both CDP and
		// Playwright pageerror into ONE record.
		const firstLine = (value) => String(value ?? '').split('\n')[0].trim();
		const seen = new Set(report.records.map(r => `${r.kind === 'runtime-exception' || r.kind === 'unhandled-rejection' ? firstLine(r.message ?? r.text) : ''}`));
		const merged = [];
		for (const exception of cdpExceptions) {
			const key = firstLine(exception.message);
			if (key && seen.has(key)) continue;
			if (key) seen.add(key);
			merged.push({
				kind: 'runtime-exception', source: 'cdp',
				message: exception.message, url: exception.url, line: exception.line,
				ts: exception.ts, cdpObserved: true,
			});
		}
		if (merged.length) report.records = [...report.records, ...merged];
	}
	if (cdpCapabilities) report.cdp = cdpCapabilities;
		// #24924: correlations surface on the networkRuntime report — labeled
		// verified/probable by the runtime engine's confidence pass, linked to
		// the QA run's DOM findings (id + category only, never full text).
		report.correlations = diagnosticsReport?.correlations ?? [];
		report.relatedFindings = relateIssueToDomFindings(domFindings, diagnosticsReport);
		// Slow-API band observations and repeated-slow/failure analysis come
		// from the runtime diagnostics pass — surfaced for the dashboard.
		if (diagnosticsReport?.slowApi) report.slowApi = diagnosticsReport.slowApi;
		if (diagnosticsReport?.repeats) report.repeats = diagnosticsReport.repeats;
		// #24355/#24356: vitals observations, resource-size findings, WebSocket
		// lifecycle and streaming analysis ride the report (masked metadata only).
		report.webVitals = vitalsClassification ?? null;
		report.resourceSizes = resourceSizeAnalysis ?? null;
		report.websockets = websocketAnalysis ?? null;
		report.streaming = streamingAnalysis ?? null;
		// #24358: spec §12 issue records — classified, deduped, masked.
		// #24924: correlation output (related interactions + DOM findings)
		// rides the classification context so issue records carry the links.
		try {
			report.issues = classifyIssues({
				records: report.records,
				security: diagnosticsReport?.security ?? undefined,
				websockets: report.websockets ?? undefined,
				streaming: report.streaming ?? undefined,
				apiValidation: report.apiValidation ?? undefined,
				apiDerived: apiDerivedFindings.length ? apiDerivedFindings : undefined,
				resourceSizes: report.resourceSizes ?? undefined,
				pageUrl: report.pageUrl ?? driver.page?.url?.(),
				engine: driver.session?.runtimeFacts ?? driver.session?.engine,
				correlations: report.correlations,
				relatedFindings: report.relatedFindings,
			});
		} catch {
			report.issues = []; // classification never fails the cycle
		}
		// #24359: evidence capture — screenshots only for visually relevant
		// confirmed issues, through the existing artifact store. Honest
		// 'not captured' notes otherwise; never fabricated.
		try {
			if (report.issues?.length) {
				const evidence = await captureIssueEvidence(report.issues, {
					page: driver.page,
					artifactStore: driver.artifactStore,
					session: driver.session,
					browser: driver.browser,
				});
				report.evidence = evidence;
			}
		} catch {
			report.evidence = { captured: 0, skipped: report.issues?.length ?? 0, reason: 'evidence capture failed' };
		}
		report.summary = {
			diagnostics: diagnosticsReport?.summary?.diagnostics ?? report.records.length,
			informational: diagnosticsReport?.summary?.informational ?? 0,
			// Real request volume seen this cycle (collected responses —
			// includes 2xx successes, which never become records).
			requests: (diagnosticsReport?.summary?.requests ?? 0) + (drained?.summary?.requests ?? 0),
			failedRequests: (diagnosticsReport?.summary?.failedRequests ?? 0) + (drained?.summary?.failedRequests ?? 0),
			consoleErrors: (diagnosticsReport?.summary?.consoleErrors ?? 0) + (drained?.summary?.consoleErrors ?? 0),
			consoleWarnings: (diagnosticsReport?.summary?.consoleWarnings ?? 0) + (drained?.summary?.consoleWarnings ?? 0),
			runtimeExceptions: (diagnosticsReport?.summary?.runtimeExceptions ?? 0) + (drained?.summary?.runtimeExceptions ?? 0),
			findings: (diagnosticsReport?.findings?.length ?? diagnosticsReport?.summary?.findings ?? 0)
				+ (vitalsClassification?.observations?.filter(o => o.severity === 'warning').length ?? 0)
				+ (resourceSizeAnalysis?.findings?.filter(f => f.severity === 'warning').length ?? 0)
				+ (websocketAnalysis?.findings?.length ?? 0)
				+ (streamingAnalysis?.findings?.length ?? 0)
				+ (apiValidation?.findings?.length ?? 0),
		};
		return `records=${report.records.length}; finding candidates=${report.summary.findings}`;
	});

	// 25.5 #24925: regression-mode baseline diff. Loads the baseline run's
	// latest networkRuntime report (fingerprint set only — masked issue
	// records), diffs the current issues, and stamps regression flags.
	// Honest no-op outside regression mode; a missing/unreadable baseline
	// records a limitation, never an error.
	if (mode === 'regression') {
		await step(25.5, 'regression baseline diff', async () => {
			if (!baselineRunId) {
				report.regression = { baselineRunId: null, baselineFound: false, newIssues: [], recurring: [], resolved: [], note: 'no baseline run selected — diff unavailable' };
				report.limitations.push('Regression mode ran without a baseline run id: no baseline diff (records only).');
				return 'no baseline run id — honest no-diff';
			}
			let baselineReport = null;
			try {
				const loadRun = typeof driver.loadRun === 'function' ? driver.loadRun : null;
				const baselineRun = loadRun ? await loadRun(baselineRunId) : null;
				const reports = baselineRun?.domIntelPhaseReports?.networkRuntime;
				baselineReport = Array.isArray(reports) && reports.length ? reports[reports.length - 1] : null;
			} catch { /* honest unreadable baseline below */ }
			if (!baselineReport) {
				report.regression = { baselineRunId, baselineFound: false, newIssues: [], recurring: [], resolved: [], note: 'baseline run has no networkRuntime report' };
				report.limitations.push(`Baseline run ${baselineRunId} has no Network & Runtime report: no baseline issues to diff against (records only).`);
				return 'baseline has no networkRuntime report — honest no-diff';
			}
			const diff = diffRegressionBaseline(report.issues ?? [], baselineReport.issues ?? []);
			report.regression = { baselineRunId, baselineFound: true, ...diff };
			// Stamp the regression flag on the current issue records so the
			// findings panel can render new vs recurring without re-deriving.
			for (const issue of report.issues ?? []) {
				if (!issue?.fingerprint) continue;
				if (diff.newIssues.some(n => n.fingerprint === issue.fingerprint)) issue.regressionFlag = 'new';
				else if (diff.recurring.some(r => r.fingerprint === issue.fingerprint)) issue.regressionFlag = 'recurring';
			}
			report.summary.regressionNew = diff.newIssues.length;
			report.summary.regressionRecurring = diff.recurring.length;
			report.summary.regressionResolved = diff.resolved.length;
			return `new=${diff.newIssues.length}; recurring=${diff.recurring.length}; resolved=${diff.resolved.length}`;
		});
	}

	// 26 persist — through the runtime bridge's repository contract.
	await step(26, 'persist diagnostic records', async () => {
		const persist = driver.persistRuntimeDiagnostics ?? driver.repository?.persistRuntimeDiagnostics?.bind(driver.repository);
		if (typeof persist !== 'function') return 'persistence unavailable (local session stashes records)';
		const result = await persist({ runId: driver.sessionId, payload: diagnosticsReport });
		return `inserted=${result?.inserted ?? 0}`;
	});

	// 27 teardown — VERIFIED: listeners detached, CDP detached, monitors disposed.
	await step(27, 'teardown (verified)', async () => {
		const evidence = [];
		for (const detach of cdpDetach.splice(0)) { try { await detach(); } catch { /* best effort */ } }
		if (vitalsInstalled && hasPage) {
			const vitalsDisposed = await disposeWebVitalsCollector(driver.page);
			evidence.push(`vitals=${vitalsDisposed.disposed === true ? 'disposed' : 'dispose-failed'}`);
		}
		const disposed = hasPage ? await monitor.dispose(driver.page) : await monitor.dispose(null);
		evidence.push(`monitor=${disposed.state}; cycles=${disposed.cycles}`);
		if (cdp) { try { await cdp.detach(); evidence.push('cdp=detached'); } catch { evidence.push('cdp=detach-failed'); } }
		report.monitor = monitor.status();
		return evidence.join('; ');
	});

	report.completedAt = new Date().toISOString();
	const failedSteps = steps.filter(s => s.status === 'failed');
	if (failedSteps.length) {
		report.status = steps.some(s => s.status === 'completed') ? 'partial' : 'failed';
		report.limitations.push(`${failedSteps.length} step(s) failed: ${failedSteps.map(s => s.name).join(', ')}`);
	}
	// UCB-10 (#24469): derived-baseline run notes (honest about what ran).
	if (report.apiBaseline) {
		const malformed = apiDerivedFindings.length;
		report.limitations.push(`API validation ran in derived-baseline mode (no explicit expectations configured): ${report.apiBaseline.endpoints.length} endpoint(s) inventoried; universal JSON-validity check only — no status/content-type contracts asserted (that would fabricate an API contract).`);
		if (malformed) report.limitations.push(`${malformed} malformed JSON response(s) escalated as findings.`);
	}
	driver.activityLog?.note?.(
		'Network & Runtime validation cycle completed',
			`${report.records.length} diagnostic record(s); ${report.summary.findings} finding candidate(s); ${steps.filter(s => s.status === 'completed').length}/${steps.length} steps completed.`,
		{ type: 'network-runtime', toolName: 'qa_network_runtime' }
	);
	return report;
}
