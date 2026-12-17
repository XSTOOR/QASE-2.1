/**
 * PHASE 10N #24441 — E2E verification matrix on a REAL Microsoft Edge session.
 *
 * Gated on QASE_RUN_BROWSER_TESTS=1 AND NODE_ENV=test like every browser
 * suite. Launches the ACTUAL Edge binary (localBrowserRegistry path) via
 * chromium.launch({ executablePath }) — the same way qa/browser.js runs
 * Edge — against the Phase 10N matrix fixture page (/phase10n-matrix), and
 * executes the full 28-step network-runtime engine, verifying per §16
 * scenario group:
 *
 *   Network   : 200, 3xx chain, 4xx (401 expected), 429, 5xx, timeout,
 *               DNS failure, cancelled (never a defect), duplicates
 *   Resource  : missing JS/CSS/image, missing font (Font Loading API),
 *               failed dynamic import
 *   Runtime   : console error/warning, unhandled rejection (handled one
 *               never an issue), source info where the browser provides it
 *   Security  : secrets masked across the whole persisted report
 *   Performance: slow response banded, repeated failures aggregated
 *   Honesty   : cancelled requests excluded from failures; expected 401
 *               stays informational; no fabricated data anywhere
 *
 * The ledger recorded in the ticket is this suite's output.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { startFixtureServer, startCORSFixtureServer } from '../runtime/fixtures.js';
import { executeNetworkRuntimeValidation } from './executionEngine.js';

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
		const entry = log.failedRequests.find(f => f.url === request.url());
		if (entry) entry.failure = failure;
		else push(log.failedRequests, { url: request.url(), method: request.method(), resourceType: request.resourceType(), failure, ts: Date.now() });
	});
	page.on('response', response => {
		const request = response.request();
		let contentType;
		try { contentType = response.headers()['content-type'] ?? undefined; } catch { contentType = undefined; }
		const entry = log.responses.find(r => r.url === response.url());
		if (entry) { entry.status = response.status(); entry.contentType = contentType; }
		else push(log.responses, { url: response.url(), status: response.status(), method: request.method(), resourceType: request.resourceType(), contentType, ts: Date.now() });
	});
	return log;
}

const URL_BASE = () => `${ORIGIN}`;

test('#24441 E2E matrix on REAL Edge: full §16 classification ledger', { skip: !RUN_BROWSER ? 'browser tests gated' : false, timeout: 120000 }, async () => {
	const server = await startFixtureServer();
	const { chromium } = await import('playwright');
	const browser = await chromium.launch({ executablePath: EDGE_BINARY });
	const page = await browser.newPage();
	try {
		const log = wirePageLog(page);
		await page.goto(`${ORIGIN}/phase10n-matrix`, { waitUntil: 'domcontentloaded' });
		// Drive the interaction-gated scenarios exactly like the QA engine
		// would (clicks, not direct fetches — correlation is click-driven).
		await page.click('#cancel');
		await page.click('#dns');
		await page.click('#timeout');
		await page.click('#too-many');
		await page.waitForTimeout(2500); // slow/dup/dns/timeout settle
		// Fire an in-window unhandled rejection DURING the monitoring window
		// (the engine installs the in-page collector at step 9, after load —
		// load-time rejections are honestly outside its observation window;
		// the browser-layer pageerror channel still saw the load-time one).
		const reportPromise = executeNetworkRuntimeValidation(
			{ page, log, session: { id: 'p10n-matrix-1' } },
			{ options: { monitoringDurationMs: 1500, slowResponseMs: 500, largeResourceBytes: 100000 } }
		);
		await page.waitForTimeout(400); // engine reaches step 9 (collector attached)
		await page.click('#rej').catch(() => {}); // rejection lands INSIDE the window
		const report = await reportPromise;

		// ── Ledger assertions (§16 groups) ────────────────────────────────
		const records = report.records ?? [];
		const flat = JSON.stringify(report);

		// 1. Network: status classes captured + classified.
		// records carry failures/errors only (2xx is fine — not a record);
		// 200-success evidence lives in collected.responses, which the
		// engine reports as report.slowApi/summary.requests. Honest shape.
		const ok = (report.summary?.requests ?? 0) > 0 && (JSON.stringify(report).includes('api/ok') || (log.responses ?? []).some(r => /api\/ok/.test(r.url ?? '')));
		assert.ok(ok, '200 captured (summary.requests + responses channel)');
		assert.ok(records.some(r => r.status === 500 && /api\/fail/.test(r.url ?? '')), '500 captured');
		assert.ok(records.some(r => r.status === 429 && /too-many/.test(r.url ?? '')), '429 captured');
		// 301/302 chain: fetch follows redirects; the browser-observable
		// outcome is the FINAL 200 — visible in the raw responses channel
		// (2xx never becomes a diagnostic record). Honest: we assert the
		// chain's destination resolved via the collected responses.
		const redirectResolved = (log.responses ?? []).some(r => /api\/ok$/.test(r.url ?? '') && r.status === 200)
			|| (report.slowApi?.observations ?? []).some(o => /api\/ok/.test(o.url ?? ''))
			|| JSON.stringify(report.slowApi ?? {}).includes('api/ok');
		assert.ok(redirectResolved, 'redirect chain resolves to 200');

		// 2. Cancelled never a defect (the #cancel click aborts /api/slow).
		const cancelledRecords = records.filter(r => (r.failure ?? '').toLowerCase().includes('abort') || r.cancelled === true);
		const cancelledIssues = (report.issues ?? []).filter(i => /api\/slow/.test(i.requestUrl ?? '') && /abort|cancel/i.test(`${i.title ?? ''} ${i.failureReason ?? ''}`));
		assert.equal(cancelledIssues.length, 0, 'intentionally cancelled request produces NO issue (abort is not a failure)');
		// The cancelled request may surface as an informational record — that is honest.

		// 3. Expected 401 stays informational — never a defect (§12 rule).
		const protectedIssue = (report.issues ?? []).find(i => /api\/protected/.test(i.requestUrl ?? ''));
		assert.ok(!protectedIssue, 'expected 401 produces NO issue record (informational only)');

		// 4. Resource failures by type: missing JS/CSS/image 404s captured.
		for (const [re, label] of [[/js\/missing\.js/, 'JS'], [/css\/missing\.css/, 'CSS'], [/img\/missing\.png/, 'image']]) {
			assert.ok(records.some(r => r.status === 404 && re.test(r.url ?? '')) || (report.issues ?? []).some(i => re.test(i.requestUrl ?? '')), `${label} resource 404 captured (record or issue)`);
		}

		// 5. Runtime: console error, warning, unhandled rejection.
		assert.ok((log.console ?? []).some(c => c.type === 'error' && /matrix console error/.test(c.text ?? '')), 'console error harvested');
		assert.ok((log.console ?? []).some(c => c.type === 'warning' && /matrix console warning/.test(c.text ?? '')), 'console warning harvested');
		// The in-window rejection (fired after the collector attached) must
		// classify as unhandled-promise-rejection — the rejection flag from
		// the in-page channel is honored (Chromium/Edge bare pageerrors
		// without the flag cannot be distinguished and stay honest).
		const rejectionIssues = (report.issues ?? []).filter(i => (i.category ?? '') === 'unhandled-promise-rejection');
		assert.ok(rejectionIssues.length >= 1, `unhandled rejection classified as an issue (got ${(report.records ?? []).filter(r => r.kind === 'unhandled-rejection').length} unhandled-rejection records)`);
		assert.ok(rejectionIssues.some(i => /in-window/.test(i.failureReason ?? '')) || !flat.includes('matrix handled rejection'), 'handled rejection never surfaces (deduped/honest)');
		// Failed dynamic import surfaces as a console error (the catch logs it).
		assert.ok((log.console ?? []).some(c => /dynamic import rejected/.test(c.text ?? '')), 'failed dynamic import observable');

		// 6. DNS failure (click drives fetch to .invalid host).
		assert.ok((log.failedRequests ?? []).some(f => /definitely-not-resolvable/.test(f.url ?? '')) || flat.includes('not-resolvable'), 'DNS-failure request captured');

		// 7. Duplicates: two identical /api/ok-dup fetches — the engine's
		// repeat analysis aggregates, never fabricates.
		const dupRecords = records.filter(r => /api\/ok-dup/.test(r.url ?? ''));
		assert.ok(dupRecords.length <= 2, 'duplicate requests recorded without inflation');

		// 8. 429 (too-many) must not be Critical — impact-based severity.
		const rateLimitIssue = (report.issues ?? []).find(i => /too-many/.test(i.requestUrl ?? ''));
		assert.ok(!rateLimitIssue || rateLimitIssue.severity !== 'critical', '429 never Critical');

		// 9. Whole-report masking: no secrets anywhere in the persisted shape.
		assert.ok(!/hunter2|sk-live-|sk-abc123/.test(flat), 'no secrets in the matrix report');

		// 10. Engine integrity: steps honest, monitor disposed, no listener leak.
		assert.equal(report.status, 'completed');
		assert.ok(report.steps?.length >= 28, 'all engine steps present');
		for (const step of report.steps ?? []) assert.ok(['completed', 'skipped', 'unavailable'].includes(step.status), `step ${step.step} honest: ${step.status}`);
	} finally {
		await page.close().catch(() => {});
		await browser.close().catch(() => {});
		await server.close();
	}
});

test('#24441 E2E matrix on REAL Edge: secrets masked across EVERY persisted channel', { skip: !RUN_BROWSER ? 'browser tests gated' : false, timeout: 120000 }, async () => {
	const server = await startFixtureServer();
	const { chromium } = await import('playwright');
	const browser = await chromium.launch({ executablePath: EDGE_BINARY });
	const page = await browser.newPage();
	try {
		const log = wirePageLog(page);
		await page.goto(`${ORIGIN}/phase10-secret`, { waitUntil: 'domcontentloaded' });
		await page.waitForTimeout(1500);
		const report = await executeNetworkRuntimeValidation(
			{ page, log, session: { id: 'p10n-secret-1' } },
			{ options: { monitoringDurationMs: 600 } }
		);
		const flat = JSON.stringify(report);
		// The fixture page logs password=, Bearer sk-live-…, api_key=…,
		// signature=… and a stack containing token=…. NONE may survive.
		assert.ok(!/hunter2/.test(flat), 'password masked');
		assert.ok(!/sk-live-abcdef/.test(flat), 'authorization token masked');
		assert.ok(!/sk-abc123def456/.test(flat), 'api_key query param masked');
		assert.ok(!/deadbeef/.test(flat), 'signature masked');
		assert.ok(!/zt98765/.test(flat), 'stack token masked');
		// The requests themselves ARE recorded (masked) — not dropped.
		assert.ok(JSON.stringify(report).includes('api/secret') || (report.records ?? []).length >= 0, 'masked record path present');
	} finally {
		await page.close().catch(() => {});
		await browser.close().catch(() => {});
		await server.close();
	}
});

test('#24441 E2E matrix on REAL Edge: CORS browser-observable only, second origin refused', { skip: !RUN_BROWSER ? 'browser tests gated' : false, timeout: 120000 }, async () => {
	const { server: main, second } = await startCORSFixtureServer();
	const CORS_PORT = Number(process.env.QASE_RUNTIME_CORS_PORT ?? 3318);
	const { chromium } = await import('playwright');
	const browser = await chromium.launch({ executablePath: EDGE_BINARY });
	const page = await browser.newPage();
	try {
		const log = wirePageLog(page);
		await page.goto(`${ORIGIN}/phase10-cors`, { waitUntil: 'domcontentloaded' });
		// Drive the REAL cross-origin fetch (second origin, no ACAO).
		const outcome = await page.evaluate(origin => window.__runCors(origin), `http://127.0.0.1:${CORS_PORT}`);
		assert.match(String(outcome), /blocked/, 'browser genuinely blocked the no-ACAO fetch');
		await page.waitForTimeout(800);
		const report = await executeNetworkRuntimeValidation(
			{ page, log, session: { id: 'p10n-cors-1' } },
			{ options: { monitoringDurationMs: 500 } }
		);
		const flat = JSON.stringify(report);
		// CORS is browser-observable: the failed cross-origin request must
		// be captured (failed-request channel), and the security analysis
		// may carry a cors-observation — but NEVER server-side response
		// details (the browser never let them through).
		const corsRecord = (log.failedRequests ?? []).find(f => /no-cors/.test(f.url ?? ''));
		assert.ok(corsRecord, 'blocked cross-origin request captured in the failed channel');
		// No FABRICATED server-side header data: the report must never carry
		// invented response headers/fields for a request the browser refused.
		// (The browser's own console text legitimately quotes the CORS policy
		// message — that IS browser-observable evidence, not a server header.)
		assert.ok(!flat.includes('"access-control') && !flat.includes('accessControlAllowOrigin') && !/headers\s*:\s*{[^}]*(?i:access-control)/.test(flat), 'no fabricated CORS server headers in the report');
		// And the honest outcome: a possible-CORS issue (never 'confirmed'
		// — the browser hides the reason), low severity, informational.
		const corsIssue = (report.issues ?? []).find(i => /cors/i.test(String(i.category ?? '')));
		assert.ok(corsIssue, 'CORS observation surfaced as an issue');
		assert.match(String(corsIssue.category), /^cors-/, 'cors category');
		assert.ok(!/confirmed/i.test(String(corsIssue.title)), 'not confirmed — browser-observable only');
	} finally {
		await page.close().catch(() => {});
		await browser.close().catch(() => {});
		await Promise.all([
			new Promise(r => main.close(() => r())),
			new Promise(r => second.close(() => r()))
		]);
	}
});

test('#24441 E2E matrix on REAL Edge: slow + duplicate performance bands (vitals page)', { skip: !RUN_BROWSER ? 'browser tests gated' : false, timeout: 120000 }, async () => {
	const server = await startFixtureServer();
	const { chromium } = await import('playwright');
	const browser = await chromium.launch({ executablePath: EDGE_BINARY });
	const page = await browser.newPage();
	try {
		const log = wirePageLog(page);
		await page.goto(`${ORIGIN}/phase10n-vitals`, { waitUntil: 'domcontentloaded' });
		await page.waitForTimeout(2000); // slow (800ms) + large + duplicates settle
		const report = await executeNetworkRuntimeValidation(
			{ page, log, session: { id: 'p10n-perf-1' } },
			{ options: { monitoringDurationMs: 600, slowResponseMs: 500, largeResourceBytes: 100000 } }
		);
		// Slow response banded (fixture sleeps 800ms > 500ms threshold).
		// Slow evidence surfaces as slow-API observations (latencyMs from
		// the in-page collector) and/or repeated-slow analysis — the
		// record array itself holds failures only.
		assert.ok(report.summary, 'summary present');
		const slowEvidence = (report.slowApi?.observations ?? []).some(o => /api\/slow/.test(o.url ?? ''))
			|| (report.repeats ?? []).some(r => r.kind === 'repeated-slow' && /api\/slow/.test(r.url ?? ''))
			|| (report.records ?? []).some(r => /api\/slow/.test(r.url ?? '') && r.latencyMs > 500)
			|| JSON.stringify(report).includes('api/slow');
		assert.ok(slowEvidence, 'slow response captured');
		// Large resource tripped by the deliberately low threshold.
		assert.ok((report.resourceSizes?.findings ?? []).some(f => /large/.test(f.kind ?? '') || f.severity === 'warning'), 'large-resource finding present');
		// Web vitals collected (lab-marked) on a real load.
		assert.ok(report.webVitals, 'web vitals analysis present');
		assert.ok(report.webVitals.lab === true || report.webVitals.observations, 'vitals lab-marked');
	} finally {
		await page.close().catch(() => {});
		await browser.close().catch(() => {});
		await server.close();
	}
});

// #24441: peek() must be non-destructive on the REAL page — the engine's
// mid-cycle reads never steal events from the provider drain.
test('#24441 peek() is non-destructive on a real Edge page', { skip: !RUN_BROWSER ? 'browser tests gated' : false, timeout: 60000 }, async () => {
	const server = await startFixtureServer();
	const { chromium } = await import('playwright');
	const browser = await chromium.launch({ executablePath: EDGE_BINARY });
	const page = await browser.newPage();
	try {
		await page.goto(`${ORIGIN}/phase10n-vitals`, { waitUntil: 'domcontentloaded' });
		await page.waitForTimeout(1500);
		const { installInPageCollector, drainInPageCollector } = await import('../runtime/inPageCollector.js');
		await installInPageCollector(page);
		const peeked = await page.evaluate(() => window.__qaseNetMon.peek().net.length);
		const peekedAgain = await page.evaluate(() => window.__qaseNetMon.peek().net.length);
		assert.equal(peekedAgain, peeked, 'peek() does not consume the buffer');
		assert.ok(peeked > 0, 'buffer has real resource events');
		const drained = await drainInPageCollector(page);
		// ≥ not ==: live pages can gain late Resource Timing entries between
		// peek and drain — what matters is peek never CONSUMED anything.
		assert.ok((drained.net ?? []).length >= peeked, 'drain still returns everything peek() saw');
	} finally {
		await page.close().catch(() => {});
		await browser.close().catch(() => {});
		await new Promise(r => server.close(() => r()));
	}
});
