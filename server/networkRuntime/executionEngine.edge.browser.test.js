/**
 * PHASE 10N #24354 — REAL Microsoft Edge session test for the Network &
 * Runtime execution engine.
 *
 * Gated on QASE_RUN_BROWSER_TESTS=1 AND NODE_ENV=test like all browser
 * suites. Launches the ACTUAL Edge binary (the localBrowserRegistry path)
 * through chromium.launch({ executablePath }) — exactly how qa/browser.js
 * runs Edge — against the runtime fixture server, then executes the full
 * 28-step engine (24.5 = API response validation) and verifies:
 *   - every step reports completed/skipped honestly (no fabricated data)
 *   - real console errors / failed requests / responses are classified
 *   - the monitor is disposed and the CDP session detached (teardown
 *     VERIFIED — page.listenerCount back to baseline)
 *   - the engine does not leave duplicate listeners on the page
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { startFixtureServer } from '../runtime/fixtures.js';
import { executeNetworkRuntimeValidation } from './executionEngine.js';
import { installWebVitalsCollector, readWebVitals, disposeWebVitalsCollector } from './webVitals.js';

const RUN_BROWSER = process.env.QASE_RUN_BROWSER_TESTS === '1' && process.env.NODE_ENV === 'test';
const ORIGIN = `http://127.0.0.1:${process.env.QASE_RUNTIME_FIXTURE_PORT ?? 3317}`;
const EDGE_BINARY = '/workspace/.local-browsers/edge/opt/microsoft/msedge/microsoft-edge';

/** openPage's exact listener set (qa/browser.js) — the QA monitor's log shape. */
function wirePageLog(page) {
	const log = { console: [], pageErrors: [], failedRequests: [], responses: [], dialogs: [], websockets: [], mainResponse: undefined };
	const push = (list, item) => { if (list.length < 400) list.push(item); };
	page.on('console', message => {
		if (['error', 'warning'].includes(message.type())) push(log.console, { type: message.type(), text: message.text().slice(0, 1000), location: message.location()?.url, ts: Date.now() });
	});
	page.on('pageerror', error => push(log.pageErrors, { message: String(error?.message ?? error).slice(0, 1000), stack: String(error?.stack ?? '').slice(0, 2000), ts: Date.now() }));
	page.on('requestfailed', request => {
		const failure = request.failure()?.errorText ?? 'failed';
		if (failure.includes('ERR_BLOCKED_BY_CLIENT') || /blocked/i.test(failure)) return;
		push(log.failedRequests, { url: request.url(), method: request.method(), resourceType: request.resourceType(), failure, ts: Date.now() });
	});
	page.on('response', response => {
		const request = response.request();
		// #24357: contentType rides the record (production shape,
		// runtimeDiagnostics.js) — needed by the streaming + API validators.
		let contentType;
		try { contentType = response.headers()['content-type'] ?? undefined; } catch { contentType = undefined; }
		push(log.responses, { url: response.url(), status: response.status(), method: request.method(), resourceType: request.resourceType(), contentType, ts: Date.now() });
	});
	return log;
}

