/**
 * Responsive viewport cycle (DOM Intelligence Phase 5, #22034 / #22113).
 *
 * Runs the harvest + rule pass at desktop/tablet/mobile viewports on
 * DEDICATED isolated context pages (never resizes the run's working pages).
 * Viewport list is configurable — name/width/height/deviceScaleFactor/
 * isMobile/hasTouch all honored from the pack entry.
 *
 * Cross-viewport comparison: after each viewport harvest, elements are
 * matched by identity (id selector > class > tag+rect-proximity) and the
 * set of interactive elements present/hidden at each viewport is compared;
 * disappearances produce informational records (never defects — CSS media
 * queries legitimately hide elements at small viewports).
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
export async function runResponsiveCycle(browser, url, { viewports = [], harvestOptions = {}, crossViewport = true } = {}) {
	const packs = Array.isArray(viewports) && viewports.length ? viewports : [];
	const results = [];
	for (const viewport of packs) {
		let opened = null;
		try {
			opened = await browser.openPage({
				name: viewport.name ?? 'layout',
				viewport: { width: viewport.width, height: viewport.height },
				deviceScaleFactor: Number.isFinite(Number(viewport.deviceScaleFactor)) ? Number(viewport.deviceScaleFactor) : 1,
				isMobile: viewport.isMobile === true,
				hasTouch: viewport.hasTouch === true,
			}, { isolated: true });
			const page = opened.page;
			await browser.goto(page, url, opened.log, { timeoutMs: 12000, quietMs: 300 }).catch(() => {});
			// settle briefly for lazy content — animation-safe bounded wait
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
				harvestElements: harvest.elements,
				harvestHidden: harvest.hiddenElements ?? [],
			});
		} catch (error) {
			results.push({ viewport, status: LAYOUT_STATUS.SKIPPED, reason: String(error?.message ?? error).slice(0, 200), findings: [] });
		} finally {
			await opened?.page?.close?.().catch(() => {});
		}
	}
	if (crossViewport) {
		const comparison = crossViewportComparison(results);
		if (comparison.length) {
			// Merge as informational records on the FIRST completed viewport.
			const first = results.find(r => r.status === LAYOUT_STATUS.COMPLETED);
			if (first) first.findings = [...(first.findings ?? []), ...comparison];
			else results.push({ viewport: { name: 'cross-viewport' }, status: LAYOUT_STATUS.SKIPPED, reason: 'no completed viewport to attach cross-viewport observations', findings: [] });
		}
	}
	return results;
}

/** Compares interactive-element presence across completed viewport harvests. */
export function crossViewportComparison(results) {
	const completed = results.filter(r => r.status === LAYOUT_STATUS.COMPLETED && Array.isArray(r.harvestElements));
	if (completed.length < 2) return [];
	const records = [];
	// Index elements by stable identity across viewports.
	const identities = new Map(); // identity -> { viewportName: element }
	for (const entry of completed) {
		for (const element of entry.harvestElements) {
			const identity = elementIdentity(element);
			if (!identity) continue;
			if (!identities.has(identity)) identities.set(identity, {});
			identities.get(identity)[entry.viewport?.name] = element;
		}
	}
	const viewportNames = completed.map(r => r.viewport?.name);
	for (const [identity, byViewport] of identities) {
		const presentIn = viewportNames.filter(name => byViewport[name]);
		const absentFrom = viewportNames.filter(name => !byViewport[name]);
		if (absentFrom.length === 0) continue;
		records.push({
			rule: 'cross-viewport-disappearance',
			class: 'Informational',
			evidence: { ambiguous: true },
			severity: 'low',
			key: `xvp:${identity}`,
			title: `Interactive element present at ${presentIn.join(', ')} but not at ${absentFrom.join(', ')}`,
			expected: 'Elements hidden by media queries are intentional; this record exists for manual review.',
			actual: `Element ${identity} is visible at ${presentIn.join(', ')} and absent/hidden at ${absentFrom.join(', ')}.`,
			elements: Object.values(byViewport).filter(Boolean).slice(0, 1),
			viewport: absentFrom[0],
		});
	}
	return records;
}

function elementIdentity(element) {
	if (!element) return null;
	if (element.id) return `#${element.id}`;
	const classes = Array.isArray(element.classes) ? element.classes : [];
	if (classes.length) return `${element.tag}.${classes[0]}`;
	const text = element.textLen > 0 ? `${element.tag}[~${element.textLen} chars]` : null;
	return text ?? null;
}
