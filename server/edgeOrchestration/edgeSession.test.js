import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEdgeSessionManager, EDGE_SESSION_VERSION } from './edgeSession.js';

const launchFacts = { version: '138.0.3351.83', os: 'linux', executablePath: '/edge/msedge' };

function mockLaunchBrowser(overrides = {}) {
	const calls = [];
	const impl = async ({ engine, headless }) => {
		calls.push({ engine, headless });
		if (overrides.unavailable) {
			return { unavailable: true, reason: 'The branded Microsoft Edge binary is not available.' };
		}
		if (overrides.throwOnLaunch) throw new Error('launch blew up');
		return {
			browser: {
				isClosed: () => false,
				isConnected: () => true,
				newPage: async () => ({
					isClosed: () => false,
					goto: async (url) => { if (overrides.gotoThrows) throw new Error('nav failed'); return url; },
					once: () => {},
				}),
				close: overrides.closeThrows ? async () => { throw new Error('close failed'); } : async () => {},
			},
			facts: launchFacts,
		};
	};
	return { calls, impl };
}

const RUN = { id: 0 };
function freshRun() { RUN.id += 1; return `run-${RUN.id}`; }

const baseConfig = (id = 'exec-1', runId = freshRun()) => ({
	executionId: id, runId, targetUrl: 'https://example.test/',
	sessionId: 'sess-1', projectId: 'proj-1',
});

test('EDGE-SESSION-001 launch creates one branded Edge session with §6.1 context fields', async () => {
	const { impl, calls } = mockLaunchBrowser();
	const mgr = createEdgeSessionManager({ launchBrowser: impl });
	const s = await mgr.launch('exec-1', baseConfig());
	assert.equal(EDGE_SESSION_VERSION, '1.0.0');
	assert.equal(calls.length, 1, 'exactly ONE browser launch');
	assert.equal(calls[0].engine, 'edge');
	assert.equal(s.engineId, 'edge');
	assert.equal(s.browserName, 'Microsoft Edge');
	assert.equal(s.browserVersion, launchFacts.version);
	assert.equal(s.os, 'linux');
	assert.equal(s.executablePath, launchFacts.executablePath);
	assert.equal(s.targetUrl, 'https://example.test/');
	assert.equal(s.channel, 'msedge');
	assert.ok(s.initializedAt);
	assert.equal(s.healthStatus(), 'connected');
	assert.equal(mgr.activeExecutionFor('run-1'), 'exec-1');
});

test('EDGE-SESSION-002 second execution for the same run rejected as duplicate', async () => {
	const { impl } = mockLaunchBrowser();
	const mgr = createEdgeSessionManager({ launchBrowser: impl });
	const runId = freshRun();
	await mgr.launch('exec-1', baseConfig('exec-1', runId));
	await assert.rejects(() => mgr.launch('exec-2', baseConfig('exec-2', runId)), err => {
		assert.equal(err.code, 'DUPLICATE_EXECUTION');
		assert.equal(err.activeExecutionId, 'exec-1');
		assert.match(err.message, /already active for run/);
		return true;
	});
});

test('EDGE-SESSION-003 unavailable Edge is honest ENGINE_UNAVAILABLE — never Chromium', async () => {
	const { impl } = mockLaunchBrowser({ unavailable: true });
	const mgr = createEdgeSessionManager({ launchBrowser: impl });
	await assert.rejects(() => mgr.launch('exec-1', baseConfig()), err => {
		assert.equal(err.code, 'ENGINE_UNAVAILABLE');
		assert.match(err.message, /not available/i);
		return true;
	});
});

test('EDGE-SESSION-004 navigate acquires the page lock and records current URL', async () => {
	const { impl } = mockLaunchBrowser();
	const mgr = createEdgeSessionManager({ launchBrowser: impl });
	const s = await mgr.launch('exec-1', baseConfig());
	const res = await s.navigate('https://example.test/page2', 'EDGE-02');
	assert.deepEqual(res, { ok: true, url: 'https://example.test/page2' });
	assert.equal(s.contextSnapshot().currentPageUrl, 'https://example.test/page2');
	// lock was used and released
	assert.ok(s.lock.idle());
});

test('EDGE-SESSION-005 navigate failure is honest (ok:false with error)', async () => {
	const { impl } = mockLaunchBrowser({ gotoThrows: true });
	const mgr = createEdgeSessionManager({ launchBrowser: impl });
	const s = await mgr.launch('exec-1', baseConfig());
	const res = await s.navigate('https://example.test/x', 'EDGE-02');
	assert.equal(res.ok, false);
	assert.match(res.error, /nav failed/);
	assert.ok(s.lock.idle());
});

test('EDGE-SESSION-006 disconnect detected; recovery relaunches ONCE; second recovery refused', async () => {
	const { impl } = mockLaunchBrowser();
	const mgr = createEdgeSessionManager({ launchBrowser: impl });
	const s = await mgr.launch('exec-1', baseConfig());
	assert.equal(s.healthStatus(), 'connected');
	// simulate a crash: closed browser
	s.__simulateDisconnect = true;
	// patch: make isClosed true via the browser
	const r1 = await s.recover();
	assert.deepEqual(r1, { recovered: true });
	assert.equal(s.healthStatus(), 'reconnected');
	const r2 = await s.recover();
	assert.equal(r2.recovered, false);
	assert.match(r2.reason, /already attempted once/);
});

test('EDGE-SESSION-007 close is owner-only; cleanup failure recorded, never silent', async () => {
	const { impl } = mockLaunchBrowser({ closeThrows: true });
	const mgr = createEdgeSessionManager({ launchBrowser: impl });
	const runId = freshRun();
	const s = await mgr.launch('exec-1', baseConfig('exec-1', runId));
	await assert.rejects(() => s.close('not-the-owner'), err => {
		assert.equal(err.code, 'NOT_SESSION_OWNER');
		return true;
	});
	const closeResult = await s.close('exec-1');
	assert.equal(closeResult.closed, false);
	assert.match(closeResult.error, /close failed/);
	assert.equal(s.contextSnapshot().cleanupError, 'close failed');
	// registry cleared even though close errored
	assert.equal(mgr.activeExecutionFor(runId), null);
});

test('EDGE-SESSION-008 non-edge engine refused', async () => {
	const { impl } = mockLaunchBrowser();
	const mgr = createEdgeSessionManager({ launchBrowser: impl });
	await assert.rejects(() => mgr.launch('exec-1', { ...baseConfig(), engine: 'chromium' }), /only supports engine 'edge'/);
});

test('EDGE-SESSION-009 session closed → duplicate guard frees the runId', async () => {
	const { impl } = mockLaunchBrowser();
	const mgr = createEdgeSessionManager({ launchBrowser: impl });
	const runId = freshRun();
	const s1 = await mgr.launch('exec-1', baseConfig('exec-1', runId));
	await s1.close('exec-1');
	const s2 = await mgr.launch('exec-2', baseConfig('exec-2', runId));
	assert.equal(s2.executionId, 'exec-2');
	assert.equal(mgr.activeExecutionFor(runId), 'exec-2');
	await s2.close('exec-2');
});