test('#24354 Edge full-scan: 28 steps on a REAL Microsoft Edge session', { skip: !RUN_BROWSER ? 'browser tests gated' : false, timeout: 120000 }, async () => {
	const server = await startFixtureServer();
	const { chromium } = await import('playwright');
	const browser = await chromium.launch({ executablePath: EDGE_BINARY });
	const page = await browser.newPage();
	try {
		const log = wirePageLog(page);
		await page.goto(`${ORIGIN}/runtime-errors`, { waitUntil: 'domcontentloaded' });
		const listenerBaseline = page.listenerCount('console');

		const progress = [];
		const report = await executeNetworkRuntimeValidation(
			{
				page,
				log,
				chromeSession: () => page.context().newCDPSession(page),
				session: { id: 'p10n-edge-1' },
				onProgress: s => progress.push(s.step),
			},
			{ options: { monitoringDurationMs: 1200 } }
		);

		// Structure: all 27 steps reported, none fabricated.
		assert.equal(report.steps.length, 28);
		assert.deepEqual(progress, [1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,24.5,25,26,27]);
		const completed = report.steps.filter(s => s.status === 'completed').length;
		assert.ok(completed >= 24, `most steps completed on Edge (got ${completed})`);
		const stepNames = report.steps.map(s => s.name);
		assert.ok(stepNames.includes('verify Edge browser session'));
		assert.ok(stepNames.includes('teardown (verified)'));

		// The Edge session is real: step 4 records the actual engine.
		const step4 = report.steps.find(s => s.step === 4);
		assert.equal(step4.status, 'completed');
		assert.match(step4.detail, /chromium/i);

		// CDP attached on Edge (Chromium channel).
		const step7 = report.steps.find(s => s.step === 7);
		assert.equal(step7.status, 'completed');
		assert.match(step7.detail, /CDP session attached/);

		// Real diagnostics classified from the live page: the fixture page
		// console.errors and makes a failing fetch.
		const step12 = report.steps.find(s => s.step === 12);
		assert.match(step12.detail, /[1-9]\d* console entries/);
		assert.ok((report.records?.length ?? 0) >= 1, `records classified from the real Edge session (got ${report.records?.length})`);

		// Teardown VERIFIED: monitor disposed, CDP detached, listeners back to baseline.
		const step27 = report.steps.find(s => s.step === 27);
		assert.equal(step27.status, 'completed');
		assert.match(step27.detail, /monitor=disposed/);
		assert.match(step27.detail, /cdp=detached/);
		assert.equal(page.listenerCount('console'), listenerBaseline, 'no duplicate console listeners left behind');

		// Monitor state disposed, coverage recorded.
		assert.equal(report.monitor.state, 'disposed');
		assert.ok(report.monitor.providers.includes('in-page'));
	} finally {
		await page.close().catch(() => {});
		await browser.close().catch(() => {});
		await server.close();
	}
});

test('#24355 Edge web-vitals: FCP/LCP/CLS collected on a REAL Edge session (lab-marked)', { skip: !RUN_BROWSER ? 'browser tests gated' : false, timeout: 120000 }, async () => {
	const server = await startFixtureServer();
	const { chromium } = await import('playwright');
	const browser = await chromium.launch({ executablePath: EDGE_BINARY });
	const page = await browser.newPage();
	try {
		// Vitals must be installed BEFORE navigation to observe paint.
		await page.addInitScript({ content: undefined }).catch(() => {});
		await page.goto(`${ORIGIN}/phase10n-vitals`, { waitUntil: 'domcontentloaded' });
		// Install AFTER navigation still sees paint entries (buffered) but
		// LCP/CLS observers attach live — wait for the shift to happen.
		const installed = await installWebVitalsCollector(page);
		assert.equal(installed.installed, true);
		await page.waitForTimeout(1200);
		const vitals = await readWebVitals(page);
		assert.ok(vitals, 'vitals snapshot exists');
		// FCP: paint entries are buffered and readable.
		assert.ok(vitals.paint?.fcpMs >= 0, `FCP collected (${vitals.paint?.fcpMs}ms)`);
		assert.equal(typeof vitals.paint.fcpMs, 'number');
		// LCP: the h1 + img should produce a candidate.
		assert.ok(vitals.lcp?.value >= 0, `LCP collected (${vitals.lcp?.value}ms)`);
		// CLS: the fixture moves an element after paint.
		assert.ok(vitals.cls !== null && vitals.cls.value >= 0, 'CLS collected');
		// Navigation timing.
		assert.ok(vitals.navigation, 'navigation timing collected');
		assert.ok(vitals.navigation.ttfbMs >= 0);
		// INP: no interaction in this window → honest null, not fabricated.
		assert.equal(vitals.inp?.value, null);
		// Support flags recorded honestly.
		assert.equal(vitals.support.paint, true);
		assert.equal(vitals.support.lcp, true);
		// Dispose verified.
		const disposed = await disposeWebVitalsCollector(page);
		assert.equal(disposed.disposed, true);
		const after = await page.evaluate(() => Boolean(window.__qaseVitals));
		assert.equal(after, false, 'vitals collector removed from the page');
	} finally {
		await page.close().catch(() => {});
		await browser.close().catch(() => {});
		await server.close();
	}
});

