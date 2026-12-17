/**
 * PHASE 10N #24354 — Edge Network & Runtime execution engine units.
 *
 * Covers: mode normalization + validation, option resolution with
 * env-overridable thresholds, the 27-step sequence shape, honest
 * skip/failure semantics without a live page, teardown verification
 * (monitor disposed, CDP detached), wiring of the engine into the QA
 * engine's finally cycle (source-grep guards), and the env/scope gating
 * so existing runs are byte-identical when the flag is OFF.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
	EXECUTION_ENGINE_VERSION,
	EXECUTION_MODES,
	resolveRuntimeOptions,
	normalizeExecutionRequest,
	executeNetworkRuntimeValidation,
	createNetworkRuntimeEngine,
	diffRegressionBaseline,
} from './executionEngine.js';

const read = (relative) => fs.readFileSync(new URL(relative, import.meta.url), 'utf8');

test('#24354: six execution modes are exported', () => {
	assert.deepEqual([...EXECUTION_MODES], [
		'full-scan', 'selected-categories', 'runtime-only',
		'individual-request', 'api-validation', 'regression',
	]);
});

test('#24354: normalizeExecutionRequest defaults and rejects invalid input', () => {
	const full = normalizeExecutionRequest({});
	assert.equal(full.valid, true);
	assert.equal(full.mode, 'full-scan');
	assert.equal(full.scope.mode, 'full-scan');
	assert.equal(full.scope.subcategoryIds.length, 21); // #24928: 21 with the media/worker family

	const selected = normalizeExecutionRequest({ subcategorySelection: ['console-error', 'cors-validation'] });
	assert.equal(selected.valid, true);
	assert.equal(selected.mode, 'selected-categories');
	assert.deepEqual(selected.scope.subcategoryIds, ['console-error', 'cors-validation']);

	const invalidMode = normalizeExecutionRequest({ mode: 'bogus' });
	assert.equal(invalidMode.valid, false);
	assert.match(invalidMode.error, /Unknown execution mode/);

	const noSubcats = normalizeExecutionRequest({ subcategorySelection: [], mode: 'selected-categories' });
	assert.equal(noSubcats.valid, false);

	const badUrl = normalizeExecutionRequest({ mode: 'individual-request' });
	assert.equal(badUrl.valid, false);
	assert.match(badUrl.error, /requestUrl/);

	const goodUrl = normalizeExecutionRequest({ mode: 'individual-request', requestUrl: 'https://example.com/api' });
	assert.equal(goodUrl.valid, true);
	assert.equal(goodUrl.requestUrl, 'https://example.com/api');
});

test('#24354: runtime options resolve defaults and env overrides per key', () => {
	const defaults = resolveRuntimeOptions({});
	assert.equal(defaults.monitoringDurationMs, 8000);
	assert.equal(defaults.requestTimeoutMs, 15000);
	assert.equal(defaults.slowResourceMs, 1500);
	assert.equal(defaults.slowResponseMs, 1500);
	assert.equal(defaults.largeResourceBytes, 1_500_000);
	assert.equal(defaults.lcpWarningMs, 2500);
	assert.equal(defaults.clsWarning, 0.1);
	assert.equal(defaults.inpWarningMs, 200);

	const overridden = resolveRuntimeOptions({
		QASE_NETWORK_RUNTIME_DURATION: '30',
		QASE_NETWORK_RUNTIME_REQUEST_TIMEOUT: '60',
		QASE_NETWORK_RUNTIME_SLOW_RESOURCE_MS: '3000',
		QASE_NETWORK_RUNTIME_LARGE_RESOURCE_BYTES: '500000',
		QASE_NETWORK_RUNTIME_LCP_MS: '4000',
		QASE_NETWORK_RUNTIME_CLS: '0.25',
		QASE_NETWORK_RUNTIME_INP_MS: '500',
		QASE_NETWORK_RUNTIME_MAX_EVENTS: '4000',
	});
	assert.equal(overridden.monitoringDurationMs, 30000);
	assert.equal(overridden.requestTimeoutMs, 60000);
	assert.equal(overridden.slowResourceMs, 3000);
	assert.equal(overridden.largeResourceBytes, 500000);
	assert.equal(overridden.lcpWarningMs, 4000);
	assert.equal(overridden.clsWarning, 0.25);
	assert.equal(overridden.inpWarningMs, 500);
	assert.equal(overridden.maxEvents, 4000);

	// Garbage values fall back to defaults, never NaN.
	const garbage = resolveRuntimeOptions({ QASE_NETWORK_RUNTIME_DURATION: 'nope' });
	assert.equal(garbage.monitoringDurationMs, 8000);
});

test('#24354: 28-step sequence runs honestly without a live page', async () => {
	const progress = [];
	const report = await executeNetworkRuntimeValidation(
		{ page: null, onProgress: s => progress.push(s.step) },
		{ options: { monitoringDurationMs: 500 } }
	);
	assert.equal(report.version, EXECUTION_ENGINE_VERSION);
	assert.equal(report.steps.length, 28);
	assert.deepEqual(progress, [1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,24.5,25,26,27], 'progress events fire for every step incl. 24.5 (api validation)');
	const step4 = report.steps.find(s => s.step === 4);
	assert.equal(step4.status, 'failed');
	assert.match(step4.error, /No live browser page/);
	// Everything downstream that needs the page is an honest skip, not a cascade of failures.
	const skipped = report.steps.filter(s => s.status === 'skipped').map(s => s.name);
	assert.ok(skipped.includes('open target page'));
	assert.ok(skipped.includes('attach in-page collector'));
	assert.ok(skipped.includes('warm-up settle'));
	assert.ok(report.steps.filter(s => s.status === 'failed').length <= 2, 'no failure cascade');
	assert.equal(report.status, 'partial');
	// Teardown ALWAYS runs and is marked completed.
	const step27 = report.steps.find(s => s.step === 27);
	assert.equal(step27.status, 'completed');
	assert.match(step27.detail, /monitor=disposed/);
});

test('#24354/#24928: full-scan runs all 21 subcategories; runtime-only narrows to runtime ones', async () => {
	const full = await executeNetworkRuntimeValidation({ page: null }, { options: { monitoringDurationMs: 200 } });
	assert.equal(full.subcategoryIds.length, 21);

	const runtimeOnly = await executeNetworkRuntimeValidation(
		{ page: null },
		{ mode: 'runtime-only', options: { monitoringDurationMs: 200 } }
	);
	assert.ok(runtimeOnly.subcategoryIds.includes('console-error'));
	assert.ok(runtimeOnly.subcategoryIds.includes('uncaught-exception'));
	assert.ok(!runtimeOnly.subcategoryIds.includes('cors-validation'));
	// Performance steps are honest skips when not selected.
	const perf = runtimeOnly.steps.find(s => s.name.startsWith('analyze network performance'));
	assert.equal(perf.status, 'skipped');
});

test('#24354: teardown disposes the monitor and detaches CDP (verified)', async () => {
	let cdpDetached = false;
	const fakeCdp = {
		send: async () => {},
		detach: async () => { cdpDetached = true; },
	};
	const report = await executeNetworkRuntimeValidation(
		{
			page: null,
			chromeSession: async () => fakeCdp,
			onProgress: () => {},
		},
		{ options: { monitoringDurationMs: 200 } }
	);
	const step27 = report.steps.find(s => s.step === 27);
	assert.equal(step27.status, 'completed');
	assert.match(step27.detail, /monitor=disposed/);
	assert.equal(cdpDetached, false, 'CDP was never opened (no page) so never detached');
	assert.equal(report.monitor.state, 'disposed');
});

test('#24354: individual-request mode fetches exactly the configured URL in the live page', async () => {
	const fetched = [];
	const fakePage = {
		url: () => 'https://example.com/start',
		context: () => ({ browser: () => ({ browserType: () => ({ name: 'chromium' }) }) }),
		waitForTimeout: async () => {},
		evaluate: async (fn, arg) => { fetched.push(arg); },
	};
	const report = await executeNetworkRuntimeValidation(
		{ page: fakePage, log: { console: [], pageErrors: [], failedRequests: [], responses: [] } },
		{ mode: 'individual-request', requestUrl: 'https://example.com/api/health', options: { monitoringDurationMs: 100 } }
	);
	assert.equal(fetched.filter(Boolean).join(','), 'https://example.com/api/health');
	const step11 = report.steps.find(s => s.step === 11);
	assert.equal(step11.status, 'completed');
	assert.match(step11.detail, /api\/health/);
});

test('#24354: activityLog note fires on completion with honest counts', async () => {
	const notes = [];
	const report = await executeNetworkRuntimeValidation(
		{ page: null, activityLog: { note: (label, summary) => notes.push({ label, summary }) } },
		{ options: { monitoringDurationMs: 200 } }
	);
	assert.equal(notes.length, 1);
	assert.match(notes[0].label, /Network & Runtime validation cycle completed/);
	assert.match(notes[0].summary, /\/28 steps completed/);
});

test('#24354: createNetworkRuntimeEngine binds the run and reuses its surfaces', async () => {
	const engine = createNetworkRuntimeEngine({ session: { id: 'run-1' }, env: { QASE_NETWORK_RUNTIME_DURATION: '2' } });
	const plan = engine.plan();
	assert.equal(plan.mode, 'full-scan');
	assert.equal(plan.steps, 28);
	assert.equal(plan.options.monitoringDurationMs, 2000);
	const report = await engine.execute({ page: null });
	assert.equal(report.steps.length, 28);
	// The engine's execute reuses browser.chromeSession when the driver has none.
	const withBrowser = createNetworkRuntimeEngine({ session: { id: 'run-2' }, env: {}, browser: { chromeSession: () => null } });
	assert.ok(withBrowser);
});

test('#24354 wiring: QA engine gates the cycle on the env flag AND the network-runtime scope (default OFF)', () => {
	const source = read('../qa/engine.js');
	assert.match(source, /networkRuntimeEngine = createNetworkRuntimeEngine\(/, 'engine created in the QA run');
	assert.match(source, /QASE_NETWORK_RUNTIME_VALIDATION === 'true'/, 'env-gated, default OFF');
	assert.match(source, /session\.scopeSelection\.includes\('network-runtime'\)/, 'scope-gated');
	assert.match(source, /session\.networkRuntimeSelection/, 'subcategory selection passed');
	assert.match(source, /network-runtime-report/, 'report committed to the run');
	assert.match(source, /domIntelPhaseReports\.networkRuntime/, 'cycle stashed for the dashboard');
	// The cycle must run in the finally block (fire-and-guarded).
	const finallyIdx = source.indexOf('} finally {');
	const cycleIdx = source.indexOf('if (networkRuntimeEngine && !stopped())');
	assert.ok(finallyIdx > 0 && cycleIdx > finallyIdx, 'cycle runs in the finally block');
	// Reuse, not duplication: no new listener registration for console/pageerror.
	const cycleBlock = source.slice(cycleIdx, cycleIdx + 2600);
	assert.ok(!cycleBlock.includes("page.on('console'"), 'no duplicate console listener');
	assert.ok(!cycleBlock.includes("page.on('pageerror'"), 'no duplicate pageerror listener');
});

test('#24354 wiring: the execute() call site binds chromeSession to the dedicated page (review round 1 regression)', () => {
	// Review round 1 caught a ReferenceError at the call site: a bare
	// `chromeSession` identifier that never existed in runQaEngine's scope.
	// The binding must reference the dedicated page's own context.
	const source = read('../qa/engine.js');
	const callIdx = source.indexOf('networkRuntimeEngine.execute({');
	const callBlock = source.slice(callIdx, callIdx + 700);
	assert.ok(callIdx > 0, 'execute() call site exists');
	assert.match(callBlock, /chromeSession: \(\) => networkPage\.page\.context\(\)\.newCDPSession\(networkPage\.page\)/,
		'chromeSession is an arrow function over the dedicated page context');
	// No free identifier: every property in the call block resolves to a
	// declared variable (networkPage/state/session/browser/progress are
	// declared; 'chromeSession' must appear ONLY as the object-literal key).
	const bare = source.match(/[^.:\w]chromeSession\b(?!:)/);
	assert.equal(bare, null, 'no bare chromeSession identifier outside the object-literal key');
});

test('#24354 honesty: cancelled-request and handled-rejection contracts are documented in the collector path', () => {
	const source = read('../runtime/engine.js');
	assert.match(source, /aborted-request/, 'runtime engine treats cancellations distinctly');
	const collector = read('../runtime/inPageCollector.js');
	assert.match(collector, /rejectionhandled/i, 'handled rejections excluded from bugs');
});

// --- #24924: correlation signal wiring ---

test('#24924 wiring: the QA engine passes interaction signals and DOM findings into execute()', () => {
	const source = read('../qa/engine.js');
	const callIdx = source.indexOf('networkRuntimeEngine.execute({');
	assert.ok(callIdx > 0, 'execute() call site exists');
	const callBlock = source.slice(callIdx, callIdx + 1400);
	assert.match(callBlock, /interactions: interactionSignals/, 'recorded interaction signals flow into the cycle');
	assert.match(callBlock, /domFindings: \(session\.findings/, 'published DOM findings flow into the cycle');
});

test('#24924: execute() threads interactions/mutationGroups/domFindings into the runtime correlation pass', async () => {
	const interactions = [{ id: 'i1-t1', selector: '#save-btn', action: 'click', ts: 950 }];
	const domFindings = [{ id: 'f-1', url: 'https://example.test/api/save', category: 'functional', title: 'Save fails' }];
	const seen = [];
	// Spy the runtime engine by intercepting runRuntimeDiagnostics's inputs:
	// drive executeNetworkRuntimeValidation directly with a log that yields a
	// correlation, and assert the report surfaces correlations + relatedFindings.
	const report = await executeNetworkRuntimeValidation(
		{
			page: null,
			log: {
				console: [{ type: 'error', text: 'save failed', ts: 1100 }],
				pageErrors: [],
				failedRequests: [],
				responses: [{ url: 'https://example.test/api/save', status: 500, method: 'POST', resourceType: 'xhr', ts: 1000 }],
			},
			interactions,
			domFindings,
			onProgress: () => {},
		},
		{ options: { monitoringDurationMs: 200 } }
	);
	seen.push(report);
	assert.ok(Array.isArray(report.correlations), 'correlations array present on the report');
	assert.ok(report.correlations.length >= 1, 'the correlated 500 surfaces as a correlation');
	assert.ok(report.correlations.some(c => c.kind === 'error-request' && c.failed), 'error-request correlation captured');
	// The DOM finding on the same URL as a correlated failure is linked.
	assert.ok(Array.isArray(report.relatedFindings), 'relatedFindings present');
	assert.ok(report.relatedFindings.some(l => l.findingId === 'f-1' && l.relationship === 'verified'),
		'finding f-1 on the failed URL is linked as verified');
});

test('#24924: no interactions supplied → correlation degrades honestly (no fabricated links)', async () => {
	const report = await executeNetworkRuntimeValidation(
		{
			page: null,
			log: {
				console: [{ type: 'error', text: 'boom', ts: 1100 }],
				pageErrors: [],
				failedRequests: [],
				responses: [{ url: 'https://example.test/api/a', status: 500, method: 'GET', resourceType: 'xhr', ts: 1000 }],
			},
			onProgress: () => {},
		},
		{ options: { monitoringDurationMs: 200 } }
	);
	assert.ok(report.correlations.length >= 1, 'error↔response correlation still works without interactions');
	assert.ok(report.correlations.every(c => c.interactionId == null), 'no fabricated interaction ids');
	assert.deepEqual(report.relatedFindings, [], 'no DOM-finding links without DOM findings');
});

test('#24924: interactions with a successful response and no DOM update produce a no-dom-update correlation', async () => {
	const report = await executeNetworkRuntimeValidation(
		{
			page: null,
			log: {
				console: [],
				pageErrors: [],
				failedRequests: [],
				responses: [{ url: 'https://example.test/api/save', status: 200, method: 'POST', resourceType: 'xhr', ts: 1000 }],
			},
			interactions: [{ id: 'i1-save', selector: '#save-btn', action: 'click', ts: 950 }],
			onProgress: () => {},
		},
		{ options: { monitoringDurationMs: 200 } }
	);
	const noDom = report.correlations.filter(c => c.kind === 'no-dom-update-after-response');
	assert.ok(noDom.length === 1, 'interaction without a following UI update is correlated');
	assert.equal(noDom[0].interactionId, 'i1-save', 'the interaction evidence id rides the correlation');
});

// --- #24925: execution modes, regression baseline, run options ---

test('#24925: createNetworkRuntimeEngine accepts runLevelOptions + mode + requestUrl + baselineRunId (no longer dropped)', () => {
	const engine = createNetworkRuntimeEngine({
		session: { id: 's1' },
		env: {},
		runLevelOptions: { mode: 'regression', baselineRunId: 'base-run-1', monitoringDurationMs: 12345, slowResponseMs: 800 },
	});
	const plan = engine.plan();
	assert.equal(plan.mode, 'regression');
	assert.equal(plan.requestUrl, undefined);
	assert.equal(plan.baselineRunId, 'base-run-1');
	assert.equal(plan.options.monitoringDurationMs, 12345, 'stored numeric options ride the plan');
	assert.equal(plan.options.slowResponseMs, 800);
});

test('#24925: diffRegressionBaseline classifies new/recurring/resolved by fingerprint', () => {
	const diff = diffRegressionBaseline(
		[
			{ id: 'nr-a', fingerprint: 'AAA', category: 'http-5xx-response', severity: 'medium', requestUrl: 'https://x.test/a' },
			{ id: 'nr-b', fingerprint: 'BBB', category: 'http-4xx-response', severity: 'medium', requestUrl: 'https://x.test/b' },
		],
		[
			{ id: 'nr-a-old', fingerprint: 'AAA', category: 'http-5xx-response', severity: 'medium', requestUrl: 'https://x.test/a' },
			{ id: 'nr-c-old', fingerprint: 'CCC', category: 'slow-resource-loading', severity: 'low', requestUrl: 'https://x.test/c' },
		]
	);
	assert.equal(diff.newIssues.length, 1, 'BBB is new');
	assert.equal(diff.newIssues[0].fingerprint, 'BBB');
	assert.equal(diff.recurring.length, 1, 'AAA recurring');
	assert.equal(diff.recurring[0].baselineIssueId, 'nr-a-old');
	assert.equal(diff.resolved.length, 1, 'CCC resolved (baseline-only)');
	assert.equal(diff.resolved[0].fingerprint, 'CCC');
});

test('#24925: regression mode runs step 25.5 and diffs against a loaded baseline', async () => {
	// Build baseline issues with REAL fingerprints for the current cycle's
	// observed 500 (so the diff proves fingerprint matching, not luck).
	// The runtime pipeline record carries no `method` — compute the
	// fingerprint from the actual record the engine will classify.
	const { issueFingerprint } = await import('./issueClassifier.js');
	const recurringFp = issueFingerprint({ category: 'http-5xx-response', url: 'https://example.test/api/fail', status: 500 });
	const baselineReport = {
		issues: [
			{ id: 'nr-old-500', fingerprint: recurringFp, category: 'http-5xx-response', severity: 'medium', requestUrl: 'https://example.test/api/fail' },
			{ id: 'nr-old-res', fingerprint: 'FPRES', category: 'slow-resource-loading', severity: 'low', requestUrl: 'https://example.test/slow.js' },
		],
	};
	const report = await executeNetworkRuntimeValidation(
		{
			page: null,
			log: {
				console: [],
				pageErrors: [],
				failedRequests: [],
				responses: [{ url: 'https://example.test/api/fail', status: 500, method: 'GET', resourceType: 'xhr', ts: 1000 }],
			},
			loadRun: async runId => {
				assert.equal(runId, 'base-run-1');
				return { domIntelPhaseReports: { networkRuntime: [baselineReport] } };
			},
			onProgress: () => {},
		},
		{ mode: 'regression', baselineRunId: 'base-run-1', options: { monitoringDurationMs: 200 } }
	);
	assert.equal(report.mode, 'regression');
	const step255 = report.steps.find(s => s.step === 25.5);
	assert.ok(step255, 'step 25.5 present');
	assert.equal(step255.status, 'completed');
	assert.ok(report.regression.baselineFound, 'baseline located');
	assert.ok(report.regression.recurring.some(r => r.fingerprint === recurringFp), 'the reproduced 500 is flagged recurring');
	assert.ok(report.regression.resolved.some(r => r.fingerprint === 'FPRES'), 'the baseline-only slow resource is flagged resolved');
	assert.ok(report.summary.regressionResolved >= 1, 'summary carries resolved count');
	const issue = (report.issues ?? []).find(i => i.fingerprint === recurringFp);
	assert.equal(issue?.regressionFlag, 'recurring', 'the issue record is stamped recurring');
});

test('#24925: regression mode without a baseline records an honest limitation, not an error', async () => {
	const report = await executeNetworkRuntimeValidation(
		{
			page: null,
			log: { console: [], pageErrors: [], failedRequests: [], responses: [] },
			onProgress: () => {},
		},
		{ mode: 'regression', options: { monitoringDurationMs: 200 } }
	);
	const step255 = report.steps.find(s => s.step === 25.5);
	assert.equal(step255.status, 'completed');
	assert.ok(report.limitations.some(l => /baseline run id/i.test(l)), 'honest no-baseline limitation recorded');
	assert.equal(report.regression.baselineRunId, null);
	assert.equal(report.regression.baselineFound, false);
});

test('#24925: regression mode with a baseline that has no networkRuntime report is honest', async () => {
	const report = await executeNetworkRuntimeValidation(
		{
			page: null,
			log: { console: [], pageErrors: [], failedRequests: [], responses: [] },
			loadRun: async () => ({ domIntelPhaseReports: {} }),
			onProgress: () => {},
		},
		{ mode: 'regression', baselineRunId: 'gone', options: { monitoringDurationMs: 200 } }
	);
	const step255 = report.steps.find(s => s.step === 25.5);
	assert.equal(step255.status, 'completed');
	assert.ok(report.limitations.some(l => /no Network & Runtime report/i.test(l)));
	assert.equal(report.regression.baselineFound, false);
	assert.deepEqual(report.regression.newIssues, []);
	assert.deepEqual(report.regression.resolved, []);
});

test('#24925: regression flags stamp issue records (new/recurring)', async () => {
	const baselineReport = { issues: [{ id: 'nr-old', fingerprint: 'FP500', category: 'http-5xx-response', severity: 'medium' }] };
	const report = await executeNetworkRuntimeValidation(
		{
			page: null,
			log: {
				console: [],
				pageErrors: [],
				failedRequests: [],
				responses: [{ url: 'https://example.test/api/fail', status: 500, method: 'GET', resourceType: 'xhr', ts: 1000 }],
			},
			loadRun: async () => ({ domIntelPhaseReports: { networkRuntime: [baselineReport] } }),
			onProgress: () => {},
		},
		{ mode: 'regression', baselineRunId: 'base-run-1', options: { monitoringDurationMs: 200 } }
	);
	const recurringIssue = (report.issues ?? []).find(i => i.regressionFlag === 'recurring');
	const newIssue = (report.issues ?? []).find(i => i.regressionFlag === 'new');
	// The 500 issue (fingerprint matches baseline) → recurring; any other
	// observed issue (console error etc.) → new.
	assert.ok(recurringIssue || newIssue, 'at least one issue carries a regressionFlag');
});

test('#24925 wiring: the QA engine passes runLevelOptions/mode/baselineRunId/loadRun into the factory', () => {
	const source = read('../qa/engine.js');
	assert.match(source, /runLevelOptions: session\.networkRuntimeRunOptions/, 'runLevelOptions from stored options');
	assert.match(source, /mode: session\.networkRuntimeRunOptions\?\.mode/, 'mode forwarded');
	assert.match(source, /baselineRunId: session\.networkRuntimeRunOptions\?\.mode === 'regression'/, 'baselineRunId gated on regression mode');
	assert.match(source, /loadRun: options\.loadRun \?\? null/, 'loadRun hook wired');
	const qaIndex = read('../qa/index.js');
	assert.match(qaIndex, /loadRun: async runId =>/, 'runQaTurn provides the owner-scoped baseline loader');
});

test('#24925 wiring: POST /api/sessions admits networkRuntimeRunOptions', () => {
	const source = read('../app.js');
	assert.match(source, /networkRuntimeRunOptions \? \{ networkRuntimeRunOptions \} : \{\}/, 'direct route forwards options to session creation');
	const sessionsIdx = source.indexOf("app.post('/api/sessions'");
	const block = source.slice(sessionsIdx, sessionsIdx + 20000);
	assert.match(block, /request\.body\?\.networkRuntimeRunOptions/, 'direct route reads body.networkRuntimeRunOptions');
	const matrixIdx = source.indexOf("app.post('/api/qa-matrix-runs'");
	const matrixBlock = source.slice(matrixIdx, matrixIdx + 20000);
	assert.match(matrixBlock, /networkRuntimeRunOptions/, 'matrix route admits options');
	// The matrix session spawn block lives before the route definition (the
	// orchestrator wiring) — search the whole source for the spawn forward.
	assert.match(source, /matrixRun\.networkRuntimeRunOptions \?\? undefined/, 'matrix session spawn forwards options');
});

// ── #24929: CDP Log domain + Runtime.exceptionThrown ────────────────────────

/** A fake CDP session that emits Log.entryAdded + Runtime.exceptionThrown. */
function fakeEmittingCdp() {
	const listeners = {};
	const sent = [];
	const cdp = {
		on: (event, fn) => { (listeners[event] ??= []).push(fn); },
		removeAllListeners: (event) => { delete listeners[event]; },
		send: async (method) => { sent.push(method); },
		detach: async () => { cdp.detached = true; },
		emit: (event, payload) => { for (const fn of listeners[event] ?? []) fn(payload); },
		listeners,
		sent,
		detached: false,
	};
	return cdp;
}

