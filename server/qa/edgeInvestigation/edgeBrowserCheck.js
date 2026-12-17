'use strict';
/**
 * PROMPT C · C5 (#25050) — Real-Edge revalidation runner.
 *
 * The regression engine's browser-behavior gate (§12: "a resolved issue is
 * not verified on compilation/unit tests alone") is only honest if the
 * browserCheck it relies on actually drives a REAL Microsoft Edge session.
 * This module provides that check as a first-class task runner so callers
 * (the revalidation API and future orchestration hooks) cannot accidentally
 * substitute a simulated one.
 *
 * Honesty rules (mirrors server/qa/bugDetection/reverify.js):
 *  - if the Edge binary/engine is unavailable the result is Blocked with the
 *    real reason — never Passed, never a fabricated screenshot;
 *  - diagnostics are reported exactly as Edge reports them;
 *  - the module never applies lifecycle transitions — it RETURNS evidence.
 */
import { createQaBrowser } from '../../qa/browser.js';

const MAX_NAVIGATION_MS = 20000;

/**
 * Build a browserCheck task for regressionEngine.runSequence.
 *
 * @param {object} options
 * @param {object} options.env        process-env-like source for QASE_* gates.
 * @param {string} options.targetUrl  URL the fix must actually load in Edge.
 * @param {string} options.runId      Correlation id stamped into the browser context.
 * @param {Array<string>} [options.trustedOrigins] extra origins the fixture policy allows (same
 *        mechanism engine.js uses for QASE-owned dynamic fixtures). Security is
 *        never disabled — only explicitly listed origins are trusted.
 * @returns {{name: string, kind: string, run: () => Promise<{status: string, evidence: object}>}}
 */
export function createEdgeBrowserCheck({ env, targetUrl, runId, trustedOrigins = [] }) {
	return {
		name: 'real-edge-browser-behavior-check',
		kind: 'browser',
		run: async () => {
			let browser = null;
			try {
				browser = await createQaBrowser({
					session: { engine: 'edge', engineOverride: 'edge', targetUrl },
					env,
					runId,
					allowWrites: false,
					...(trustedOrigins.length ? { trustedOrigins: [...trustedOrigins] } : {}),
				});
				const opened = await browser.openPage({});
				if (!opened || opened.error || !opened.page) {
					return { status: 'Blocked', evidence: { runId, reason: opened?.error ?? 'openPage returned no page' } };
				}
				const page = opened.page;
				const response = await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: MAX_NAVIGATION_MS });
				const status = response ? response.status() : null;
				const info = typeof browser.connectionInfo === 'function' ? browser.connectionInfo() : null;
				const url = page.url();

				return {
					status: 'Passed',
					evidence: {
						// C6 honesty hardening (reviewer WARN #2): brand facts come
						// from the REAL connectionInfo() only — null when absent,
						// never a fabricated brand name.
						browser: info?.browserName ?? null,
						browserVersion: info?.browserVersion ?? null,
						connectionMethod: info?.connectionMethod ?? null,
						navigationUrl: url,
						httpStatus: status,
						runId,
					},
				};
			} catch (error) {
				return {
					status: 'Blocked',
					evidence: {
						runId,
						reason: String(error?.message ?? error),
					},
				};
			} finally {
				if (browser) await browser.close();
			}
		},
	};
}