test('#24355 Edge full engine: performance subcategories collect vitals + resource sizes on REAL Edge', { skip: !RUN_BROWSER ? 'browser tests gated' : false, timeout: 120000 }, async () => {
	const server = await startFixtureServer();
	const { chromium } = await import('playwright');
	const browser = await chromium.launch({ executablePath: EDGE_BINARY });
	const page = await browser.newPage();
	try {
		const log = wirePageLog(page);
		await page.goto(`${ORIGIN}/phase10n-vitals`, { waitUntil: 'domcontentloaded' });
		const report = await executeNetworkRuntimeValidation(
			{ page, log, session: { id: 'p10n-vitals-1' } },
			{
				subcategorySelection: ['network-performance', 'page-loading-performance', 'resource-size'],
				options: { monitoringDurationMs: 1500, largeResourceBytes: 50_000 },
			}
		);
		// Step 23 now collects REAL vitals.
		const step23 = report.steps.find(s => s.step === 23);
		assert.equal(step23.status, 'completed');
		assert.match(step23.detail, /fcp|lcp|cls/, `vitals collected (${step23.detail})`);
		assert.ok(report.webVitals, 'webVitals block on the report');
		assert.equal(report.webVitals.lab, true);
		// Step 24 analyzes real resource timing entries from the page.
		const step24 = report.steps.find(s => s.step === 24);
		assert.equal(step24.status, 'completed');
		assert.match(step24.detail, /resources analyzed|no resource timing/);
		if (report.resourceSizes?.analyzed > 0) {
			assert.ok(report.resourceSizes.thresholds.largeResourceBytes === 50_000, 'custom threshold used');
		}
		// Teardown still verified with vitals disposal.
		const step27 = report.steps.find(s => s.step === 27);
		assert.match(step27.detail, /monitor=disposed/);
	} finally {
		await page.close().catch(() => {});
		await browser.close().catch(() => {});
		await server.close();
	}
});

test('#24356 Edge WebSocket lifecycle: real sockets classified, no payloads stored', { skip: !RUN_BROWSER ? 'browser tests gated' : false, timeout: 120000 }, async () => {
	const server = await startFixtureServer();
	const { chromium } = await import('playwright');
	const browser = await chromium.launch({ executablePath: EDGE_BINARY });
	const page = await browser.newPage();
	try {
		const log = wirePageLog(page);
		// wirePageLog has no websocket listener — the QA monitor (browser.js)
		// owns that category; replicate its exact capture shape here.
		page.on('websocket', socket => {
			const entry = { url: socket.url(), frames: 0, errors: [], closedAt: undefined, openedAt: Date.now() };
			log.websockets.push(entry);
			socket.on('framereceived', () => { entry.frames++; });
			socket.on('framesent', () => { entry.frames++; });
			socket.on('socketerror', error => { if (entry.errors.length < 5) entry.errors.push(String(error)); });
			socket.on('close', () => { entry.closedAt = Date.now(); });
		});
		await page.goto(`${ORIGIN}/phase10n-ws`, { waitUntil: 'domcontentloaded' });
		await page.waitForTimeout(2000); // both sockets settle (echo pings, rejected closes)

		const report = await executeNetworkRuntimeValidation(
			{ page, log, session: { id: 'p10n-ws-1' } },
			{ subcategorySelection: ['websocket-monitoring', 'streaming-monitoring'], options: { monitoringDurationMs: 800 } }
		);
		assert.ok(log.websockets.length >= 2, `both fixture sockets captured (got ${log.websockets.length})`);
		assert.ok(report.websockets, 'websocket analysis on the report');
		assert.ok(report.websockets.totalSockets >= 2, `totalSockets counted (${report.websockets.totalSockets})`);
		// The /rejected socket fails the handshake → failure finding.
		assert.ok(report.websockets.findings.length >= 1, `failure finding produced (got ${report.websockets.findings.length})`);
		assert.ok(report.websockets.findings.some(f => f.kind === 'websocket-connection-failure'));
		// No payloads stored anywhere — frames counted only.
		for (const socket of report.websockets.sockets) {
			assert.equal(socket.payload, undefined);
			assert.ok(!('messages' in socket));
		}
		const step21 = report.steps.find(s => s.step === 21);
		assert.equal(step21.status, 'completed');
		assert.match(step21.detail, /websocket/);
	} finally {
		await page.close().catch(() => {});
		await browser.close().catch(() => {});
		await server.close();
	}
});

