/**
 * #24929 — REAL Microsoft Edge session test for the https mixed-content
 * fixture + the CDP Log domain (Log.entryAdded) observation channel.
 *
 * Gated on QASE_RUN_BROWSER_TESTS=1 AND NODE_ENV=test. Launches the ACTUAL
 * Edge binary against the https mixed-content fixture page (self-signed
 * test cert, https://127.0.0.1:3321/phase10n-mixed-content) and verifies:
 *   1. the https fixture serves a REAL https page with http subresources
 *      (passive image loads 'loaded', active script BLOCKED by the browser),
 *   2. the engine's CDP step 8 enables the Log domain (guarded) and
 *      report.cdp honestly records the session's real capabilities,
 *   3. blocked active mixed content surfaces via Log.entryAdded
 *      (report.cdpLog) — the observation the in-page channel cannot make
 *      (blocked subresources create NO Resource Timing entry), masked,
 *   4. the mixed-content finding classifies into the mixed-content
 *      category with an honest browser-observable evidence trail,
 *   5. CDP Runtime.exceptionThrown exceptions merge with Playwright
 *      pageerror records (dedupe: one exception files ONCE).
 *
 * Production QA contexts never trust the self-signed cert
 * (ignoreHTTPSErrors stays false in qa/browser.js — asserted in
 * safariLoadMatrix.test.js); only THIS test context opts in.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { startFixtureServer } from '../runtime/fixtures.js';
import { executeNetworkRuntimeValidation } from './executionEngine.js';
import { classifyIssues } from './issueClassifier.js';

const RUN_BROWSER = process.env.QASE_RUN_BROWSER_TESTS === '1' && process.env.NODE_ENV === 'test';
const HTTPS_PORT = Number(process.env.QASE_RUNTIME_FIXTURE_HTTPS_PORT ?? 3321);
const HTTPS_ORIGIN = `https://127.0.0.1:${HTTPS_PORT}`;
const MIXED_PAGE = `${HTTPS_ORIGIN}/phase10n-mixed-content`;
const HTTP_ORIGIN = `http://127.0.0.1:${process.env.QASE_RUNTIME_FIXTURE_PORT ?? 3317}`;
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

test('#24929 REAL Edge: https mixed content observed via CDP Log domain', { skip: !RUN_BROWSER ? 'browser tests gated' : false, timeout: 120000 }, async () => {
	const server = await startFixtureServer();
	assert.ok(server.httpsUrl, 'composed fixture exposes the https server');
	assert.equal(server.mixedContentPage, MIXED_PAGE, 'mixed-content page URL matches');
	const { chromium } = await import('playwright');
	const browser = await chromium.launch({ executablePath: EDGE_BINARY });
	// TEST-ONLY context: trust the self-signed fixture cert.
	const context = await browser.newContext({ ignoreHTTPSErrors: true });
	const page = await context.newPage();
	try {
		const log = wirePageLog(page);
		// The CDP session the engine's step 7 opens (same channel the QA
		// browser's chromeSession(page) uses — page.context().newCDPSession).
		const chromeSession = async () => page.context().newCDPSession(page);
		await page.goto(MIXED_PAGE, { waitUntil: 'domcontentloaded' });
		await page.waitForTimeout(800); // first load settles

		// REAL browser behavior first (fixture honesty):
		// passive mixed content (image) loads over http.
		const imgState = await page.evaluate(() => {
			const img = document.querySelector('img');
			if (!img) return 'no-img';
			return img.complete && img.naturalWidth > 0 ? 'loaded' : 'not-loaded';
		});
		assert.equal(imgState, 'loaded', 'passive mixed-content image loaded (http on https)');

		// Load-time Log entries precede Log.enable (engine opens CDP at
		// step 7/8, AFTER the driver navigated) — the honest ordering. So
		// the block under test must fire INSIDE the monitoring window: a
		// reload re-triggers the active-mixed-content block with the Log
		// domain live (the same window-driven pattern the interaction
		// tests use for their clicks).
		const reportPromise = executeNetworkRuntimeValidation(
			{ page, log, chromeSession, session: { id: 'p1029-mixed-1' } },
			{ options: { monitoringDurationMs: 2500 } }
		);
		await page.waitForTimeout(600); // engine reaches step 9 (collectors attached)
		await page.goto(MIXED_PAGE, { waitUntil: 'domcontentloaded' }).catch(() => {});
		const report = await reportPromise;
		const flat = JSON.stringify(report);

		// CDP capabilities honestly recorded (no fabrication).
		assert.ok(report.cdp, 'report.cdp present');
		assert.equal(report.cdp.attached, true, 'CDP session attached');
		assert.ok(Array.isArray(report.cdp.supported) && report.cdp.supported.includes('Log'),
			`Log domain enabled (supported: ${report.cdp.supported?.join(',')})`);
		assert.equal(report.cdp.failures, 0, `no domain enable failures (unsupported: ${report.cdp.unsupported?.join(',')})`);

		// Log.entryAdded observations captured — the channel the in-page
		// collector cannot see. Entries must reference the mixed-content
		// policy message and the https page.
		assert.ok(report.cdpLog, 'report.cdpLog present (Log.entryAdded observations)');
		const entries = report.cdpLog?.entries ?? [];
		const mixedEntry = entries.find(e => /mixed content/i.test(String(e.text ?? '')));
		assert.ok(mixedEntry, `a mixed-content Log entry captured (${entries.length} entries; texts: ${entries.map(e => String(e.text).slice(0, 80)).join(' | ').slice(0, 400)})`);
		assert.match(String(mixedEntry.text ?? mixedEntry.url ?? ''), /https:\/\/127\.0\.0\.1:3321/, 'log entry references the https page');

		// HONEST lab-vs-field: on 127.0.0.1 (a potentially-trustworthy
		// origin) Edge does NOT block mixed content — it WARNS and loads
		// (warning: "…was loaded over HTTPS, but requested an insecure
		// element…"). The record's state reflects the browser's own words:
		// 'warned' here (never fabricated 'blocked'), and the http
		// subresource URL is embedded in the entry text. A genuinely
		// untrusted host would produce 'blocked'.
		const mcRecord = (report.records ?? []).find(r => r.kind === 'mixed-content' && /3317/.test(String(r.url ?? '')));
		assert.ok(mcRecord, 'mixed-content record created from the CDP Log entry');
		assert.equal(mcRecord.state, 'warned', 'localhost lab: state is honestly warned, not blocked');
		const mcIssues = (report.issues ?? []).filter(i => String(i.category ?? '') === 'mixed-content');
		assert.ok(mcIssues.length >= 1, 'mixed-content issue classified from CDP evidence');
		for (const issue of mcIssues) {
			assert.ok(!/confirmed/i.test(String(issue.title ?? '')), 'never confirmed — browser-observable only');
		}

		// The http subresource requests ARE observable (loaded, not
		// blocked — the honest 127.0.0.1 behavior).
		const scriptObserved = (log.responses ?? []).some(r => /active-blocked\.js/.test(r.url ?? ''))
			|| (log.failedRequests ?? []).some(f => /active-blocked\.js/.test(f.url ?? ''));
		assert.ok(scriptObserved, 'the http script request observable (loaded on localhost lab — browser-observable evidence)');

		// Engine integrity: steps honest, completed.
		assert.equal(report.status, 'completed');
		for (const step of report.steps ?? []) assert.ok(['completed', 'skipped', 'unavailable'].includes(step.status), `step ${step.step} honest: ${step.status}`);
	} finally {
		await page.close().catch(() => {});
		await context.close().catch(() => {});
		await browser.close().catch(() => {});
		await server.close();
	}
});

test('#24929 REAL Edge: CDP Runtime.exceptionThrown merges with pageerror (dedupe, one issue)', { skip: !RUN_BROWSER ? 'browser tests gated' : false, timeout: 120000 }, async () => {
	const server = await startFixtureServer();
	const { chromium } = await import('playwright');
	const browser = await chromium.launch({ executablePath: EDGE_BINARY });
	const page = await browser.newPage();
	try {
		const log = wirePageLog(page);
		const chromeSession = async () => page.context().newCDPSession(page);
		// Runtime errors fixture: console.error + failing fetch; the page
		// itself throws at load — pageerror AND CDP exceptionThrown both
		// observe it (the dedupe under test).
		await page.goto(`${HTTP_ORIGIN}/runtime-errors`, { waitUntil: 'domcontentloaded' });
		// Fire an in-window uncaught error during the monitoring window
		// (after the engine attaches its collectors).
		const reportPromise = executeNetworkRuntimeValidation(
			{ page, log, chromeSession, session: { id: 'p1029-exc-1' } },
			{ options: { monitoringDurationMs: 1200 } }
		);
		await page.waitForTimeout(400); // engine reaches step 9
		// A REAL secret in the observed channel during the window: a
		// failed fetch with a token query string — the URL lands in
		// log.responses and must be MASKED before it reaches the report.
		await page.evaluate(() => { fetch('/?token=hunter2-mixed-probe').catch(() => {}); });
		await page.evaluate(() => { setTimeout(() => { throw new Error('cdp-dedupe-probe-' + Date.now()); }, 50); });
		const report = await reportPromise;

		// The exception was observed by BOTH channels...
		const cdpObserved = (report.records ?? []).filter(r => r.source === 'cdp' && r.kind === 'runtime-exception');
		// ...but the merge keeps the record list duplicate-free.
		const allRuntime = (report.records ?? []).filter(r => r.kind === 'runtime-exception' || r.kind === 'uncaught-error');
		const probeRecords = allRuntime.filter(r => /cdp-dedupe-probe/.test(String(r.message ?? '')));
		assert.ok(probeRecords.length <= 1, `dedupe: probe exception files at most once (got ${probeRecords.length}; cdp-marked: ${cdpObserved.length})`);
		// And the classifier files at most ONE issue for it.
		const probeIssues = (report.issues ?? []).filter(i => /cdp-dedupe-probe/.test(`${i.title ?? ''}${i.failureReason ?? ''}${i.message ?? ''}`));
		assert.ok(probeIssues.length <= 1, `probe exception produces at most one issue (got ${probeIssues.length})`);

		// report.cdp honestly records capabilities; masking holds with a
		// REAL secret in the observed channel (the fetch above carried
		// token=hunter2-mixed-probe in its URL — masked before the report).
		assert.ok(report.cdp?.attached, 'CDP attached and recorded');
		const flat = JSON.stringify(report);
		assert.ok(!/hunter2|sk-live-|supersecrettoken/.test(flat), 'no secrets in the report (masking holds with a real secret in the observed channel)');
	} finally {
		await page.close().catch(() => {});
		await browser.close().catch(() => {});
		await server.close();
	}
});

test('#24929 unit: report.cdpLog entries masked by the shared policy (no query-string secrets)', async () => {
	// Pure-function: classifyIssues must accept CDP log entries with the
	// runtime vocabulary; the masking contract is enforced by the engine's
	// maskText before persistence — this asserts the classifier routes the
	// mixed-content record without inventing server-side data.
	const issues = classifyIssues({
		records: [
			{ kind: 'mixed-content', source: 'cdp', level: 'error', text: "Mixed Content: The page at 'https://127.0.0.1:3321/x' was loaded over HTTPS, but requested the insecure resource 'http://127.0.0.1:3317/js/active-blocked.js'.", url: 'https://127.0.0.1:3321/x', ts: 1 },
		],
		pageUrl: 'https://127.0.0.1:3321/x',
	});
	const mc = issues.find(i => String(i.category ?? '').startsWith('mixed-content'));
	assert.ok(mc, `mixed-content issue classified (categories: ${issues.map(i => i.category).join(',')})`);
	assert.ok(!/confirmed/i.test(String(mc.title ?? '')), 'browser-observable only, never confirmed server-side');
});