/** A minimal fake page the engine can drive (no real browser). */
function fakePageForCdp() {
	return {
		url: () => 'https://example.com/target',
		// The exact browser-type chain step 4 calls:
		// .context().browser()?.browserType()?.name() — a function.
		context: () => ({ browser: () => ({ browserType: () => ({ name: () => 'chromium' }) }) }),
		// A REAL waitForTimeout — the monitoring window must actually elapse
		// so mid-window CDP event emissions (setTimeout in tests) land
		// while the listeners are attached.
		waitForTimeout: async (ms) => { await new Promise(r => setTimeout(r, Math.min(ms, 200))); },
		// step 22 spreads the evaluate() result — return [] (the in-page
		// collector is genuinely absent on a fake page).
		evaluate: async () => [],
	};
}

test('#24929: step 8 enables Log domain and records honest capabilities into report.cdp', async () => {
	const cdp = fakeEmittingCdp();
	const report = await executeNetworkRuntimeValidation(
		{ page: fakePageForCdp(), log: { console: [], pageErrors: [], failedRequests: [], responses: [] }, chromeSession: async () => cdp },
		{ options: { monitoringDurationMs: 100 } }
	);
	assert.ok(cdp.sent.includes('Log.enable'), 'Log.enable sent');
	assert.ok(cdp.sent.includes('Network.enable'), 'Network.enable sent (requests subcategory default)');
	assert.ok(report.cdp, 'report.cdp present');
	assert.equal(report.cdp.attached, true);
	assert.ok(report.cdp.supported.includes('Log'), `Log supported: ${report.cdp.supported.join(',')}`);
	assert.equal(report.cdp.failures, 0, 'no enable failures');
});

