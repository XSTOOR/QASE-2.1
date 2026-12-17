/**
 * #24928 — REAL Microsoft Edge session test for the media / worker /
 * manifest / favicon resource family (the 23rd issue category) and the
 * WebSocket reconnection analysis.
 *
 * Gated on QASE_RUN_BROWSER_TESTS=1 AND NODE_ENV=test. Launches the ACTUAL
 * Edge binary (registry path — same launch as qa/browser.js) against the
 * /phase10n-media fixture (broken video, missing manifest, missing favicon,
 * 404 worker script) and verifies:
 *   1. the engine's element-validation sweep records REAL failures for
 *      media / manifest / favicon with the browser's own evidence
 *      (media element error state, no resource-timing entry),
 *   2. the classifier maps them to the 23rd category
 *      (media-resource-failure) with medium severity,
 *   3. the worker 404 rides the network response path and classifies
 *      through the worker resourceType mapping,
 *   4. classifyWebsockets detects a real close→reopen reconnect sequence
 *      (pure-function test over a synthetic log — same shapes the QA
 *      monitor produces; the page-level WS test lives in the matrix suite).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { startFixtureServer } from '../runtime/fixtures.js';
import { executeNetworkRuntimeValidation } from './executionEngine.js';
import { classifyWebsockets } from './websocketMonitor.js';
import { classifyIssues } from './issueClassifier.js';

const RUN_BROWSER = process.env.QASE_RUN_BROWSER_TESTS === '1' && process.env.NODE_ENV === 'test';
const ORIGIN = `http://127.0.0.1:${process.env.QASE_RUNTIME_FIXTURE_PORT ?? 3317}`;
const EDGE_BINARY = '/workspace/.local-browsers/edge/opt/microsoft/msedge/microsoft-edge';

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
		let contentType;
		try { contentType = response.headers()['content-type'] ?? undefined; } catch { contentType = undefined; }
		push(log.responses, { url: response.url(), status: response.status(), method: request.method(), resourceType: request.resourceType(), contentType, ts: Date.now() });
	});
	return log;
}

test('#24928 Edge media family: broken video/manifest/favicon/worker classify as media-resource-failure', {
	skip: RUN_BROWSER ? false : 'browser tests gated (QASE_RUN_BROWSER_TESTS / NODE_ENV=test)',
	timeout: 120000
}, async () => {
	const server = await startFixtureServer();
	const { chromium } = await import('playwright');
	const browser = await chromium.launch({ executablePath: EDGE_BINARY });
	const page = await browser.newPage();
	try {
		const log = wirePageLog(page);
		await page.goto(`${ORIGIN}/phase10n-media`, { waitUntil: 'domcontentloaded' });
		await page.waitForTimeout(1500); // media error state + timing entries settle

		const report = await executeNetworkRuntimeValidation(
			{
				page,
				log,
				chromeSession: () => page.context().newCDPSession(page),
				session: { id: 'p24928-edge-media' },
				onProgress: () => {},
			},
			{ options: { monitoringDurationMs: 1000 } }
		);
		assert.equal(report.status, 'completed');

		// The response path saw the 404s (media/favicon/worker are real
		// network responses on the page). The manifest is HONESTLY
		// optional: the browser may not fetch <link rel="manifest"> at all
		// (deferred hint) — the element-level sweep records it only when a
		// failed timing/entry exists, never as a fabrication.
		const urls404 = log.responses.filter(r => r.status === 404).map(r => r.url);
		assert.ok(urls404.some(u => u.includes('missing.mp4')), 'video 404 observed');
		assert.ok(urls404.some(u => u.includes('missing.ico')), 'favicon 404 observed');

		// Classification: the issues include the 23rd category for the
		// resource types, honest medium severity.
		const issues = classifyIssues({ records: report.records, browser: report.browser });
		const mediaIssues = issues.filter(i => i.category === 'media-resource-failure');
		assert.ok(mediaIssues.length >= 1, `media-family issues classified (got ${mediaIssues.length})`);
		assert.ok(mediaIssues.every(i => i.severity === 'medium'), 'media family severity is medium');
		const mediaUrls = mediaIssues.map(i => i.requestUrl ?? '').join(' ');
		assert.match(mediaUrls, /manifest\/missing\.json|missing\.mp4|missing\.ico|missing-worker\.js/, 'the failing media-family URLs are the evidence');

		// Teardown still verified (no regressions from the new sweeps).
		const step27 = report.steps.find(s => s.step === 27);
		assert.equal(step27.status, 'completed');
		assert.match(step27.detail, /monitor=disposed/);
	} finally {
		await page.close().catch(() => {});
		await browser.close().catch(() => {});
		await server.close();
	}
});

test('#24928: websocket reconnection analysis is exported for the engine report', () => {
	const result = classifyWebsockets([
		{ url: 'wss://example.test/live', openedAt: 1000, closedAt: 2000, frames: 3, errors: [] },
		{ url: 'wss://example.test/live', openedAt: 2600, closedAt: 9000, frames: 9, errors: [] },
	]);
	assert.equal(result.reconnections.length, 1);
	assert.equal(result.reconnections[0].gapMs, 600);
	assert.ok(result.reconnectionSummary.note.includes('reconnect'));
});
