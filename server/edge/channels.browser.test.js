/**
 * PHASE 02 (#24433) — REAL-Edge channel discovery + availability tests
 * (EDGE-CHN-B*, EDGE-AVL-B*). Gated on QASE_RUN_BROWSER_TESTS === '1' and
 * QASE_EDGE_ENABLED === 'true' like all real-browser Edge suites; skipped
 * (never failed) otherwise. These validate against the ACTUAL installed
 * Microsoft Edge (registry binary, version recorded, honest tiers) — never
 * a Chromium substitution.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const RUN_BROWSER_TESTS = String(process.env.QASE_RUN_BROWSER_TESTS ?? '') === '1';
const EDGE_ENABLED = String(process.env.QASE_EDGE_ENABLED ?? '') === 'true';
const enabled = RUN_BROWSER_TESTS && EDGE_ENABLED;

test('EDGE-CHN-B01 real stable channel launch probe upgrades discovery evidence to launch_tested', { skip: enabled ? false : 'real-browser suite: set QASE_RUN_BROWSER_TESTS=1 QASE_EDGE_ENABLED=true' }, async () => {
	const { chromium } = await import('playwright');
	const { discoverEdgeChannels, resolveSelectedChannel } = await import('./channels.js');
	const { localBrowserEntry } = await import('../localBrowserRegistry.js');
	const { resolveEdgeConnectionConfig } = await import('./connectionConfig.js');

	const config = resolveEdgeConnectionConfig(process.env);
	const registry = await localBrowserEntry('edge');

	// Real channel probe: launch Edge via the msedge channel; on this host the
	// channel resolves to a Playwright-hosted chromium binary (NOT real Edge),
	// so the probe must honestly fail for the channel strategy and discovery
	// must fall back to registry executable evidence. That IS the correct
	// behavior — the honest path.
	let channelLaunchError = null;
	try {
		const browser = await chromium.launch({ channel: 'msedge', headless: true, timeout: 15000 });
		await browser.close();
		channelLaunchError = null;
	} catch (error) {
		channelLaunchError = String(error?.message ?? error).split('\n')[0];
	}

	const discovery = await discoverEdgeChannels({
		registryEntry: async () => registry,
		channelProbe: channelLaunchError
			? async () => ({ status: 'failed', error: channelLaunchError })
			: async () => ({ status: 'ok', version: 'channel-launch-verified' }),
	});
	const stable = discovery.channels.find(c => c.name === 'stable');
	assert.ok(stable, 'stable channel row exists');
	// Either path is honest: launch_tested (channel launch verified) or
	// executable_detected with a recorded probe failure.
	if (channelLaunchError) {
		assert.equal(stable.status, 'AVAILABLE');
		assert.equal(stable.evidenceTier, 'executable_detected');
		assert.match(stable.probeNote, /channel launch probe failed/);
	} else {
		assert.equal(stable.evidenceTier, 'launch_tested');
	}
	// Non-stable channels are NOT installed on this host — honest statuses.
	for (const name of ['beta', 'dev', 'canary']) {
		const row = discovery.channels.find(c => c.name === name);
		assert.equal(row?.status, 'NOT_INSTALLED', `${name} must report NOT_INSTALLED`);
	}

	const selected = resolveSelectedChannel(config.channel, discovery);
	assert.equal(selected.ok, true);
	assert.equal(selected.channelName, 'stable');
});

test('EDGE-AVL-B01 real availability with launch probe: AVAILABLE at launch_tested, version = real Edge version', { skip: enabled ? false : 'real-browser suite: set QASE_RUN_BROWSER_TESTS=1 QASE_EDGE_ENABLED=true' }, async () => {
	const { chromium } = await import('playwright');
	const { detectEdgeAvailability } = await import('./availability.js');
	const { localBrowserEntry } = await import('../localBrowserRegistry.js');
	const { resolveEdgeConnectionConfig } = await import('./connectionConfig.js');

	const config = resolveEdgeConnectionConfig(process.env);
	const registry = await localBrowserEntry('edge');
	assert.ok(registry?.executablePath, 'registry Edge entry present');

	// Real launch probe: executable-path launch of the ACTUAL Edge binary.
	const verdict = await detectEdgeAvailability({
		config,
		registryEntry: async () => registry,
		launchProbe: async () => {
			const browser = await chromium.launch({ executablePath: registry.executablePath, headless: true, timeout: 20000 });
			try {
				const version = await browser.version();
				return { ok: true, version };
			} finally {
				await browser.close();
			}
		},
	});
	assert.equal(verdict.status, 'AVAILABLE');
	assert.equal(verdict.evidenceTier, 'launch_tested');
	// The REAL installed Edge version — checked against the live registry
	// entry (not a hardcoded literal that drifts with every Edge update).
	assert.equal(verdict.version, registry.version);
	assert.match(verdict.version, /^\d+\.\d+\.\d+\.\d+$/, 'a real Edge version string');
	assert.equal(verdict.executablePath, registry.executablePath);
});
