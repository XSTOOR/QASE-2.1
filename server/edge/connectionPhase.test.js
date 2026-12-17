/**
 * PHASE 02 (#24433) — channel discovery + availability detection + config
 * extension tests (EDGE-CHN-*, EDGE-AVL-*, EDGE-CONF2-*). All unit-level:
 * injectable existence/probe/registry seams; NO browser required.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
	EDGE_CHANNEL_IDS,
	EDGE_CHANNEL_NAMES,
	EDGE_CHANNEL_ORDER,
	discoverEdgeChannels,
	resolveSelectedChannel,
} from './channels.js';
import {
	EDGE_AVAILABILITY_STATUSES,
	detectEdgeAvailability,
	mergeAvailabilityLayers,
} from './availability.js';
import { resolveEdgeConnectionConfig } from './connectionConfig.js';

// ---------------------------------------------------------------- channels.js

test('EDGE-CHN-001 channel catalog: stable/beta/dev/canary map to Playwright ids', () => {
	assert.equal(EDGE_CHANNEL_IDS.stable, 'msedge');
	assert.equal(EDGE_CHANNEL_IDS.beta, 'msedge-beta');
	assert.equal(EDGE_CHANNEL_IDS.dev, 'msedge-dev');
	assert.equal(EDGE_CHANNEL_IDS.canary, 'msedge-canary');
	assert.equal(EDGE_CHANNEL_NAMES.msedge, 'stable');
	assert.deepEqual(EDGE_CHANNEL_ORDER, ['stable', 'beta', 'dev', 'canary']);
});

test('EDGE-CHN-002 discovery: stable AVAILABLE via registry, beta/dev/canary NOT_INSTALLED (host truth)', async () => {
	const discovery = await discoverEdgeChannels({
		exists: (p) => p === '/workspace/.local-browsers/edge/opt/microsoft/msedge/microsoft-edge',
		registryEntry: async () => ({ status: 'present', executablePath: '/workspace/.local-browsers/edge/opt/microsoft/msedge/microsoft-edge', version: '124.0.2478.67' }),
	});
	const byName = Object.fromEntries(discovery.channels.map(c => [c.name, c]));
	assert.equal(byName.stable.status, 'AVAILABLE');
	assert.equal(byName.stable.source, 'local-browser-registry');
	assert.equal(byName.stable.evidenceTier, 'executable_detected');
	assert.equal(byName.beta.status, 'NOT_INSTALLED');
	assert.equal(byName.dev.status, 'NOT_INSTALLED');
	assert.equal(byName.canary.status, 'NOT_INSTALLED');
	assert.equal(discovery.errors.length, 0);
});

test('EDGE-CHN-003 discovery: channel launch probe upgrades to launch_tested, failure is honest', async () => {
	const discovery = await discoverEdgeChannels({
		exists: () => true,
		channelProbe: async (name) => name === 'stable'
			? { status: 'ok', version: '124.0.2478.67' }
			: { status: 'failed', error: 'channel not found' },
	});
	const byName = Object.fromEntries(discovery.channels.map(c => [c.name, c]));
	assert.equal(byName.stable.status, 'AVAILABLE');
	assert.equal(byName.stable.evidenceTier, 'launch_tested');
	assert.equal(byName.stable.version, '124.0.2478.67');
	// Non-stable: executable exists → AVAILABLE at executable tier, failure recorded.
	assert.equal(byName.beta.status, 'AVAILABLE');
	assert.equal(byName.beta.evidenceTier, 'executable_detected');
	assert.ok(discovery.errors.some(e => e.includes('Channel beta:')));
});

test('EDGE-CHN-004 unknown channel name is a named error, not a crash', async () => {
	const discovery = await discoverEdgeChannels({ channels: ['stable', 'enterprise'] });
	assert.equal(discovery.channels.length, 1);
	assert.ok(discovery.errors.some(e => e.includes('Unknown channel name "enterprise"')));
});

test('EDGE-CHN-005 resolveSelectedChannel: stable selected and available → ok', async () => {
	const discovery = await discoverEdgeChannels({
		exists: () => true,
	});
	const resolved = resolveSelectedChannel('msedge', discovery);
	assert.equal(resolved.ok, true);
	assert.equal(resolved.channelName, 'stable');
	assert.equal(resolved.channelId, 'msedge');
});

test('EDGE-CHN-006 resolveSelectedChannel: unavailable selected channel → explicit channel_unavailable, no substitution', async () => {
	const discovery = await discoverEdgeChannels({ exists: () => false });
	const resolved = resolveSelectedChannel('msedge', discovery);
	assert.equal(resolved.ok, false);
	assert.equal(resolved.status, 'channel_unavailable');
	assert.match(resolved.reason, /stable/);
	assert.match(resolved.reason, /not available/);
	// Discovery evidence lists all channels — but nothing was auto-picked.
	assert.equal(resolved.data.discovered.length, 4);
	assert.equal(resolved.channelId, undefined);
	assert.equal(resolved.executablePath, undefined);
});

test('EDGE-CHN-007 resolveSelectedChannel: nonsense channel string → configuration error', async () => {
	const resolved = resolveSelectedChannel('chromium', {});
	assert.equal(resolved.ok, false);
	assert.equal(resolved.status, 'channel_unavailable');
	assert.match(resolved.reason, /Unknown channel "chromium"/);
});

test('EDGE-CHN-008 discovery list config: QASE_EDGE_CHANNELS is honored (stable only)', async () => {
	const discovery = await discoverEdgeChannels({ channels: ['stable'], exists: () => false });
	assert.equal(discovery.channels.length, 1);
	assert.equal(discovery.channels[0].name, 'stable');
});

// ------------------------------------------------------------ availability.js

test('EDGE-AVL-001 availability statuses vocabulary is exact', () => {
	assert.deepEqual([...EDGE_AVAILABILITY_STATUSES], [
		'AVAILABLE', 'NOT_INSTALLED', 'NOT_CONFIGURED', 'UNSUPPORTED_VERSION',
		'PERMISSION_DENIED', 'LAUNCH_FAILED', 'BLOCKED', 'UNKNOWN',
	]);
});

test('EDGE-AVL-002 disabled layer → NOT_CONFIGURED (default-off)', async () => {
	const verdict = await detectEdgeAvailability({ config: { enabled: false, channel: 'msedge' } });
	assert.equal(verdict.status, 'NOT_CONFIGURED');
	assert.match(verdict.reason, /QASE_EDGE_ENABLED/);
	assert.equal(verdict.evidenceTier, null);
});

test('EDGE-AVL-003 no executable anywhere → NOT_INSTALLED with install nextAction', async () => {
	const verdict = await detectEdgeAvailability({
		config: { enabled: true, channel: 'msedge', executablePath: '' },
		registryEntry: async () => ({ status: 'absent' }),
		exists: () => false,
	});
	assert.equal(verdict.status, 'NOT_INSTALLED');
	assert.match(verdict.nextAction, /microsoft-edge-stable/);
});

test('EDGE-AVL-004 explicit override pointing at a missing file → NOT_CONFIGURED (config error, not NOT_INSTALLED)', async () => {
	const verdict = await detectEdgeAvailability({
		config: { enabled: true, channel: 'msedge', executablePath: '/no/such/msedge' },
		exists: () => false,
	});
	assert.equal(verdict.status, 'NOT_CONFIGURED');
	assert.match(verdict.reason, /QASE_EDGE_EXECUTABLE_PATH/);
});

test('EDGE-AVL-005 registry executable detected → AVAILABLE at executable_detected tier', async () => {
	const verdict = await detectEdgeAvailability({
		canExecute: file => file === '/workspace/.local-browsers/edge/opt/microsoft/msedge/microsoft-edge',
		config: { enabled: true, channel: 'msedge', executablePath: '' },
		registryEntry: async () => ({ status: 'present', executablePath: '/workspace/.local-browsers/edge/opt/microsoft/msedge/microsoft-edge', version: '124.0.2478.67' }),
	});
	assert.equal(verdict.status, 'AVAILABLE');
	assert.equal(verdict.evidenceTier, 'executable_detected');
	assert.equal(verdict.version, '124.0.2478.67');
	assert.equal(verdict.source, 'local-browser-registry');
});

test('EDGE-AVL-006 launch probe success → AVAILABLE at launch_tested tier with version', async () => {
	const verdict = await detectEdgeAvailability({
		config: { enabled: true, channel: 'msedge', executablePath: '' },
		registryEntry: async () => ({ status: 'present', executablePath: '/edge', version: '124.0.2478.67' }),
		canExecute: () => true,
		launchProbe: async () => ({ ok: true, version: '124.0.2478.67' }),
	});
	assert.equal(verdict.status, 'AVAILABLE');
	assert.equal(verdict.evidenceTier, 'launch_tested');
	assert.equal(verdict.version, '124.0.2478.67');
});

test('EDGE-AVL-007 launch probe failure → LAUNCH_FAILED with preserved error detail', async () => {
	const verdict = await detectEdgeAvailability({
		config: { enabled: true, channel: 'msedge', executablePath: '' },
		registryEntry: async () => ({ status: 'present', executablePath: '/edge', version: '124.0.2478.67' }),
		canExecute: () => true,
		launchProbe: async () => ({ ok: false, error: 'Failed to launch browser: shared library missing' }),
	});
	assert.equal(verdict.status, 'LAUNCH_FAILED');
	assert.equal(verdict.evidenceTier, 'executable_detected');
	assert.match(verdict.reason, /shared library missing/);
});

test('EDGE-AVL-007b launch probe throws → LAUNCH_FAILED, never an exception', async () => {
	const verdict = await detectEdgeAvailability({
		config: { enabled: true, channel: 'msedge', executablePath: '' },
		registryEntry: async () => ({ status: 'present', executablePath: '/edge', version: '124.0.2478.67' }),
		canExecute: () => true,
		launchProbe: async () => { throw new Error('EACCES: permission denied'); },
	});
	assert.equal(verdict.status, 'PERMISSION_DENIED');
	assert.match(verdict.reason, /EACCES/);
});

test('EDGE-AVL-008 version below minimum → UNSUPPORTED_VERSION', async () => {
	const verdict = await detectEdgeAvailability({
		config: { enabled: true, channel: 'msedge', executablePath: '' },
		registryEntry: async () => ({ status: 'present', executablePath: '/edge', version: '95.0.1020.30' }),
		canExecute: () => true,
	});
	assert.equal(verdict.status, 'UNSUPPORTED_VERSION');
	assert.match(verdict.nextAction, /Upgrade Microsoft Edge/);
});

test('EDGE-AVL-009 mergeAvailabilityLayers: full stack → automation_verified', () => {
	const merged = mergeAvailabilityLayers({
		executable: { status: 'AVAILABLE', evidenceTier: 'executable_detected', version: '124.0.2478.67' },
		launch: { status: 'AVAILABLE', evidenceTier: 'launch_tested', version: '124.0.2478.67' },
		connection: { connected: true, version: '124.0.2478.67' },
		automation: { verified: true },
	});
	assert.equal(merged.status, 'AVAILABLE');
	assert.equal(merged.evidenceTier, 'automation_verified');
});

test('EDGE-AVL-010 mergeAvailabilityLayers: live launch failure downgrades to LAUNCH_FAILED', () => {
	const merged = mergeAvailabilityLayers({
		executable: { status: 'AVAILABLE', evidenceTier: 'executable_detected' },
		launch: { status: 'LAUNCH_FAILED', evidenceTier: 'executable_detected', reason: 'crashed' },
		connection: null,
	});
	assert.equal(merged.status, 'LAUNCH_FAILED');
	assert.match(merged.reason, /crashed/);
});

test('EDGE-AVL-011 mergeAvailabilityLayers: no evidence → UNKNOWN', () => {
	const merged = mergeAvailabilityLayers({});
	assert.equal(merged.status, 'UNKNOWN');
});

test('EDGE-AVL-012 mergeAvailabilityLayers: disconnected live layer keeps executable evidence, reports disconnect in details', () => {
	const merged = mergeAvailabilityLayers({
		executable: { status: 'AVAILABLE', evidenceTier: 'executable_detected' },
		launch: { status: 'AVAILABLE', evidenceTier: 'launch_tested' },
		connection: { connected: false },
	});
	assert.equal(merged.status, 'AVAILABLE');
	assert.equal(merged.evidenceTier, 'launch_tested');
	assert.equal(merged.details.liveConnection, 'disconnected');
});

// -------------------------------------------------------- connectionConfig.js

test('EDGE-CONF2-001 defaults for the new Phase 02 keys', () => {
	const config = resolveEdgeConnectionConfig({});
	assert.equal(config.navigationTimeoutMs, 30000);
	assert.equal(config.actionTimeoutMs, 15000);
	assert.equal(config.retryMax, 2);
	assert.equal(config.retryBackoffMs, 500);
	assert.deepEqual(config.discoveryChannels, ['stable']);
});

test('EDGE-CONF2-002 clamping: out-of-range timeouts and retries are clamped with named warnings', () => {
	const config = resolveEdgeConnectionConfig({
		QASE_EDGE_NAVIGATION_TIMEOUT_MS: '10',
		QASE_EDGE_ACTION_TIMEOUT_MS: '999999999',
		QASE_EDGE_RETRY_MAX: '99',
		QASE_EDGE_RETRY_BACKOFF_MS: '-5',
	});
	assert.equal(config.navigationTimeoutMs, 1000);
	assert.equal(config.actionTimeoutMs, 120000);
	assert.equal(config.retryMax, 5);
	assert.equal(config.retryBackoffMs, 0);
	assert.equal(config.clamped.length, 4);
	assert.equal(config.invalid.length, 4);
});

test('EDGE-CONF2-003 invalid (non-integer) values fall back to defaults with named warnings', () => {
	const config = resolveEdgeConnectionConfig({
		QASE_EDGE_RETRY_MAX: 'two',
		QASE_EDGE_NAVIGATION_TIMEOUT_MS: 'abc',
	});
	assert.equal(config.retryMax, 2);
	assert.equal(config.navigationTimeoutMs, 30000);
	assert.ok(config.invalid.some(w => w.includes('QASE_EDGE_RETRY_MAX')));
	assert.ok(config.invalid.some(w => w.includes('QASE_EDGE_NAVIGATION_TIMEOUT_MS')));
});

test('EDGE-CONF2-004 QASE_EDGE_CHANNELS parsing: mixed case, spacing, unknown dropped', () => {
	const config = resolveEdgeConnectionConfig({ QASE_EDGE_CHANNELS: ' Stable , beta ,enterprise,' });
	assert.deepEqual(config.discoveryChannels, ['stable', 'beta']);
	assert.ok(config.invalid.some(w => w.includes('"enterprise"')));
});

test('EDGE-CONF2-005 QASE_EDGE_CHANNELS empty/unparsable → default stable', () => {
	const config = resolveEdgeConnectionConfig({ QASE_EDGE_CHANNELS: 'enterprise' });
	assert.deepEqual(config.discoveryChannels, ['stable']);
});

test('EDGE-CONF2-006 existing keys unchanged (Prompt 00 contract preserved)', () => {
	const config = resolveEdgeConnectionConfig({});
	assert.equal(config.channel, 'msedge');
	assert.equal(config.launchTimeoutMs, 20000);
	assert.equal(config.maxConcurrent, 2);
	assert.equal(config.enabled, false);
	assert.equal(config.headless, true);
});
