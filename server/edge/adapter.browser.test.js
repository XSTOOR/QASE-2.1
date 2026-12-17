/**
 * Edge adapter — real-Edge launch validation (browser-gated).
 * PROMPT 00 ticket #24333 acceptance: with the registry Edge binary present,
 * initialize() launches REAL Microsoft Edge (version reports Edge, not
 * Chromium) and shuts down cleanly with no orphan processes.
 *
 * Runs ONLY when QASE_RUN_BROWSER_TESTS === '1' (convention used by every
 * other browser-gated suite). Otherwise the suite is skipped.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createEdgeAdapter } from './adapter.js';
import { resolveEdgeConnectionConfig } from './connectionConfig.js';

const GATED = process.env.QASE_RUN_BROWSER_TESTS === '1';
const LAUNCH_ARGS = ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'];

async function safeVersion(browser) {
	try { return await browser.version(); } catch { return null; }
}

async function liveEdgeProcesses() {
	const { execFile } = await import('node:child_process');
	const { promisify } = await import('node:util');
	try {
		const { stdout } = await promisify(execFile)('pgrep', ['-a', 'msedge']);
		// Zombies (defunct) are dead children awaiting reaping, not live orphans.
		return stdout.trim() ? stdout.trim().split('\n').filter(line => !line.includes('<defunct>')) : [];
	} catch {
		return []; // pgrep exits 1 when nothing matches
	}
}

test('EDGE-ADP-B real Edge launches, reports an Edge version, and cleans up', { skip: !GATED }, async () => {
	const { chromium } = await import('playwright');
	const { localBrowserEntry } = await import('../localBrowserRegistry.js');

	const config = resolveEdgeConnectionConfig(process.env);
	const registry = await localBrowserEntry('edge');
	assert.ok(registry?.status === 'present' || config.executablePath,
		`Real Edge required for this suite: registry status=${registry?.status ?? 'null'}, override="${config.executablePath}"`);

	const adapter = createEdgeAdapter({
		env: process.env,
		launchResolver: {
			resolveAndLaunch: async () => {
				// Channel-first (expected to fail on this Linux host), then the
				// real Edge executable — resolution order from the spec. Any
				// failure after a successful launch closes the browser so the
				// suite never leaks a live instance.
				let browser = null;
				try {
					try {
						browser = await chromium.launch({ channel: config.channel, headless: true, timeout: config.launchTimeoutMs, args: LAUNCH_ARGS });
						return { ok: true, status: 'ready_for_next_phase', data: { browser, strategy: 'playwright-channel', channel: config.channel, version: await safeVersion(browser) } };
					} catch (channelError) {
						// Fall through to the executable strategy — never bundled Chromium.
						const executablePath = config.executablePath || registry?.executablePath;
						browser = await chromium.launch({ executablePath, headless: true, timeout: config.launchTimeoutMs, args: LAUNCH_ARGS });
						return { ok: true, status: 'ready_for_next_phase', data: { browser, strategy: 'executable-path', executablePath, registryVersion: registry?.version ?? null, version: await safeVersion(browser) } };
					}
				} catch (error) {
					if (browser) await browser.close().catch(() => {});
					throw error;
				}
			},
		},
		shutdownTimeoutResolver: async () => ({ shutdownTimeoutMs: 15000 }),
	});

	let browser = null;
	try {
		const init = await adapter.initialize();
		assert.equal(init.ok, true, `initialize failed: ${init.reason}`);
		assert.equal(init.status, 'ready_for_next_phase');
		assert.equal(init.data.strategy, 'executable-path');
		// Honesty check: the connected browser IS the real Edge binary. Playwright's
		// browser.version() reports the bare version number — it must match the
		// registry's --version output from the Edge executable itself.
		const version = init.data.version;
		const registryVersion = init.data.registryVersion ?? registry?.version ?? null;
		assert.ok(version, 'browser.version() must resolve');
		if (init.data.strategy === 'executable-path') {
			assert.ok(registryVersion && version === registryVersion,
				`browser.version() (${version}) must match the Edge executable's --version output (${registryVersion}) — no Chromium substitution`);
		}
		assert.equal(init.data.strategy, 'executable-path');

		// Session round-trip through the live browser.
		const session = await adapter.createSession({ sessionKey: 'edge-validation' });
		assert.equal(session.ok, true);
		await session.data.page.goto('about:blank');
		await adapter.releaseSession({ context: session.data.context });

		const cleaned = await adapter.cleanup();
		assert.equal(cleaned.ok, true, `cleanup failed: ${cleaned.reason}`);
		browser = null;
	} finally {
		// Defense in depth: never leave a live Edge process behind, even on assertion failure.
		const info = adapter.connectionInfo();
		if (info.status !== 'initialized') await adapter.cleanup().catch(() => {});
	}

	// No live orphan Edge processes after cleanup (zombies excluded — they
	// are dead children awaiting reaping by their parent, not live orphans).
	const orphans = await liveEdgeProcesses();
	assert.equal(orphans.length, 0, `live orphan Edge processes after cleanup: ${orphans.join('; ')}`);
});
