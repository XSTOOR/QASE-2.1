/**
 * Firefox deep-matrix (#23138) + Safari/WebKit channel (#23273) — shared
 * browser launcher for browser tests.
 *
 * Lets the per-phase verification suites run on a REAL Firefox or REAL
 * WebKit (Safari engine) launch without touching production engine
 * behavior:
 *
 *   import { launchTestBrowser } from '../testing/testBrowser.js';
 *   const browser = await launchTestBrowser();          // chromium | firefox | webkit per env
 *   const page = await browser.newPage();
 *
 * The default remains chromium (every existing suite keeps its behavior).
 * QASE_FIREFOX_TESTS=1 selects the firefox channel; QASE_WEBKIT_TESTS=1
 * selects the webkit channel via the PRODUCTION resolution path
 * (server/browserEngines.js resolveEngine — same GTK MiniBrowser + Xvfb
 * handling the live app uses), so tests exercise the exact engine real
 * runs get. The webkit channel is honored only under the standard gate
 * QASE_RUN_BROWSER_TESTS=1 as well.
 */
'use strict';

const FIREFOX = process.env.QASE_FIREFOX_TESTS === '1';
const WEBKIT = process.env.QASE_WEBKIT_TESTS === '1';

/**
 * Launch a browser for verification purposes. Returns a Playwright Browser.
 * @param {object} [launchOptions] forwarded to the channel's launch();
 *   for webkit these merge over the production-resolved launch options.
 */
export async function launchTestBrowser(launchOptions = {}) {
	if (WEBKIT) {
		const { resolveEngine } = await import('../browserEngines.js');
		const engine = await resolveEngine('webkit');
		if (!engine.available) {
			// Honest failure: the engine bundle/display genuinely is missing.
			throw new Error(`WebKit (Safari engine) test launch unavailable: ${engine.reason ?? 'unknown reason'}`);
		}
		return engine.type.launch({ ...engine.launch, ...launchOptions });
	}
	const { chromium, firefox } = await import('playwright');
	if (FIREFOX) {
		// firefox.launch() throws a clear error when the channel is absent,
		// which is the honest outcome for an uninstalled engine.
		return firefox.launch({ headless: true, ...launchOptions });
	}
	return chromium.launch({ headless: true, ...launchOptions });
}

/** True when the deep-matrix asks for Firefox runs. */
export const wantsFirefox = FIREFOX;

/** True when the deep-matrix asks for WebKit (Safari engine) runs. */
export const wantsWebKit = WEBKIT;