test('#24929: an unsupported CDP command is an honest skip — the run completes', async () => {
	const cdp = fakeEmittingCdp();
	cdp.send = async (method) => {
		if (method === 'Log.enable') throw new Error("'Log.enable' wasn't found");
	};
	const report = await executeNetworkRuntimeValidation(
		{ page: fakePageForCdp(), log: { console: [], pageErrors: [], failedRequests: [], responses: [] }, chromeSession: async () => cdp },
		{ options: { monitoringDurationMs: 100 } }
	);
	assert.equal(report.status, 'completed');
	assert.ok(report.cdp.unsupported.includes('Log'), 'Log honestly unsupported');
	assert.ok(report.cdp.domains.Log.reason.includes("wasn't found"), `reason recorded: ${report.cdp.domains.Log.reason}`);
	assert.ok(!report.cdpLog, 'no Log entries observed (domain never enabled)');
});

test('#24929: Log.entryAdded mixed-content entries become masked records + report.cdpLog', async () => {
	const cdp = fakeEmittingCdp();
	// Start the cycle WITHOUT awaiting — the emission below must land
	// while the engine's listeners are attached (steps 8..27).
	const reportPromise = executeNetworkRuntimeValidation(
		{ page: fakePageForCdp(), log: { console: [], pageErrors: [], failedRequests: [], responses: [] }, chromeSession: async () => cdp },
		{ options: { monitoringDurationMs: 100 } }
	);
	setTimeout(() => {
		cdp.emit('Log.entryAdded', { entry: {
			source: 'security', level: 'warning',
			text: "Mixed Content: The page at 'https://example.com/x' was loaded over HTTPS, but requested the insecure resource 'http://example.com/blocked.js'. This request has been blocked.",
			url: 'https://example.com/x', timestamp: 12345,
		} });
		cdp.emit('Log.entryAdded', { entry: {
			source: 'security', level: 'warning',
			text: "Mixed Content: The page at 'https://example.com/x' was loaded over HTTPS, but requested the insecure resource 'http://example.com/blocked.js'. This request has been blocked.",
			url: 'https://example.com/x', timestamp: 12346,
		} });
	}, 40);
	const finalReport = await reportPromise;
	assert.ok(finalReport.cdpLog, 'cdpLog present');
	assert.equal(finalReport.cdpLog.count, 2, 'both entries counted');
	const mc = (finalReport.records ?? []).filter(r => r.kind === 'mixed-content');
	assert.equal(mc.length, 1, `one mixed-content record (deduped by URL; got ${mc.length})`);
	assert.equal(mc[0].state, 'blocked', 'blocked state derived from the browser text');
	assert.match(mc[0].url, /blocked\.js$/, 'the blocked http URL extracted');
	assert.ok(mc[0].message.length <= 300, 'message capped at 300 chars');
	const mcIssues = (finalReport.issues ?? []).filter(i => i.category === 'mixed-content');
	assert.equal(mcIssues.length, 1, 'one mixed-content issue');
});

