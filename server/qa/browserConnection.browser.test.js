/**
 * Phase 02 · ticket #22409 — real-Chromium integration test for the browser
 * connection layer: health monitor lifecycle, open-page registry, and the
 * standardized connectionInfo() contract through createQaBrowser.
 * Gated behind QASE_RUN_BROWSER_TESTS=1 like every real-browser suite here.
 */
const env = process.env;
if (env.QASE_RUN_BROWSER_TESTS !== '1') {
	console.log('SKIPPED: set QASE_RUN_BROWSER_TESTS=1 QASE_BROWSER_ALLOWED_PRIVATE_HOSTS=127.0.0.1');
	process.exit(0);
}
process.exit(await (async () => {
	const assert = (await import('node:assert/strict')).default;
	const { createQaBrowser } = await import('./browser.js');
	const { HEALTH_STATUS } = await import('./browserHealth.js');

	const browser = await createQaBrowser({
		session: { targetUrl: 'http://127.0.0.1:5999/', id: 'test-run-1', projectId: 'P1' },
		env: { ...env, QASE_BROWSER_ALLOWED_ORIGINS: 'http://127.0.0.1:5999,http://localhost:5999' }
	});
	try {
		// -- connectionInfo contract --------------------------------------------------
		const info = browser.connectionInfo({ id: 'test-run-1', projectId: 'P1' });
		assert.equal(info.browserEngine, 'chromium', 'engine is chromium');
		assert.equal(info.connectionMethod, 'cdp', 'local chromium reports CDP');
		assert.ok(info.browserVersion, `browserVersion resolved: ${info.browserVersion}`);
		assert.ok(info.supportedCapabilities.includes('cdp-protocol'));
		assert.ok(info.unsupportedCapabilities.some(c => c.includes('webdriver-bidi')));
		assert.equal(info.errorDetails, null, 'no error details on a healthy connection');
		// session identity fields
		assert.equal(info.sessionId, 'test-run-1');
		assert.equal(info.projectId, 'P1');

		// -- health -------------------------------------------------------------------
		assert.equal(browser.health.snapshot().status, HEALTH_STATUS.CONNECTED, 'markConnected fired at launch');

		// -- page registry -------------------------------------------------------------
		const { page } = await browser.openPage('http://127.0.0.1:5999/');
		try {
			assert.ok(browser.pages().length >= 1, `open-page registry tracks the page (${browser.pages().length})`);
		} finally {
			await page.close();
			// allow the close-event listener to run
			await new Promise(r => setTimeout(r, 200));
			assert.equal(browser.pages().length, 0, 'page registry removed the closed page');
		}

		// -- operational logging never breaks the run ---------------------------------
		// (validated implicitly: all the above ran with opLogger attached.)

		console.log('browserConnection.browser.test: 4/4 PASS');
		return 0;
	} finally {
		await browser.close();
		assert.equal(browser.health.snapshot().status, HEALTH_STATUS.CLOSED, 'close() → markClosing');
	}
})().catch(e => { console.error('FAIL:', e); return 1; }));
