/**
 * Phase 02 · ticket #22410 — real-Firefox check: the engine launches, the
 * connection contract is honest (CDP unsupported, playwright automation only,
 * BiDi unsupported with evidence), and the health monitor works engine-neutral.
 * Gated behind QASE_RUN_BROWSER_TESTS=1 QASE_FIREFOX_TESTS=1.
 */
const env = process.env;
if (env.QASE_RUN_BROWSER_TESTS !== '1' || env.QASE_FIREFOX_TESTS !== '1') {
	console.log('SKIPPED: set QASE_RUN_BROWSER_TESTS=1 QASE_FIREFOX_TESTS=1 QASE_BROWSER_ALLOWED_PRIVATE_HOSTS=127.0.0.1');
	process.exit(0);
}
process.exit(await (async () => {
	const assert = (await import('node:assert/strict')).default;
	const { createQaBrowser } = await import('./browser.js');
	const { HEALTH_STATUS } = await import('./browserHealth.js');
	try {
		const browser = await createQaBrowser({
			session: { targetUrl: 'http://127.0.0.1:5999/', id: 'firefox-run-1', projectId: 'P1', engine: 'firefox' },
			env: { ...env, QASE_BROWSER_ALLOWED_ORIGINS: 'http://127.0.0.1:5999,http://localhost:5999' }
		});
		let pass = 0;
		const info = browser.connectionInfo();
		assert.equal(info.browserEngine, 'firefox');
		assert.ok(info.browserVersion, 'Firefox version resolved');
		assert.equal(info.connectionMethod, 'playwright', 'no CDP claimed for Firefox');
		assert.ok(info.supportedCapabilities.includes('playwright-automation'));
		assert.ok(info.unsupportedCapabilities.some(c => c.startsWith('cdp-protocol')));
		assert.ok(info.unsupportedCapabilities.some(c => c.includes('webdriver-bidi')));
		pass += 2;
		// CDP manager must report unsupported, never throw
		const verdict = browser.cdp.getConnectionStatus();
		assert.equal(verdict, 'unsupported');
		pass++;
		// engine-neutral health path
		const probe = await browser.health.probe(3000);
		assert.equal(probe.ok, true, 'health probe works on Firefox (engine-neutral)');
		assert.ok(probe.ms >= 0);
		pass++;
		assert.equal(browser.health.snapshot().status, HEALTH_STATUS.CONNECTED);
		pass++;
		// page registry + close
		const { page } = await browser.openPage('http://127.0.0.1:5999/');
		assert.equal(browser.pages().length, 1);
		pass++;
		await browser.close();
		assert.equal(browser.health.snapshot().status, HEALTH_STATUS.CLOSED);
		pass++;
		console.log(`browserFirefox.browser.test: ${pass}/7 checks PASS`);
		return 0;
	} catch (e) {
		console.error('FAIL:', e?.message ?? e);
		return 1;
	}
})());