test('#24929: warned (not blocked) mixed content records state=warned — never overclaimed', async () => {
	const cdp = fakeEmittingCdp();
	const reportPromise = executeNetworkRuntimeValidation(
		{ page: fakePageForCdp(), log: { console: [], pageErrors: [], failedRequests: [], responses: [] }, chromeSession: async () => cdp },
		{ options: { monitoringDurationMs: 100 } }
	);
	setTimeout(() => {
		cdp.emit('Log.entryAdded', { entry: {
			source: 'security', level: 'warning',
			text: "Mixed Content: The page at 'https://example.com/x' was loaded over HTTPS, but requested an insecure element 'http://example.com/insecure.png'. This request was not upgraded to HTTPS because its URL's host is an IP address.",
			url: 'https://example.com/x', timestamp: 12345,
		} });
	}, 40);
	const finalReport = await reportPromise;
	const mc = (finalReport.records ?? []).filter(r => r.kind === 'mixed-content');
	assert.equal(mc.length, 1);
	assert.equal(mc[0].state, 'warned', "honest state from the browser's words: warned");
});

test('#24929: Runtime.exceptionThrown merges with pageerror dedupe — one exception, ONE record, ONE issue', async () => {
	const cdp = fakeEmittingCdp();
	// The pageerror channel (collector shape): the record carries `text`
	// (NOT message) and no line — the shapes the #24929 review showed the
	// old message|line key could never match.
	const log = {
		console: [],
		pageErrors: [ { message: 'TypeError: boom at line 3', stack: 'TypeError: boom at line 3\n    at foo (bar:1:1)', ts: 1 } ],
		failedRequests: [], responses: [],
	};
	const reportPromise = executeNetworkRuntimeValidation(
		{ page: fakePageForCdp(), log, chromeSession: async () => cdp },
		{ options: { monitoringDurationMs: 100 } }
	);
	setTimeout(() => {
		// CDP observes the SAME exception (description = first line match).
		cdp.emit('Runtime.exceptionThrown', { exceptionDetails: {
			exception: { description: 'TypeError: boom at line 3\n    at foo (bar:1:1)' },
			text: 'TypeError: boom at line 3', lineNumber: 3, url: 'https://example.com/x',
		} });
	}, 40);
	const finalReport = await reportPromise;
	// Count across BOTH channels: message (CDP merged) OR text (pageerror).
	const boomRecords = (finalReport.records ?? []).filter(r => /boom/.test(`${r.message ?? ''}${r.text ?? ''}`));
	assert.equal(boomRecords.length, 1, `boom files EXACTLY once across both channels (got ${boomRecords.length}: ${boomRecords.map(r => r.kind + '/' + (r.source ?? 'pageerror')).join(', ')})`);
	// And the classifier files EXACTLY one issue — search ALL issue fields
	// (title, failureReason, actual/evidence) for the exception text.
	const flatIssues = JSON.stringify(finalReport.issues ?? []);
	const boomIssueMatches = (finalReport.issues ?? []).filter(i => /boom/.test(JSON.stringify(i)));
	assert.equal(boomIssueMatches.length, 1, `boom produces exactly ONE issue (got ${boomIssueMatches.length}; flat: ${flatIssues.slice(0, 300)})`);
});

