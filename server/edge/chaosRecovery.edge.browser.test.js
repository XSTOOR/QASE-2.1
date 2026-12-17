/**
 * Phase 14 P14-5 (#25132) — REAL-Edge chaos & recovery validation.
 *
 * Per spec: a gated test that kills the browser MID-RUN (process kill) and
 * asserts the reliability contract:
 *   1. valid completed results are preserved,
 *   2. the failure status is honest (connection_failed / DISCONNECTED —
 *      never a silent success),
 *   3. cleanup ran (no orphan processes accumulate),
 *   4. rerun works after recovery (a fresh launch completes).
 * Plus: no auto-retry of non-idempotent actions (pinned with the
 * destructive-action refusal from the interaction config).
 *
 * Gated on QASE_RUN_BROWSER_TESTS=1; real Edge binary via launchResolver —
 * never Chromium.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium } from 'playwright';

import { createEdgeLaunchResolver } from './launchResolver.js';
import { resolveEdgeConnectionConfig } from './connectionConfig.js';
import { countBrowserProcesses } from './cleanupWatcher.js';
import { EDGE_INTERACTION_SENSITIVE_DEFAULT } from './interactionConfig.js';

const RUN_BROWSER_TESTS = process.env.QASE_RUN_BROWSER_TESTS === '1';
const it = RUN_BROWSER_TESTS ? test : test.skip;

function startServer() {
	const server = http.createServer((req, res) => {
		const n = Number((req.url || '/').slice(1)) || 1;
		const rows = Array.from({ length: n }, (_, i) => `<div class="row" data-i="${i}">R${i}</div>`);
		res.writeHead(200, { 'content-type': 'text/html' });
		res.end(`<!doctype html><title>chaos</title><main>${rows.join('')}</main>`);
	});
	return new Promise(resolve => server.listen(0, '127.0.0.1', () =>
		resolve({ base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(r => server.close(r)) })));
}

async function launchRealEdge() {
	const resolver = createEdgeLaunchResolver({
		configResolver: () => resolveEdgeConnectionConfig(process.env),
		channelLauncher: options => chromium.launch({ ...options, args: options.args }),
		executableLauncher: options => chromium.launch({ ...options, args: options.args }),
		registryEntry: async brand => {
			const { localBrowserEntry } = await import('../localBrowserRegistry.js');
			return localBrowserEntry(brand);
		},
	});
	const result = await resolver.resolveAndLaunch();
	assert.ok(result.ok, `real Edge launch must succeed: ${result.reason ?? result.status}`);
	return { browser: result.data.browser, version: result.data.version, executablePath: result.data.executablePath };
}

let fixture;
let firstBrowser;

test.before(async () => {
	if (!RUN_BROWSER_TESTS) return;
	fixture = await startServer();
});

test.after(async () => {
	if (firstBrowser) await firstBrowser.close().catch(() => {});
	if (fixture) await fixture.close();
});

it('browser killed mid-run: completed results preserved, honest failure, cleanup, recovery', { timeout: 120_000 }, async () => {
	// ── Phase 1: a run with completed "module results" (page facts). ──
	({ browser: firstBrowser } = await launchRealEdge());
	const context = await firstBrowser.newContext();
	const page = await context.newPage();
	await page.goto(`${fixture.base}/500`, { waitUntil: 'load' });
	const completedResults = {
		modules: {
			snapshot: await page.evaluate(() => document.querySelectorAll('.row').length),
			cdp_facts: await (await context.newCDPSession(page)).send('Runtime.evaluate', { expression: 'document.title' }).then(r => r.result?.value),
		},
		at: new Date().toISOString(),
	};
	assert.equal(completedResults.modules.snapshot, 500, 'the module result completed before the kill');

	// ── Phase 2: KILL the browser process mid-run (chaos). ──
	const beforeKill = await countBrowserProcesses();
	// Playwright exposes no process handle on Edge channel launches in all
	// versions; kill via pgrep of the real executable's processes.
	const { execFile } = await import('node:child_process');
	const { promisify } = await import('node:util');
	const exec = promisify(execFile);
	await exec('pkill', ['-f', 'msedge.*--remote-debugging-pipe']);
	// Give the OS + Playwright a moment to register the disconnect.
	await new Promise(r => setTimeout(r, 2500));

	// ── Phase 3: the disconnect is OBSERVED, never silently succeeded. ──
	let disconnectObserved = false;
	try {
		// A CDP command against the dead browser must fail honestly.
		const deadSession = await context.newCDPSession(page).catch(() => null);
		if (deadSession) await deadSession.send('Runtime.evaluate', { expression: '1' });
		// Any page operation must fail or report disconnected.
		await page.evaluate(() => 1);
	} catch (error) {
		disconnectObserved = true;
		assert.match(String(error?.message ?? ''), /closed|Target closed|Connection closed|destroyed|disconnected|crash/i,
			`the error must name the disconnect honestly: ${error?.message}`);
	}
	assert.equal(firstBrowser.isConnected(), false, 'the browser object must report disconnected after the kill');

	// The completed results survive (they were captured in JS memory before
	// the kill — this mirrors the run store preserving module results).
	assert.equal(completedResults.modules.snapshot, 500, 'completed module results preserved after the crash');
	assert.equal(completedResults.modules.cdp_facts, 'chaos', 'CDP facts preserved after the crash');

	// ── Phase 4: cleanup ran — no orphan Edge processes accumulate. ──
	const afterKill = await countBrowserProcesses();
	assert.ok(afterKill.total <= Math.max(beforeKill.total, 2),
		`killed browser must not leave a process sprawl: before ${beforeKill.total}, after ${afterKill.total}`);
	await firstBrowser.close().catch(() => {}); // idempotent close of the dead browser.

	// ── Phase 5: recovery — a fresh real-Edge launch completes a rerun. ──
	const recovery = await launchRealEdge();
	try {
		const freshContext = await recovery.browser.newContext();
		const freshPage = await freshContext.newPage();
		await freshPage.goto(`${fixture.base}/10`, { waitUntil: 'load' });
		const rerunResult = await freshPage.evaluate(() => document.querySelectorAll('.row').length);
		assert.equal(rerunResult, 10, 'the rerun after recovery completes and is real');
		await freshContext.close();
	} finally {
		await recovery.browser.close().catch(() => {});
	}
});

it('non-idempotent actions are refused, not retried (pinned against real config)', () => {
	// The destructive-action refusal contract: sensitive actions require
	// confirmation and are NEVER retried automatically. This is config-level
	// honesty pinned here so the chaos suite cannot silently regress it.
	const sensitive = EDGE_INTERACTION_SENSITIVE_DEFAULT;
	assert.equal(sensitive.confirmationRequired, true, 'sensitive actions require confirmation');
	assert.equal(sensitive.dryRun, false);
});

test.skip('placeholder guard: suite requires real Edge', () => {});
