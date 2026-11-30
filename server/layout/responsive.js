/**
 * Responsive viewport cycle (DOM Intelligence Phase 5, #22034).
 *
 * Runs the harvest + rule pass at desktop/tablet/mobile viewports on
 * DEDICATED isolated context pages (never resizes the run's working pages).
 * Viewport list is configurable (max 3 by default, from LAYOUT_VIEWPORTS).
 *
 * Uses the QASE browser layer's openPage(profile, { isolated: true }) with
 * synthetic profiles carrying the requested viewport — the same mechanism
 * the run itself uses for device profiles.
 *
 * Capability-honest: if a viewport cycle cannot run (navigation blocked,
 * harvest timeout), that viewport is reported skipped with a reason —
 * never a failure of the whole analysis.
 */
import { harvestLayout } from './properties.js';
import { applyLayoutRules } from './defects.js';
import { LAYOUT_STATUS } from './status.js';

/**
 * @param {object} browser  the createQaBrowser() result
 * @param {string} url
 */
export async function runResponsiveCycle(browser, url, { viewports = [], harvestOptions = {} } = {}) {
	const packs = Array.isArray(viewports) && viewports.length ? viewports : [];
	const results = [];
	for (const viewport of packs) {
		let opened = null;
		try {
			opened = await browser.openPage({ name: viewport.name ?? 'layout', viewport: { width: viewport.width, height: viewport.height }, deviceScaleFactor: 1, isMobile: false, hasTouch: false }, { isolated: true });
			const page = opened.page;
			await browser.goto(page, url, opened.log, { timeoutMs: 12000, quietMs: 300 }).catch(() => {});
			// settle briefly for lazy content
			await page.waitForTimeout(400).catch(() => {});
			const harvest = await harvestLayout(page, harvestOptions);
			if (!harvest.ok) {
				results.push({ viewport, status: LAYOUT_STATUS.SKIPPED, reason: harvest.error, findings: [] });
				continue;
			}
			const findings = applyLayoutRules(harvest, viewport);
			results.push({
				viewport,
				status: LAYOUT_STATUS.COMPLETED,
				summary: { elements: harvest.elements.length, capped: harvest.capped === true },
				findings,
			});
		} catch (error) {
			results.push({ viewport, status: LAYOUT_STATUS.SKIPPED, reason: String(error?.message ?? error).slice(0, 200), findings: [] });
		} finally {
			await opened?.page?.close?.().catch(() => {});
		}
	}
	return results;
}
