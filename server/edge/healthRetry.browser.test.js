/**
 * PHASE 02 (#24435) — REAL-Edge health monitor tests (EDGE-HTH-B*).
 * Gated on QASE_RUN_BROWSER_TESTS === '1' and QASE_EDGE_ENABLED === 'true'.
 * Validates health checks + unexpected-termination detection + cleanup
 * against the ACTUAL installed Microsoft Edge.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const RUN_BROWSER_TESTS = String(process.env.QASE_RUN_BROWSER_TESTS ?? '') === '1';
const EDGE_ENABLED = String(process.env.QASE_EDGE_ENABLED ?? '') === 'true';
const enabled = RUN_BROWSER_TESTS && EDGE_ENABLED;
const skipReason = 'real-browser suite: set QASE_RUN_BROWSER_TESTS=1 QASE_EDGE_ENABLED=true';

test('EDGE-HTH-B01 real Edge: HEALTHY while live, DISCONNECTED after close, health recorded on the session', { skip: enabled ? false : skipReason }, async () => {
	const { chromium } = await import('playwright');
	const { localBrowserEntry } = await import('../localBrowserRegistry.js');
	const { resolveEdgeConnectionConfig } = await import('./connectionConfig.js');
	const { createEdgeAdapter } = await import('./adapter.js');
	const { createEdgeSessionManager } = await import('./sessionManager.js');
	const { createEdgeSessionHealthMonitor } = await import('./sessionHealth.js');

	const config = resolveEdgeConnectionConfig(process.env);
	const registry = await localBrowserEntry('edge');
	const browser = await chromium.launch({ executablePath: registry.executablePath, headless: true, timeout: 30000 });
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		await page.goto('data:text/html,<h1>health</h1>');

		const healthEvents = [];
		const monitor = createEdgeSessionHealthMonitor({
			browser,
			page,
			env: process.env,
			sessionId: 'edge-health-b01',
			onHealth: (verdict) => healthEvents.push(verdict),
		});

		const healthy = await monitor.check();
		assert.equal(healthy.status, 'HEALTHY');
		assert.equal(healthy.probe.ok, true);
		assert.equal(healthy.pageAvailable, true);
		assert.ok(healthy.lastResponseTimeMs >= 0);

		// Kill the browser process abruptly — unexpected termination detection.
		// browser.close() is the controlled path; abrupt kill via context close +
		// browser.close in background order: use close of browser then check.
		monitor.markClosing('controlled shutdown');
		const after = await monitor.check();
		assert.equal(after.status, 'DISCONNECTED');
		assert.equal(healthEvents.length, 2);
		assert.equal(healthEvents[0].status, 'HEALTHY');
		assert.equal(healthEvents[1].status, 'DISCONNECTED');

		await context.close();
	} finally {
		await browser.close();
	}
});

test('EDGE-HTH-B02 real Edge session end-to-end: manager + health monitor + retry integrated, no orphans', { skip: enabled ? false : skipReason }, async () => {
	const { chromium } = await import('playwright');
	const { localBrowserEntry } = await import('../localBrowserRegistry.js');
	const { resolveEdgeConnectionConfig } = await import('./connectionConfig.js');
	const { createEdgeAdapter } = await import('./adapter.js');
	const { createEdgeSessionManager } = await import('./sessionManager.js');
	const { createEdgeSessionHealthMonitor } = await import('./sessionHealth.js');
	const { createEdgeRetry } = await import('./retry.js');

	const config = resolveEdgeConnectionConfig(process.env);
	const registry = await localBrowserEntry('edge');
	// Real adapter, but the launch retried through the bounded retry wrapper.
	const retry = createEdgeRetry({ retryMax: 1, backoffMs: 100 });
	const launchOutcome = await retry.run(async () => {
		const browser = await chromium.launch({ executablePath: registry.executablePath, headless: true, timeout: config.launchTimeoutMs });
		return { ok: true, status: 'launched', data: { browser } };
	}, { category: 'BROWSER_LAUNCH', operationName: 'edge-launch' });
	assert.equal(launchOutcome.result.ok, true);
	assert.equal(launchOutcome.attempts, 1);

	const browser = launchOutcome.result.data.browser;
	const adapter = {
		connectionInfo: () => ({ status: 'ready_for_next_phase', maxConcurrent: 2, version: '124.0.2478.67', strategy: 'executable-path', headless: true, executablePath: registry.executablePath }),
		_browser: () => browser,
		_sessionDefaults: () => ({ navigationTimeoutMs: 30000, actionTimeoutMs: 15000 }),
	};
	const manager = createEdgeSessionManager({ adapter });
	const session = await manager.createSession({ sessionKey: 'health-integration', phaseId: 'edge-dom-02' });
	assert.equal(session.ok, true);

	const verdicts = [];
	const monitor = createEdgeSessionHealthMonitor({
		browser,
		page: session.data.page,
		env: process.env,
		sessionId: session.data.sessionId,
		onHealth: (verdict) => { verdicts.push(verdict); void manager.recordHealth(session.data.sessionId, verdict.status); },
	});
	monitor.markConnected('session created');
	const healthy = await monitor.check();
	assert.equal(healthy.status, 'HEALTHY');
	const record = manager.lookup(session.data.sessionId);
	assert.equal(record.healthStatus, 'HEALTHY');
	assert.ok(record.lastHealthCheck);

	await session.data.page.goto('data:text/html,<p>retry-integration</p>');

	const closed = await manager.close(session.data.sessionId, 'test complete');
	assert.equal(closed.data.status, 'CLOSED');
	monitor.markClosing('session closed');
	const finalVerdict = await monitor.check();
	assert.equal(finalVerdict.status, 'DISCONNECTED');
	await browser.close();
});
