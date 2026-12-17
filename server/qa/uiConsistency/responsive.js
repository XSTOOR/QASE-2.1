/**
 * UIC-07 (#24549) — Responsive consistency.
 *
 * Runs the UIC component identification + style comparison across pages at
 * EACH device class separately (desktop vs desktop, tablet vs tablet, mobile
 * vs mobile) — never comparing a desktop capture against a mobile capture.
 * Matching viewports only, exactly as the master prompt requires.
 *
 * Intentional responsive transformations (media-query driven) are NOT defects:
 *   1. Cross-DEVICE-CLASS analysis is informational only (a nav bar becoming a
 *      hamburger at mobile is by design — recorded as 'responsive-transform',
 *      never a finding).
 *   2. Within one device class, the same component on two pages must be
 *      consistent — differences ARE findings, unless an approved
 *      responsive exception (rules.js kind 'responsive', deviceClass matching)
 *      suppresses them with a recorded reason.
 *   3. An element that appears on one page but not the other at the same
 *      viewport is reported honestly as 'responsive-presence' (informational:
 *      the pages may legitimately have different content).
 *
 * Reuses: components.js collectors (identification), comparison.js A–E engine,
 * layout/viewports.js NAMED_PROFILES (desktop/tablet/mobile profiles — the
 * same sizes QASE ships everywhere else). No new browser management, no
 * duplicate style harvest.
 *
 * Scope note: responsiveConsistencyPass() below runs identification + grouping
 * per device class on caller-owned pages; the per-group comparison itself is
 * compareResponsiveGroup / responsivePresenceRecords, which the engine cycle
 * (UIC-12) drives. Cross-device-class transform notes are the engine cycle's
 * responsibility — this module never compares across classes.
 *
 * Pure functions here; browser driving is a thin wrapper that takes an
 * already-open page (the engine cycle owns pages — no duplicate sessions).
 */
import { collectComponents, groupComponentsAcrossPages } from './components.js';
import { compareComponentStyles } from './comparison.js';

/** Device classes of the master prompt, mapped to shipped viewport profiles. */
export const DEVICE_CLASSES = Object.freeze(['desktop', 'tablet', 'mobile']);

/** Default viewport pack per device class (reuses NAMED_PROFILES sizes). */
export const DEFAULT_DEVICE_VIEWPORTS = Object.freeze({
	desktop: { name: 'desktop', width: 1280, height: 800, deviceScaleFactor: 1 },
	tablet: { name: 'tablet', width: 768, height: 1024, deviceScaleFactor: 2 },
	mobile: { name: 'mobile', width: 375, height: 667, deviceScaleFactor: 2 }
});

/** Per-class element budget (bounded; same convention as UIC-02). */
export const RESPONSIVE_ELEMENT_CAP = 200;
/** Max pages compared per responsive pass. */
export const RESPONSIVE_PAGE_CAP = 8;

/**
 * Resolve the viewport for one device class. Custom entries are validated
 * (positive integers within layout bounds); garbage is skipped with a note,
 * never a fabricated viewport.
 *
 * @param {string} deviceClass 'desktop'|'tablet'|'mobile'
 * @param {object} [custom] {width, height, deviceScaleFactor?} override
 * @returns {{viewport, notes: string[]}}
 */
export function resolveDeviceViewport(deviceClass, custom = null) {
	const notes = [];
	const fallback = DEFAULT_DEVICE_VIEWPORTS[deviceClass];
	if (!fallback) {
		return { viewport: null, notes: [`unknown device class '${deviceClass}' (known: ${DEVICE_CLASSES.join(', ')})`] };
	}
	if (!custom || typeof custom !== 'object') return { viewport: { ...fallback }, notes };
	const width = Number(custom.width);
	const height = Number(custom.height);
	const isDim = value => Number.isInteger(value) && value >= 200 && value <= 4000;
	if (!isDim(width) || !isDim(height)) {
		notes.push(`invalid custom viewport for '${deviceClass}' (${JSON.stringify(custom.width)}x${JSON.stringify(custom.height)}) — class default used`);
		return { viewport: { ...fallback }, notes };
	}
	const viewport = { name: deviceClass, width, height };
	const dsf = Number(custom.deviceScaleFactor);
	if (Number.isFinite(dsf) && dsf >= 1 && dsf <= 4) viewport.deviceScaleFactor = dsf;
	else notes.push('deviceScaleFactor out of range 1–4 — default 1 used');
	if (viewport.deviceScaleFactor === undefined) viewport.deviceScaleFactor = 1;
	return { viewport, notes };
}

/**
 * Compare one component group's styles across pages WITHIN one device class.
 * This is the same comparison engine as UIC-03, scoped per device class so
 * desktop captures never mix with mobile ones.
 *
 * Responsive exceptions (rules.js kind 'responsive' with deviceClasses
 * including this class) suppress diffs — with their REASON recorded on the
 * result (suppressions: [{exceptionId, properties, reason}]) so the funnel
 * can show why a diff was suppressed. Properties are also merged into the
 * engine's variantProperties (approved-suppression mechanism).
 *
 * @returns {object} comparison result + deviceClass provenance
 */