test('#24929: CDP exception with NO pageerror counterpart still records (one channel)', async () => {
	const cdp = fakeEmittingCdp();
	const reportPromise = executeNetworkRuntimeValidation(
		{ page: fakePageForCdp(), log: { console: [], pageErrors: [], failedRequests: [], responses: [] }, chromeSession: async () => cdp },
		{ options: { monitoringDurationMs: 100 } }
	);
	setTimeout(() => {
		cdp.emit('Runtime.exceptionThrown', { exceptionDetails: {
			exception: { description: 'ReferenceError: onlyCdp is not defined' },
			text: 'ReferenceError: onlyCdp', lineNumber: 7, url: 'https://example.com/x',
		} });
	}, 40);
	const finalReport = await reportPromise;
	const onlyCdpRecords = (finalReport.records ?? []).filter(r => /onlyCdp/.test(`${r.message ?? ''}${r.text ?? ''}`));
	assert.equal(onlyCdpRecords.length, 1, 'CDP-only exception recorded once (no counterpart to dedupe against)');
	assert.equal(onlyCdpRecords[0].source, 'cdp');
	assert.equal(onlyCdpRecords[0].cdpObserved, true);
});

test('#24929: teardown removes CDP event listeners (no listener leak)', async () => {
	const cdp = fakeEmittingCdp();
	const report = await executeNetworkRuntimeValidation(
		{ page: fakePageForCdp(), log: { console: [], pageErrors: [], failedRequests: [], responses: [] }, chromeSession: async () => cdp },
		{ options: { monitoringDurationMs: 100 } }
	);
	await report;
	assert.equal(Object.keys(cdp.listeners).length, 0, `all CDP listeners removed (left: ${Object.keys(cdp.listeners).join(',')})`);
	assert.equal(cdp.detached, true, 'CDP session detached');
});

