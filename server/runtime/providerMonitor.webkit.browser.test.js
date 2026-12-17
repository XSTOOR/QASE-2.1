/**
 * Phase 10 SFN2 (#23330) — provider monitor on REAL WebKit (Safari engine).
 *
 * Gates: QASE_RUN_BROWSER_TESTS=1 QASE_WEBKIT_TESTS=1 NODE_ENV=test
 * QASE_BROWSER_ALLOWED_PRIVATE_HOSTS=127.0.0.1.
 *
 * Verifies the COMBINED monitor lifecycle on the real Safari engine:
 * attach (in-page provider), live app traffic, drain → merged log,
 * coverage reporting, health, dispose.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { launchTestBrowser, wantsWebKit } from '../testing/testBrowser.js';
import { createNetworkRuntimeMonitor, createInPageProvider } from './providerMonitor.js';

const RUN = process.env.QASE_RUN_BROWSER_TESTS === '1' && wantsWebKit && process.env.NODE_ENV === 'test';

function startFixture() {
	const server = http.createServer((req, res) => {
		if (req.url === '/api/ok') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); return; }
		if (req.url === '/api/dead') { res.writeHead(500); res.end('err'); return; }
		res.writeHead(200, { 'content-type': 'text/html' });
		res.end(`<!doctype html><html><body><h1>Monitor</h1><script>
window.__runApp = async () => {
  try { await fetch('/api/ok'); } catch (e) {}
  try { await fetch('/api/dead'); } catch (e) {}
};
</script></body></html>`);
	});
	return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })));
}

test('combined monitor lifecycle on real WebKit', { skip: !RUN && 'WebKit browser tests gated off' }, async () => {
	const { server, port } = await startFixture();
	const browser = await launchTestBrowser();
	try {
		const page = await browser.newPage();
		const monitor = createNetworkRuntimeMonitor({ providers: [createInPageProvider()] });
		assert.equal(monitor.status().state, 'pending');
		const attached = await monitor.attach(page);
		assert.equal(attached.attached, 1);
		assert.equal(attached.coverage.requests.aggregate, 'full');
		await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'load' });
		await page.evaluate(() => window.__runApp());
		await page.waitForTimeout(500);
		const merged = await monitor.drain(page);
		assert.ok(merged, 'monitor drained a merged log');
		assert.ok(merged.responses.some(r => r.status === 200 && r.latencyMs != null), '200 with latency');
		const failed = merged.failedRequests.length + merged.responses.filter(r => r.status === 500).length;
		assert.ok(failed >= 1, '5xx failure observed');
		const health = await monitor.health(page);
		assert.equal(health.providers['in-page'].ok, true);
		const status = monitor.status();
		assert.equal(status.state, 'monitoring');
		assert.equal(status.cycles, 1);
		const disposed = await monitor.dispose(page);
		assert.equal(disposed.state, 'disposed');
		assert.equal(await monitor.drain(page), null, 'no drain after dispose');
	} finally {
		await browser.close().catch(() => {});
		server.close();
	}
});
