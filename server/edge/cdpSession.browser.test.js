/**
 * PHASE 02 (#24436) — REAL-Edge CDP session service tests (EDGE-CDP2-B*).
 * Gated on QASE_RUN_BROWSER_TESTS === '1' and QASE_EDGE_ENABLED === 'true'.
 * Validates the ACTUAL installed Microsoft Edge: real CDP session, real
 * enable-attempt capability detection, real commands, release-on-close.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const RUN_BROWSER_TESTS = String(process.env.QASE_RUN_BROWSER_TESTS ?? '') === '1';
const EDGE_ENABLED = String(process.env.QASE_EDGE_ENABLED ?? '') === 'true';
const enabled = RUN_BROWSER_TESTS && EDGE_ENABLED;
const skipReason = 'real-browser suite: set QASE_RUN_BROWSER_TESTS=1 QASE_EDGE_ENABLED=true';

test('EDGE-CDP2-B01 real Edge: CDP attach + enable-attempt domain detection + real command + release', { skip: enabled ? false : skipReason }, async () => {
	const { chromium } = await import('playwright');
	const { localBrowserEntry } = await import('../localBrowserRegistry.js');
	const { createEdgeCdpSessionService } = await import('./cdpSession.js');

	const registry = await localBrowserEntry('edge');
	assert.ok(registry?.executablePath, 'registry Edge present');
	const browser = await chromium.launch({ executablePath: registry.executablePath, headless: true, timeout: 30000 });
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		await page.goto('data:text/html,<main id="root"><p>cdp</p></main>');

		const service = createEdgeCdpSessionService({ page, sessionId: 'edge-cdp-b01' });
		const init = await service.initialize();
		assert.equal(init.status, 'available', `CDP attach on real Edge: ${init.reason ?? 'ok'}`);

		// Real enable-attempt results: the core inspection domains are supported
		// on real Edge 124 (Chromium-family protocol).
		const caps = service.capabilities();
		assert.ok(caps.supported.includes('DOM'), 'DOM supported');
		assert.ok(caps.supported.includes('Runtime'), 'Runtime supported');
		assert.ok(caps.supported.includes('Page'), 'Page supported');

		// Real command round-trip: Runtime.evaluate on the live page.
		const evaluated = await service.send('Runtime.evaluate', { expression: 'document.querySelector("#root p").textContent', returnByValue: true });
		assert.equal(evaluated.ok, true, `Runtime.evaluate: ${evaluated.reason ?? 'ok'}`);
		assert.equal(evaluated.result?.result?.value, 'cdp');

		// Capability query honest per area.
		assert.equal(service.capability('DOM').status, 'SUPPORTED');
		assert.equal(service.capability('Performance').status, 'UNKNOWN'); // not in catalogue — honest

		// Graceful unsupported method: never kills the session.
		const nonsense = await service.send('DOM.definitelyNotAMethod');
		assert.equal(nonsense.ok, false);
		assert.equal(nonsense.unsupported, true);
		const stillAlive = await service.send('Runtime.evaluate', { expression: '1+1', returnByValue: true });
		assert.equal(stillAlive.ok, true);

		const release = await service.release('test complete');
		assert.equal(release.ok, true);
		assert.equal(release.state, 'closed');

		await context.close();
	} finally {
		await browser.close();
	}
});

test('EDGE-CDP2-B02 real Edge: session manager + CDP service integration — release on session close, no orphans', { skip: enabled ? false : skipReason }, async () => {
	const { chromium } = await import('playwright');
	const { localBrowserEntry } = await import('../localBrowserRegistry.js');
	const { createEdgeSessionManager } = await import('./sessionManager.js');
	const { createEdgeCdpSessionService } = await import('./cdpSession.js');

	const registry = await localBrowserEntry('edge');
	const browser = await chromium.launch({ executablePath: registry.executablePath, headless: true, timeout: 30000 });
	try {
		const adapter = {
			connectionInfo: () => ({ status: 'ready_for_next_phase', maxConcurrent: 2, version: '124.0.2478.67', strategy: 'executable-path', headless: true, executablePath: registry.executablePath }),
			_browser: () => browser,
			_sessionDefaults: () => ({ navigationTimeoutMs: 30000, actionTimeoutMs: 15000 }),
		};
		const manager = createEdgeSessionManager({ adapter });
		const session = await manager.createSession({ sessionKey: 'cdp-integration', phaseId: 'edge-dom-02' });
		assert.equal(session.ok, true);
		await session.data.page.goto('data:text/html,<p>integration</p>');

		const service = createEdgeCdpSessionService({ page: session.data.page, sessionId: session.data.sessionId });
		await service.initialize();
		assert.equal(service.status().state, 'available');

		// Closing order per §13: CDP session FIRST, then page/context via
		// session close. A CDP session detached after its page is gone fails
		// honestly — the test proves the correct ordering works.
		const release = await service.release('session closing');
		assert.equal(release.ok, true, `CDP release before page close: ${release.reason ?? 'ok'}`);
		const closed = await manager.close(session.data.sessionId, 'test complete');
		assert.equal(closed.data.status, 'CLOSED');
		assert.equal(service.status().state, 'closed');
		// Post-close send is honest, never a throw.
		const post = await service.send('Runtime.evaluate', { expression: '1', returnByValue: true });
		assert.equal(post.ok, false);
		assert.match(post.reason, /CDP layer is closed/);
	} finally {
		await browser.close();
	}
});
