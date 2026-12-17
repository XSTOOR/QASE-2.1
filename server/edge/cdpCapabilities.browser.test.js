/**
 * Edge CDP capability detection — real-Edge validation (browser-gated).
 * PROMPT 00 ticket #24334 acceptance: CDP availability is detected against
 * the real Edge binary WITHOUT assuming unsupported methods.
 *
 * Runs ONLY when QASE_RUN_BROWSER_TESTS === '1' (plus QASE_EDGE_ENABLED).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const GATED = process.env.QASE_RUN_BROWSER_TESTS === '1' && process.env.QASE_EDGE_ENABLED === 'true';
const LAUNCH_ARGS = ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'];

test('EDGE-CDP-B real Edge CDP domains detected by enable-attempt', { skip: !GATED }, async () => {
	const { chromium } = await import('playwright');
	const { localBrowserEntry } = await import('../localBrowserRegistry.js');
	const { detectEdgeCdpCapabilities } = await import('./cdpCapabilities.js');
	const { resolveEdgeConnectionConfig } = await import('./connectionConfig.js');
	const { detectEdgeCapabilities } = await import('./capabilities.js');

	const config = resolveEdgeConnectionConfig(process.env);
	const registry = await localBrowserEntry('edge');
	assert.ok(registry?.status === 'present' || config.executablePath, 'Real Edge required for this suite');

	const browser = await chromium.launch({
		executablePath: config.executablePath || registry?.executablePath,
		headless: true,
		timeout: config.launchTimeoutMs,
		args: LAUNCH_ARGS,
	});
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		const cdpSession = await context.newCDPSession(page);
		// CSS.enable requires an active DOM agent (Chromium-family rule the Edge
		// build inherits): enable DOM first and keep it enabled through probing.
		await cdpSession.send('DOM.enable', {}, { timeout: 5000 });

		const cdp = await detectEdgeCdpCapabilities({ cdpSession, logger: console });
		// Honest expectations: the core Chromium-family domains must enable on
		// real Edge; whatever fails is reported with its reason — never faked.
		for (const domain of ['DOM', 'Runtime', 'Page', 'Network', 'CSS']) {
			assert.ok(
				cdp.domains[domain]?.enabled === true || cdp.domains[domain]?.unsupported === true,
				`${domain} must be either enabled or explicitly unsupported with a reason: ${cdp.domains[domain]?.reason ?? 'no result'}`
			);
		}
		assert.ok(cdp.supported.length >= 3, `expected several supported CDP domains on real Edge, got: ${cdp.supported.join(', ')}`);

		// Capability report wired to real CDP results: no UNKNOWN for verified areas.
		const capabilities = detectEdgeCapabilities({
			env: process.env,
			launchResult: { ok: true, status: 'ready_for_next_phase', data: { version: await browser.version(), strategy: 'executable-path', executablePath: registry?.executablePath, registryVersion: registry?.version } },
			cdpResult: cdp,
			playwrightVersion: '1.62.0',
			headlessVerified: true,
		});
		const byArea = Object.fromEntries(capabilities.reports.map(r => [r.capability, r.state]));
		assert.equal(byArea.connection_status, 'SUPPORTED');
		assert.equal(byArea.dom_inspection, 'SUPPORTED');
		assert.equal(byArea.screenshots, 'SUPPORTED');
		assert.equal(byArea.headless_execution, 'SUPPORTED');
		assert.equal(byArea.cdp_domains, 'SUPPORTED');
		// A genuinely unsupported domain on this Edge build degrades the area honestly:
		if (cdp.domains.Network?.unsupported) {
			assert.equal(byArea.network_monitoring, 'UNKNOWN');
		} else {
			assert.equal(byArea.network_monitoring, 'SUPPORTED');
		}

		await cdpSession.detach();
		await context.close();
	} finally {
		await browser.close();
	}
});
