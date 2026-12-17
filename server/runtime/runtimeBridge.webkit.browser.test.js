/**
 * Phase 10 SFN4 (#23332) — runtime bridge with Layer-1 monitor on REAL
 * WebKit (Safari engine). The full production path: attach monitor to page
 * → real app traffic → drain+merge → engine cycle → repository persistence.
 *
 * Gates: QASE_RUN_BROWSER_TESTS=1 QASE_WEBKIT_TESTS=1 NODE_ENV=test
 * QASE_BROWSER_ALLOWED_PRIVATE_HOSTS=127.0.0.1.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { launchTestBrowser, wantsWebKit } from '../testing/testBrowser.js';
import { attachRuntimeMonitor } from './runtimeBridge.js';

const RUN = process.env.QASE_RUN_BROWSER_TESTS === '1' && wantsWebKit && process.env.NODE_ENV === 'test';

function startFixture() {
	const server = http.createServer((req, res) => {
		if (req.url === '/api/items') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"items":[]}'); return; }
		if (req.url === '/api/broken') { res.writeHead(500); res.end('err'); return; }
		res.writeHead(200, { 'content-type': 'text/html' });
		res.end(`<!doctype html><html><body><h1>Bridge</h1><script>
window.__runApp = async () => {
  try { await fetch('/api/items'); } catch (e) {}
  try { await fetch('/api/broken'); } catch (e) {}
};
</script></body></html>`);
	});
	return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })));
}

test('runtime bridge capture with monitor + repository on real WebKit', { skip: !RUN && 'WebKit browser tests gated off' }, async () => {
	const { server, port } = await startFixture();
	const browser = await launchTestBrowser();
	try {
		const persistedCalls = [];
		const repository = {
			persistRuntimeDiagnostics: async ({ runId, payload }) => {
				persistedCalls.push({ runId, count: payload.records.length });
				return { persisted: payload.records.length };
			},
		};
		const commits = [];
		const monitor = attachRuntimeMonitor({
			enabled: true,
			session: { runId: 'run-webkit-1', projectId: 'p', mode: 'qa' },
			runStore: { commit: async (s, type, payload) => { commits.push({ type, payload }); } },
			repository,
		});

		const page = await browser.newPage();
		await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'load' });
		// Trigger real traffic AFTER navigation; the capture seam attaches the
		// in-page collector to the live document, then waits bounded time.
		const report = await monitor.captureRuntime({
			page, log: { console: [], pageErrors: [], failedRequests: [], responses: [] },
			useMonitor: true,
			trafficFn: async p => { await p.evaluate(() => window.__runApp()); },
		}).catch(e => { throw e; });

		assert.ok(report, 'cycle produced a report');
		assert.ok(['completed', 'partially completed'].includes(report.status), `honest status, got ${report.status}`);
		// The monitor ran and its events merged into the engine cycle.
		assert.ok(report.monitor, 'monitor report attached');
		assert.ok(report.monitor.drained || report.monitor.attached, 'monitor attached/drained');
		// The 500 from /api/broken must be classified.
		assert.ok(report.records.some(r => r.url?.includes('/api/broken') && r.status === 500), '5xx classified from in-page events');
		// Slow-API bands evaluated with real latencies.
		assert.ok(report.slowApi, 'slow-api section present');
		// Repository persistence happened with real records.
		assert.ok(persistedCalls.length >= 1, 'repository called');
		assert.ok(persistedCalls[0].count >= 1, 'records persisted');
		// Stats aggregate the monitor + persistence.
		const stats = monitor.stats();
		assert.equal(stats.monitorCycles, 1);
		assert.ok(stats.persistedRecords >= 1);
		await monitor.dispose();
	} finally {
		await browser.close().catch(() => {});
		server.close();
	}
});
