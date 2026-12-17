/**
 * Edge launch resolver tests (PROMPT 00, ticket #24333).
 * EDGE-LR-001…
 * All launches are faked — no real browser starts here. The real-Edge
 * launch suite is browser-gated (QASE_RUN_BROWSER_TESTS === '1') in
 * adapter.browser.test.js.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createEdgeLaunchResolver } from './launchResolver.js';

const fakeBrowser = (version = '124.0.2478.67') => ({
	version: async () => version,
	close: async () => {},
});

function makeResolver({ config, channelLauncher, executableLauncher, registryEntry, ensureDisplay } = {}) {
	return createEdgeLaunchResolver({
		configResolver: () => config,
		channelLauncher,
		executableLauncher,
		registryEntry,
		ensureDisplay,
	});
}

test('EDGE-LR-001 channel strategy wins when the msedge channel resolves', async () => {
	const resolver = makeResolver({
		config: { channel: 'msedge', executablePath: '', launchTimeoutMs: 2000, headless: true },
		channelLauncher: async () => fakeBrowser('131.0.2903.86'),
	});
	const result = await resolver.resolveAndLaunch();
	assert.equal(result.ok, true);
	assert.equal(result.data.strategy, 'playwright-channel');
	assert.equal(result.data.channel, 'msedge');
	assert.equal(result.data.version, '131.0.2903.86');
});

test('EDGE-LR-002 channel failure falls back to the registry executable (still real Edge)', async () => {
	const resolver = makeResolver({
		config: { channel: 'msedge', executablePath: '', launchTimeoutMs: 2000, headless: true },
		channelLauncher: async () => { throw new Error('browserType.launch: channel msedge not found'); },
		executableLauncher: async () => fakeBrowser(),
		registryEntry: async () => ({
			code: 'edge',
			status: 'present',
			executablePath: '/workspace/.local-browsers/edge/opt/microsoft/msedge/microsoft-edge',
			version: '124.0.2478.67',
		}),
	});
	const result = await resolver.resolveAndLaunch();
	assert.equal(result.ok, true);
	assert.equal(result.data.strategy, 'executable-path');
	assert.equal(result.data.executablePath, '/workspace/.local-browsers/edge/opt/microsoft/msedge/microsoft-edge');
	assert.equal(result.data.registryVersion, '124.0.2478.67');
});

test('EDGE-LR-003 explicit override path takes precedence over the registry', async () => {
	const resolver = makeResolver({
		config: { channel: 'msedge', executablePath: '/opt/custom-edge/msedge', launchTimeoutMs: 2000, headless: true },
		channelLauncher: async () => { throw new Error('no channel'); },
		executableLauncher: async (launchOptions) => {
			assert.equal(launchOptions.executablePath, '/opt/custom-edge/msedge');
			return fakeBrowser();
		},
		registryEntry: async () => { throw new Error('registry should not be consulted when an override exists'); },
	});
	const result = await resolver.resolveAndLaunch();
	assert.equal(result.ok, true);
	assert.equal(result.data.strategy, 'executable-path');
	assert.equal(result.data.executablePath, '/opt/custom-edge/msedge');
});

test('EDGE-LR-004 no channel, no registry binary → BLOCKED edge_not_available, never Chromium', async () => {
	const resolver = makeResolver({
		config: { channel: 'msedge', executablePath: '', launchTimeoutMs: 2000, headless: true },
		channelLauncher: async () => { throw new Error('channel unavailable'); },
		registryEntry: async () => ({ code: 'edge', status: 'absent', executablePath: null, version: null }),
	});
	const result = await resolver.resolveAndLaunch();
	assert.equal(result.ok, false);
	assert.equal(result.status, 'edge_not_available');
	assert.ok(result.reason.includes('Microsoft Edge is not available'));
	assert.ok(result.reason.toLowerCase().includes('no chromium substitution'));
	assert.ok(result.data.nextAction);
});

test('EDGE-LR-005 executable launch failure → honest launch_failed with next action', async () => {
	const resolver = makeResolver({
		config: { channel: 'msedge', executablePath: '', launchTimeoutMs: 2000, headless: true },
		channelLauncher: null,
		executableLauncher: async () => { throw new Error('Target page crashed'); },
		registryEntry: async () => ({ code: 'edge', status: 'present', executablePath: '/edge/msedge', version: '124' }),
	});
	const result = await resolver.resolveAndLaunch();
	assert.equal(result.ok, false);
	assert.equal(result.status, 'launch_failed');
	assert.ok(result.reason.includes('failed to launch'));
	assert.ok(result.data.nextAction);
});

test('EDGE-LR-006 launch attempt is bounded by launchTimeoutMs', async () => {
	const resolver = makeResolver({
		config: { channel: 'msedge', executablePath: '/edge/msedge', launchTimeoutMs: 100, headless: true },
		executableLauncher: () => new Promise(() => {}), // never resolves
	});
	const result = await resolver.resolveAndLaunch();
	assert.equal(result.ok, false);
	assert.equal(result.status, 'launch_failed');
	assert.ok(result.reason.includes('timed out after 100ms'));
});

test('EDGE-LR-007 headed mode calls the Xvfb machinery (display injection)', async () => {
	let displayCalled = 0;
	const resolver = makeResolver({
		config: { channel: 'msedge', executablePath: '/edge/msedge', launchTimeoutMs: 2000, headless: false },
		executableLauncher: async (launchOptions) => {
			assert.equal(launchOptions.headless, false);
			return fakeBrowser();
		},
		ensureDisplay: async () => { displayCalled += 1; },
	});
	const result = await resolver.resolveAndLaunch();
	assert.equal(result.ok, true);
	assert.equal(displayCalled, 1);
});

test('EDGE-LR-008 version-only discovery never launches a browser', async () => {
	const resolver = makeResolver({
		config: { channel: 'msedge', executablePath: '', launchTimeoutMs: 2000, headless: true },
		registryEntry: async () => ({ code: 'edge', status: 'present', executablePath: '/edge/msedge', version: '124.0.2478.67' }),
	});
	const info = await resolver.versionOnly();
	assert.equal(info.version, '124.0.2478.67');
	assert.equal(info.executablePath, '/edge/msedge');
	assert.equal(info.source, 'local-browser-registry');
});

test('EDGE-LR-009 version() failure is reported, never fatal', async () => {
	const resolver = makeResolver({
		config: { channel: 'msedge', executablePath: '/edge/msedge', launchTimeoutMs: 2000, headless: true },
		executableLauncher: async () => ({ version: async () => { throw new Error('detached'); }, close: async () => {} }),
	});
	const result = await resolver.resolveAndLaunch();
	assert.equal(result.ok, true);
	assert.equal(result.data.version, null);
});

// Launch options contract: the executable launcher must receive the resolved
// config values so production wiring can forward them into Playwright.
test('EDGE-LR-010 launchers receive resolved options (timeout applied by the resolver)', async () => {
	const resolver = makeResolver({
		config: { channel: 'msedge', executablePath: '/edge/msedge', launchTimeoutMs: 2000, headless: true },
		executableLauncher: async (launchOptions) => {
			assert.equal(launchOptions.executablePath, '/edge/msedge');
			assert.equal(launchOptions.headless, true);
			return fakeBrowser();
		},
	});
	const result = await resolver.resolveAndLaunch();
	assert.equal(result.ok, true);
});