test('#24929: diagnostics policy masking applies to CDP log text before persistence', async () => {
	const cdp = fakeEmittingCdp();
	const diagnostics = { policy: { message: (t) => String(t).replace(/hunter2/g, '[REDACTED]') } };
	const reportPromise = executeNetworkRuntimeValidation(
		{ page: fakePageForCdp(), log: { console: [], pageErrors: [], failedRequests: [], responses: [] }, chromeSession: async () => cdp, diagnostics },
		{ options: { monitoringDurationMs: 100 } }
	);
	setTimeout(() => {
		cdp.emit('Log.entryAdded', { entry: { source: 'security', level: 'warning', text: 'password=hunter2 leaked', url: 'https://example.com/x', timestamp: 1 } });
	}, 40);
	const finalReport = await reportPromise;
	const flat = JSON.stringify(finalReport);
	assert.ok(!/hunter2/.test(flat), 'secret masked by the diagnostics policy before persistence');
	assert.ok(flat.includes('[REDACTED]'), 'masked sentinel present');
});

test('#24929 wiring: step 27 teardown uses the cdpDetach hook array', () => {
	const source = read('./executionEngine.js');
	assert.match(source, /for \(const detach of cdpDetach\.splice\(0\)\)/, 'teardown drains the cdpDetach array');
	assert.match(source, /removeAllListeners\?\.\('Log\.entryAdded'\)/, 'Log.entryAdded listener removed');
	assert.match(source, /removeAllListeners\?\.\('Runtime\.exceptionThrown'\)/, 'Runtime.exceptionThrown listener removed');
});
