/**
 * Edge adapter tests (PROMPT 00, ticket #24333).
 * EDGE-ADP-001… — all launches faked; the real-Edge launch suite is
 * browser-gated in adapter.browser.test.js (QASE_RUN_BROWSER_TESTS === '1').
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createEdgeAdapter } from './adapter.js';

const ENV_ON = { QASE_EDGE_ENABLED: 'true' };

function makeAdapter({ env = ENV_ON, launchResult, shutdownTimeout } = {}) {
	const launchResolver = {
		resolveAndLaunch: launchResult ?? (async () => ({
			ok: true,
			status: 'ready_for_next_phase',
			data: { browser: fakeBrowser(), strategy: 'executable-path', version: '124.0.2478.67', executablePath: '/edge/msedge' },
		})),
	};
	return createEdgeAdapter({
		env,
		launchResolver,
		shutdownTimeoutResolver: async () => ({ shutdownTimeoutMs: shutdownTimeout ?? 500 }),
	});
}

function fakeBrowser(version = '124.0.2478.67') {
	return {
		version: async () => version,
		close: async () => {},
		newContext: async () => ({
			newPage: async () => ({ close: async () => {} }),
			close: async () => {},
		}),
	};
}

test('EDGE-ADP-001 default-off: initialize is honest environment_not_available when unset', async () => {
	const adapter = createEdgeAdapter({ env: {} });
	const result = await adapter.initialize();
	assert.equal(result.ok, false);
	assert.equal(result.status, 'environment_not_available');
	assert.ok(result.reason.includes('QASE_EDGE_ENABLED'));
	assert.ok(result.data.nextAction);
});

test('EDGE-ADP-002 initialize launches through the resolver and reports ready', async () => {
	const adapter = makeAdapter();
	const result = await adapter.initialize();
	assert.equal(result.ok, true);
	assert.equal(result.status, 'ready_for_next_phase');
	assert.equal(result.data.reused, false);
	assert.equal(result.data.version, '124.0.2478.67');
	assert.equal(result.data.strategy, 'executable-path');
});

test('EDGE-ADP-003 duplicate initialize reuses the single live browser (no second launch)', async () => {
	let launches = 0;
	const adapter = makeAdapter({
		launchResult: async () => {
			launches += 1;
			return { ok: true, status: 'ready_for_next_phase', data: { browser: fakeBrowser(), strategy: 'executable-path', version: '124' } };
		},
	});
	await adapter.initialize();
	const second = await adapter.initialize();
	assert.equal(second.ok, true);
	assert.equal(second.data.reused, true);
	assert.equal(launches, 1);
});

test('EDGE-ADP-004 Edge unavailable → BLOCKED honest result, no Chromium fallback', async () => {
	const adapter = makeAdapter({
		launchResult: async () => ({
			ok: false,
			status: 'edge_not_available',
			reason: 'Microsoft Edge is not available: no channel and no executable.',
			data: { nextAction: 'install Edge' },
		}),
	});
	const result = await adapter.initialize();
	assert.equal(result.ok, false);
	assert.equal(result.status, 'edge_not_available');
	assert.equal(adapter.connectionInfo().status, 'edge_not_available');
});

test('EDGE-ADP-005 createSession before initialize is an honest failure', async () => {
	const adapter = makeAdapter();
	const result = await adapter.createSession({ sessionKey: 'early' });
	assert.equal(result.ok, false);
	assert.equal(result.status, 'initialization_failed');
	assert.ok(result.reason.includes('initialize() first'));
});

test('EDGE-ADP-006 sessions are bounded by maxConcurrent', async () => {
	const adapter = createEdgeAdapter({
		env: { ...ENV_ON, QASE_EDGE_MAX_CONCURRENT: '1' },
		launchResolver: { resolveAndLaunch: async () => ({ ok: true, status: 'ready_for_next_phase', data: { browser: fakeBrowser(), strategy: 'executable-path', version: '124' } }) },
	});
	await adapter.initialize();
	const first = await adapter.createSession({ sessionKey: 'one' });
	assert.equal(first.ok, true);
	const second = await adapter.createSession({ sessionKey: 'two' });
	assert.equal(second.ok, false);
	assert.equal(second.status, 'session_limit_reached');
	assert.ok(second.reason.includes('QASE_EDGE_MAX_CONCURRENT'));
});

test('EDGE-ADP-007 releaseSession decrements the session count', async () => {
	const adapter = makeAdapter();
	await adapter.initialize();
	const session = await adapter.createSession({ sessionKey: 'one' });
	assert.equal(adapter.connectionInfo().activeSessions, 1);
	await adapter.releaseSession({ context: session.data.context });
	assert.equal(adapter.connectionInfo().activeSessions, 0);
});

test('EDGE-ADP-008 cleanup shuts down and resets; cleanup failure is honest', async () => {
	const adapter = makeAdapter();
	await adapter.initialize();
	const cleaned = await adapter.cleanup();
	assert.equal(cleaned.ok, true);
	assert.equal(adapter.connectionInfo().status, 'initialized');

	const broken = createEdgeAdapter({
		env: ENV_ON,
		launchResolver: {
			resolveAndLaunch: async () => ({
				ok: true, status: 'ready_for_next_phase',
				data: { browser: { version: async () => '124', newContext: async () => ({}), close: async () => { throw new Error('close refused'); } }, strategy: 'x', version: '124' },
			}),
		},
		shutdownTimeout: 100,
	});
	await broken.initialize();
	const failed = await broken.cleanup();
	assert.equal(failed.ok, false);
	assert.equal(failed.status, 'cleanup_failed');
	assert.ok(failed.reason);
});

test('EDGE-ADP-009 cleanup with no live connection is a noop', async () => {
	const adapter = makeAdapter();
	const cleaned = await adapter.cleanup();
	assert.deepEqual(cleaned, { ok: true, noop: true });
});

test('EDGE-ADP-010 connectionInfo never leaks secrets — only resolved facts', async () => {
	const adapter = makeAdapter();
	await adapter.initialize();
	const info = adapter.connectionInfo();
	assert.deepEqual(Object.keys(info).sort(), [
		'activeSessions', 'configVersion', 'enabled', 'executablePath', 'headless', 'maxConcurrent', 'status', 'strategy', 'version',
	]);
});

test('EDGE-ADP-011 unexpected resolver throw becomes a structured result (never propagates)', async () => {
	const adapter = makeAdapter({
		launchResult: async () => { throw new Error('boom in resolver'); },
	});
	const result = await adapter.initialize();
	assert.equal(result.ok, false);
	assert.equal(result.status, 'initialization_failed');
	assert.ok(result.reason.includes('boom in resolver'));
});