test('#24356 Edge SSE: real text/event-stream stream captured, never a timeout', { skip: !RUN_BROWSER ? 'browser tests gated' : false, timeout: 120000 }, async () => {
	const server = await startFixtureServer();
	const { chromium } = await import('playwright');
	const browser = await chromium.launch({ executablePath: EDGE_BINARY });
	const page = await browser.newPage();
	try {
		const log = wirePageLog(page);
		// wirePageLog now captures contentType for every response (production
		// shape) — no separate listener needed for the SSE stream.
		await page.goto(`${ORIGIN}/phase10n-sse`, { waitUntil: 'domcontentloaded' });
		await page.waitForTimeout(2500); // stream ticks; stays open

		const report = await executeNetworkRuntimeValidation(
			{ page, log, session: { id: 'p10n-sse-1' } },
			{ subcategorySelection: ['streaming-monitoring', 'websocket-monitoring'], options: { monitoringDurationMs: 800, streamDurationMs: 1000 } }
		);
		assert.ok(report.streaming, 'streaming analysis on the report');
		assert.ok(report.streaming.streamCount >= 1, `stream captured (${report.streaming.streamCount})`);
		const sseStream = report.streaming.streams.find(s => s.kind === 'sse');
		assert.ok(sseStream, 'SSE stream classified');
		assert.equal(sseStream.contentType, 'text/event-stream');
		// The stream is still open at drain time — NEVER a timeout finding.
		assert.equal(report.streaming.findings.filter(f => /timeout/i.test(f.kind ?? '')).length, 0);
		const step22 = report.steps.find(s => s.step === 22);
		assert.equal(step22.status, 'completed');
		assert.match(step22.detail, /stream/);
	} finally {
		await page.close().catch(() => {});
		await browser.close().catch(() => {});
		await server.close();
	}
});

test('#24357 Edge API validation: real responses against configured expectations', { skip: !RUN_BROWSER ? 'browser tests gated' : false, timeout: 120000 }, async () => {
	const server = await startFixtureServer();
	const { chromium } = await import('playwright');
	const browser = await chromium.launch({ executablePath: EDGE_BINARY });
	const page = await browser.newPage();
	try {
		const log = wirePageLog(page);
		await page.goto(`${ORIGIN}/phase10n-vitals`, { waitUntil: 'domcontentloaded' });
		await page.waitForTimeout(1500); // /api/ok + /api/large fire

		const report = await executeNetworkRuntimeValidation(
			{ page, log, session: { id: 'p10n-api-1' } },
			{
				subcategorySelection: ['api-response-validation'],
				apiExpectations: [
					{ id: 'api-ok', url: `${ORIGIN}/api/ok`, expectedStatuses: [200], expectedContentType: 'application/json', expectedFields: { ok: 'boolean' } },
					{ id: 'api-missing', url: `${ORIGIN}/api/never-called`, expectedStatuses: [200] },
				],
				options: { monitoringDurationMs: 500 },
			}
		);
		assert.ok(report.apiValidation, 'api validation analysis on the report');
		assert.equal(report.apiValidation.configured, 2);
		// /api/ok observed → validated against status + content type + fields.
		assert.ok(report.apiValidation.results.some(r => r.expectationId === 'api-ok' && r.status === 'pass'), `api-ok pass (results: ${JSON.stringify(report.apiValidation.results.map(r => [r.expectationId, r.status, r.checks]))})`);
		// /api/never-called never fired → honest not-observed, no finding.
		const missing = report.apiValidation.results.find(r => r.expectationId === 'api-missing');
		assert.equal(missing.status, 'not-observed');
		assert.equal(report.apiValidation.findings.filter(f => f.expectationId === 'api-missing' || /never-called/.test(f.evidence?.urlPath ?? '')).length, 0);
		// No response body stored anywhere.
		const flat = JSON.stringify(report.apiValidation);
		assert.ok(!/"body"\s*:/.test(flat) && !/responseBody/.test(flat), 'no body fields persisted');
		const step245 = report.steps.find(s => s.step === 24.5);
		assert.equal(step245.status, 'completed');
		assert.match(step245.detail, /expectation/);
	} finally {
		await page.close().catch(() => {});
		await browser.close().catch(() => {});
		await server.close();
	}
});

