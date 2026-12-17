/**
 * PHASE 02 (#24434) — REAL-Edge session manager tests (EDGE-SES-B*).
 * Gated on QASE_RUN_BROWSER_TESTS === '1' and QASE_EDGE_ENABLED === 'true';
 * skipped (never failed) otherwise. Validates against the ACTUAL installed
 * Microsoft Edge: real contexts, real pages, real close, no orphans.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const RUN_BROWSER_TESTS = String(process.env.QASE_RUN_BROWSER_TESTS ?? '') === '1';
const EDGE_ENABLED = String(process.env.QASE_EDGE_ENABLED ?? '') === 'true';
const enabled = RUN_BROWSER_TESTS && EDGE_ENABLED;
const skipReason = 'real-browser suite: set QASE_RUN_BROWSER_TESTS=1 QASE_EDGE_ENABLED=true';

async function realAdapter() {
	const { chromium } = await import('playwright');
	const { localBrowserEntry } = await import('../localBrowserRegistry.js');
	const { createEdgeLaunchResolver } = await import('./launchResolver.js');
	const { createEdgeAdapter } = await import('./adapter.js');
	const { resolveEdgeConnectionConfig } = await import('./connectionConfig.js');

	const config = resolveEdgeConnectionConfig(process.env);
	const registry = await localBrowserEntry('edge');
	const resolver = createEdgeLaunchResolver({
		configResolver: () => config,
		channelLauncher: ({ channel, headless, args }) => chromium.launch({ channel, headless, args, timeout: config.launchTimeoutMs }),
		executableLauncher: ({ executablePath, headless, args }) => chromium.launch({ executablePath, headless, args, timeout: config.launchTimeoutMs }),
		registryEntry: async () => registry,
	});
	return { adapter: createEdgeAdapter({ launchResolver: resolver }), config, registry };
}

test('EDGE-SES-B01 real Edge session: full metadata, isolated context, navigation, close, no orphans', { skip: enabled ? false : skipReason }, async () => {
	const { adapter, registry } = await realAdapter();
	const init = await adapter.initialize();
	assert.equal(init.ok, true, 'adapter initialized against real Edge');
	const info = adapter.connectionInfo();
	assert.equal(info.version, '124.0.2478.67', 'real Edge version recorded');

	const { createEdgeSessionManager } = await import('./sessionManager.js');
	const manager = createEdgeSessionManager({ adapter });
	const result = await manager.createSession({
		sessionKey: 'phase02-live',
		phaseId: 'edge-dom-02',
		viewport: { width: 1440, height: 900 },
	});
	assert.equal(result.ok, true);
	const record = result.data;
	assert.match(record.sessionId, /^edge-[a-f0-9-]{12}$/);
	assert.equal(record.browserVersion, '124.0.2478.67');
	assert.equal(record.edgeStrategy, 'executable-path');
	assert.equal(record.executablePath, registry.executablePath);
	assert.equal(record.storageStateReuse, 'none (isolated context default)');

	// Real navigation to a data URL (no network dependency) — automation tier.
	manager.activate(record.sessionId);
	await record.page.goto('data:text/html,<h1 id="ok">edge-session-live</h1>');
	const heading = await record.page.locator('#ok').textContent();
	assert.equal(heading, 'edge-session-live');
	// Isolation: a cookie set in this context is invisible to a new one.
	await record.context.addCookies([{ name: 'edgePhase02', value: 'marker', url: 'https://example.com/' }]);
	const second = await manager.createSession({ sessionKey: 'isolation-check' });
	const cookies = await second.data.context.cookies('https://example.com/');
	assert.equal(cookies.length, 0, 'isolated context: cookies do not leak between sessions');
	await manager.close(second.data.sessionId);

	const closed = await manager.close(record.sessionId, 'test complete');
	assert.equal(closed.data.status, 'CLOSED');
	assert.equal(manager.liveCount(), 0);
	await adapter.cleanup();
	assert.equal(adapter.connectionInfo().status, 'initialized');
});

test('EDGE-SES-B02 real Edge concurrent sessions within QASE_EDGE_MAX_CONCURRENT', { skip: enabled ? false : skipReason }, async () => {
	const { adapter } = await realAdapter();
	await adapter.initialize();
	const { createEdgeSessionManager } = await import('./sessionManager.js');
	const manager = createEdgeSessionManager({ adapter });
	const info = adapter.connectionInfo();
	const sessions = [];
	for (let i = 0; i < info.maxConcurrent; i++) {
		const created = await manager.createSession({ sessionKey: `concurrent-${i}` });
		assert.equal(created.ok, true, `session ${i} created`);
		sessions.push(created.data);
	}
	const overflow = await manager.createSession({ sessionKey: 'overflow' });
	assert.equal(overflow.status, 'session_limit_reached');
	await manager.closeAll();
	assert.equal(manager.liveCount(), 0);
	await adapter.cleanup();
});
