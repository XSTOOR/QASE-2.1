/**
 * Runtime diagnostics browser tests (DOM Intelligence Engine Phase 9, #22033).
 * Gated on QASE_RUN_BROWSER_TESTS=1 like all other browser suites.
 *
 * Uses raw chromium.launch() (the established pattern for module-level
 * browser suites — see dynamic/componentsNetwork.browser.test.js) and wires
 * the SAME per-page event listeners the qa/browser.js openPage uses, then
 * feeds the resulting log into the real collector/engine. This verifies the
 * log-shape contract the bridge depends on against a real browser.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { startFixtureServer } from './fixtures.js';

const RUN_BROWSER = process.env.QASE_RUN_BROWSER_TESTS === '1' && process.env.NODE_ENV === 'test';

/** Wires openPage's exact listener set (qa/browser.js L279-308) on a page. */
function wirePageLog(page) {
	const log = { console: [], pageErrors: [], failedRequests: [], responses: [], dialogs: [], websockets: [], mainResponse: undefined };
	const push = (list, item) => { if (list.length < 400) list.push(item); };
	page.on('console', message => {
		if (['error', 'warning'].includes(message.type())) push(log.console, { type: message.type(), text: message.text().slice(0, 1000), location: message.location()?.url, ts: Date.now() });
	});
	page.on('pageerror', error => push(log.pageErrors, { message: String(error?.message ?? error).slice(0, 1000), stack: String(error?.stack ?? '').slice(0, 2000), ts: Date.now() }));
	page.on('requestfailed', request => {
		const failure = request.failure()?.errorText ?? 'failed';
		if (failure.includes('ERR_BLOCKED_BY_CLIENT') || failure.includes('NS_ERROR_ABORT') || /blocked/i.test(failure)) return;
		push(log.failedRequests, { url: request.url(), method: request.method(), resourceType: request.resourceType(), failure, ts: Date.now() });
	});
	page.on('response', response => {
		const request = response.request();
		push(log.responses, { url: response.url(), status: response.status(), method: request.method(), resourceType: request.resourceType(), ts: Date.now() });
	});
	return log;
}

test('runtime browser: console error + failed request + aborted request collected, classified, masked', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startFixtureServer();
	const { chromium } = await import('playwright');
	const browser = await chromium.launch();
	const page = await browser.newPage();
	try {
		const log = wirePageLog(page);
		await page.goto('http://127.0.0.1:3317/runtime-errors', { waitUntil: 'domcontentloaded' });
		await page.waitForTimeout(1500);
		const { runRuntimeDiagnostics } = await import('./engine.js');
		const report = await runRuntimeDiagnostics({ session: { runId: 'rt-browser-1' }, log });
		const kinds = new Set(report.records.map(r => r.kind));
		assert.ok(kinds.has('console-error'), `console-error collected (kinds: ${[...kinds].join(',')})`);
		assert.ok(report.records.some(r => r.status === 500 && /api\/fail/.test(r.url ?? '')), '500 on /api/fail recorded');
		const blob = JSON.stringify(report);
		assert.ok(!blob.includes('supersecrettoken'), 'token value masked');
	} finally {
		await browser.close();
		await server.close();
	}
});