test('#24358 Edge issues: real failures produce classified §12 issue records (5xx never Critical)', { skip: !RUN_BROWSER ? 'browser tests gated' : false, timeout: 120000 }, async () => {
	const server = await startFixtureServer();
	const { chromium } = await import('playwright');
	const browser = await chromium.launch({ executablePath: EDGE_BINARY });
	const page = await browser.newPage();
	try {
		const log = wirePageLog(page);
		await page.goto(`${ORIGIN}/runtime-errors`, { waitUntil: 'domcontentloaded' });
		await page.waitForTimeout(1200); // fixture fires failing/4xx/5xx requests + console errors

		const report = await executeNetworkRuntimeValidation(
			{ page, log, session: { id: 'p10n-issues-1' } },
			{ options: { monitoringDurationMs: 800 } }
		);
		assert.ok(Array.isArray(report.issues), 'issues array on the report');
		// Real fixture failures classify into the §12 vocabulary.
		const categories = report.issues.map(i => i.category);
		assert.ok(categories.length >= 1, `at least one issue (got: ${categories.join(',') || 'none'})`);
		for (const issue of report.issues) {
			// Full §12 field set present (honest absence where N/A, never fabricated).
			assert.match(issue.id, /^nr-/);
			assert.ok(issue.browser?.name, 'browser name');
			assert.equal(issue.severity in { critical: 1, high: 1, medium: 1, low: 1, info: 1 }, true);
			assert.ok(issue.detectedAt);
			assert.ok(issue.fingerprint);
			// Impact-based severity: a 5xx is never Critical.
			if (issue.category === 'http-5xx-response') assert.notEqual(issue.severity, 'critical');
			// No intentional auth/cancelled items leaked into issues.
			assert.notEqual(issue.status, 401);
			assert.notEqual(issue.status, 403);
		}
		// Duplicates merged by fingerprint.
		const fingerprints = report.issues.map(i => i.fingerprint);
		assert.equal(new Set(fingerprints).size, fingerprints.length, 'no duplicate fingerprints');
	} finally {
		await page.close().catch(() => {});
		await browser.close().catch(() => {});
		await server.close();
	}
});

test('#24354 Edge selected-categories: subcategory narrowing on a REAL Edge session', { skip: !RUN_BROWSER ? 'browser tests gated' : false, timeout: 120000 }, async () => {
	const server = await startFixtureServer();
	const { chromium } = await import('playwright');
	const browser = await chromium.launch({ executablePath: EDGE_BINARY });
	const page = await browser.newPage();
	try {
		const log = wirePageLog(page);
		await page.goto(`${ORIGIN}/phase10-matrix`, { waitUntil: 'domcontentloaded' });
		const report = await executeNetworkRuntimeValidation(
			{ page, log, session: { id: 'p10n-edge-2' } },
			{ subcategorySelection: ['console-error', 'uncaught-exception'], options: { monitoringDurationMs: 900 } }
		);
		assert.deepEqual(report.subcategoryIds, ['console-error', 'uncaught-exception']);
		// Performance steps honestly skipped — not selected.
		const perf = report.steps.find(s => s.name.startsWith('analyze network performance'));
		assert.equal(perf.status, 'skipped');
		const teardown = report.steps.find(s => s.step === 27);
		assert.equal(teardown.status, 'completed');
		assert.match(teardown.detail, /monitor=disposed/);
	} finally {
		await page.close().catch(() => {});
		await browser.close().catch(() => {});
		await server.close();
	}
});