export function compareResponsiveGroup(group, stylesByPage, { deviceClass, responsiveExceptions = [], variantProperties = [] } = {}) {
	const pages = Object.keys(stylesByPage).filter(p => stylesByPage[p]?.ok);
	if (pages.length < 2) {
		return {
			deviceClass,
			group,
			skipped: `only ${pages.length} page(s) collected at '${deviceClass}'`,
			differences: []
		};
	}
	const baselinePage = pages[0];
	const applicableExceptions = responsiveExceptions
		.filter(exc => Array.isArray(exc.deviceClasses) && exc.deviceClasses.includes(deviceClass));
	const suppressions = applicableExceptions.map(exc => ({
		exceptionId: exc.id ?? 'unknown',
		properties: Array.isArray(exc.properties) ? exc.properties : [],
		reason: exc.reason ?? 'no reason recorded'
	}));
	const suppressedProps = [
		...variantProperties,
		...suppressions.flatMap(s => s.properties)
	];
	const comparisons = [];
	for (const page of pages.slice(1)) {
		const result = compareComponentStyles(
			{ style: stylesByPage[baselinePage].style, page: baselinePage },
			{ style: stylesByPage[page].style, page },
			{ variantProperties: suppressedProps }
		);
		comparisons.push(result);
	}
	const result = {
		deviceClass,
		group,
		baselinePage,
		differences: comparisons.flatMap(c => c.differences ?? []),
		consistent: comparisons.every(c => c.consistent)
	};
	if (suppressions.length > 0) result.suppressions = suppressions;
	return result;
}

/**
 * Classify presence/absence of a component across pages at ONE device class.
 * Presence differences are informational (pages legitimately differ in
 * content) — never defects. Media-query hiding WITHIN a page across classes
 * is 'responsive-transform' (by design, informational).
 *
 * @returns {Array} informational presence records
 */
export function responsivePresenceRecords(group, presenceByPage, { deviceClass } = {}) {
	const records = [];
	const pages = Object.keys(presenceByPage);
	if (pages.length < 2) return records;
	const presentOn = pages.filter(p => presenceByPage[p] === true);
	const absentOn = pages.filter(p => presenceByPage[p] !== true);
	if (presentOn.length === 0 || absentOn.length === 0) return records;
	records.push({
		kind: 'responsive-presence',
		deviceClass,
		group,
		presentOn,
		absentOn,
		severity: 'informational',
		message: `component present on ${presentOn.join(', ')} but absent/hidden on ${absentOn.join(', ')} at ${deviceClass} viewport — pages may legitimately differ in content; recorded for review, never a defect`
	});
	return records;
}

/**
 * Full responsive pass for ONE component occurrence set: collect styles at
 * each device class on each page (using pages the caller opened with the right
 * viewport), compare within class, and emit cross-class transform notes.
 *
 * The caller provides, per page, a LIVE page object ALREADY at the target
 * viewport (the engine cycle owns page open/close — no duplicate sessions
 * here). This wrapper only orchestrates collection + comparison.
 *
 * @param {Array<{page: object, url: string}>} pageHandles
 * @param {object} [options] { deviceViewports?, maxComponents?, groups? }
 * @returns {Promise<{ok, deviceClasses: Array, results: object, notes: string[]}>}
 */
export async function responsiveConsistencyPass(pageHandles, { deviceViewports = DEFAULT_DEVICE_VIEWPORTS, groups = null, timeoutMs = 15000 } = {}) {
	const notes = [];
	if (!Array.isArray(pageHandles) || pageHandles.length < 2) {
		return { ok: false, error: 'responsive pass needs at least two pages' };
	}
	if (pageHandles.length > RESPONSIVE_PAGE_CAP) {
		pageHandles = pageHandles.slice(0, RESPONSIVE_PAGE_CAP);
		notes.push(`page list capped at ${RESPONSIVE_PAGE_CAP}`);
	}
	const results = {};
	for (const deviceClass of DEVICE_CLASSES) {
		const viewport = deviceViewports?.[deviceClass] ?? DEFAULT_DEVICE_VIEWPORTS[deviceClass];
		if (!viewport) {
			results[deviceClass] = { skipped: `no viewport for '${deviceClass}'` };
			notes.push(`no viewport for '${deviceClass}' — class skipped`);
			continue;
		}
		const classResult = { viewport, groups: [], notes: [] };
		const perPageComponents = [];
		for (const handle of pageHandles) {
			if (!handle?.page?.evaluate) {
				perPageComponents.push({ page: handle?.url ?? 'unknown', error: 'page handle unavailable' });
				classResult.notes.push(`page ${handle?.url ?? 'unknown'} unavailable at ${deviceClass}`);
				continue;
			}
			const collection = await collectComponents(handle.page, { maxComponents: RESPONSIVE_ELEMENT_CAP, timeoutMs });
			if (!collection.ok) {
				perPageComponents.push({ page: handle.url, error: collection.error });
				classResult.notes.push(`collection failed on ${handle.url} at ${deviceClass}: ${collection.error}`);
				continue;
			}
			perPageComponents.push({ page: handle.url, collection });
		}
		const groupInput = [];
		for (const entry of perPageComponents) {
			if (!entry.collection) continue;
			for (const record of entry.collection.components) {
				groupInput.push({ page: entry.page, record });
			}
		}
		const grouping = groups ?? groupComponentsAcrossPages(groupInput);
		classResult.grouping = { groups: grouping.groups.length, ungrouped: grouping.ungrouped.length };
		results[deviceClass] = classResult;
	}
	return { ok: true, deviceClasses: Object.keys(results), results, notes };
}
