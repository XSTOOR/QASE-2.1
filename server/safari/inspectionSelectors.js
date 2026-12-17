/**
 * Safari DOM Intelligence Engine — Phase 03 · selector generation,
 * round-trip validation & status stamping (ticket #23533).
 *
 * Generation reuses the PURE builders of server/dom/selectors.js
 * (buildCssSelector / buildXPath — strategy order #id > test-attr >
 * aria > name > text > positional path, generated classes never used).
 * Validation re-queries the page through the Safari page facade
 * (facade.evaluate with the passive count script — querySelectorAll /
 * document.evaluate only, never clicks) in bounded chunks, and stamps
 * the six-status vocabulary of server/dom/selectorStatus.js onto every
 * record: valid-unique / valid-multiple / invalid / unstable /
 * unsupported / not-verified.
 *
 * HONESTY: unit tests run this against LABELED FAKES (fakeDriver) —
 * results prove the server-side pipeline, NOT native Safari behavior.
 * Live validation is deferred until a real macOS WebDriver endpoint
 * exists (deviation authorized 2026-12-08).
 *
 * No CDP, no Chromium APIs, never Playwright WebKit as Safari.
 */
import { buildCssSelector, buildXPath } from '../dom/selectors.js';
import { trustedScript } from './trustedProbe.js';
import { selectorStatus, recordSelectorStatuses, summarizeSelectorStatuses } from '../dom/selectorStatus.js';

/** Max selectors per validation evaluate — keeps the script small (facade 2 MB cap). */
const VALIDATION_CHUNK = 100;

const EMPTY = Object.freeze({});

/**
 * Generation context from the extracted tree (mirrors engine.js):
 * duplicate id set + per-element sibling counts, plus the parent-link
 * chain the pure path builder walks (node.parent).
 */
function generationContext(records) {
	const byId = new Map(records.map(record => [record.elementId, record]));
	const idOwners = new Map();
	for (const record of records) {
		const id = record.attributes?.id;
		if (!id) continue;
		const owners = idOwners.get(id) ?? [];
		owners.push(record.elementId);
		idOwners.set(id, owners);
	}
	const duplicateIds = new Set();
	for (const [id, owners] of idOwners) if (owners.length > 1) duplicateIds.add(id);

	const siblingCounts = new Map();
	for (const record of records) {
		if (!record.parentElementId) continue;
		const parent = byId.get(record.parentElementId);
		if (!parent) continue;
		const sameTag = (parent.childElementIds ?? [])
			.map(id => byId.get(id))
			.filter(sibling => sibling && sibling.tagName === record.tagName);
		const index = sameTag.findIndex(sibling => sibling.elementId === record.elementId);
		if (index >= 0) siblingCounts.set(record.elementId, { index, sameTag: sameTag.length, total: (parent.childElementIds ?? []).length });
	}

	// Link a `parent` chain (buildPath walks node.parent) from the raw ids.
	const linked = records.map(record => ({
		...record,
		aria: { role: record.role ?? '', label: record.ariaLabel ?? record.attributes?.['aria-label'] ?? '' },
		parent: record.parentElementId ? byId.get(record.parentElementId) ?? null : null
	}));

	return { duplicateIds, siblingCounts, linked };
}

/**
 * Generates selectors for raw extraction records (before assembly).
 * Stamps cssSelector / cssStrategy / xpathSelector onto each record.
 * @returns {{ records: object[], duplicateIds: Set, siblingCounts: Map }}
 */
export function generateSelectors(records) {
	const { duplicateIds, siblingCounts, linked } = generationContext(records);
	for (const record of linked) {
		const css = buildCssSelector(record, { duplicateIds, siblingCounts });
		record.cssSelector = css.selector;
		record.cssStrategy = css.strategy;
		record.xpathSelector = buildXPath(record, { duplicateIds, siblingCounts })?.selector ?? '';
	}
	return { records: linked, duplicateIds, siblingCounts };
}

/**
 * Passive round-trip validation through the Safari facade: counts matches
 * for each CSS / XPath selector on the live page, chunked to keep every
 * evaluate script small. Failures are honest: the chunk's selectors stay
 * not-verified (matchCount undefined), never guessed.
 * @param {object} facade Safari page facade
 * @param {object[]} records records carrying cssSelector / xpathSelector
 * @returns {Promise<Map>} elementId → { css?: number, xpath?: number }
 */
export async function validateSelectorsOnFacade(facade, records) {
	const results = new Map();
	const cssList = [];
	const xpathList = [];
	const order = [];
	for (const record of records) {
		if (record.cssSelector) { cssList.push(record.cssSelector); order.push({ id: record.elementId, kind: 'css' }); }
		if (record.xpathSelector) { xpathList.push(record.xpathSelector); order.push({ id: record.elementId, kind: 'xpath' }); }
	}
	if (!order.length) return results;

	// Chunk the ORDER (the interleaved css/xpath sequence), carrying the
	// respective list slices per chunk.
	const byId = new Map(records.map(record => [record.elementId, record]));
	let cssIndex = 0;
	let xpathIndex = 0;
	for (let start = 0; start < order.length; start += VALIDATION_CHUNK) {
		const chunk = order.slice(start, start + VALIDATION_CHUNK);
		const chunkCss = [];
		const chunkXpath = [];
		for (const entry of chunk) {
			if (entry.kind === 'css') chunkCss.push(cssList[cssIndex++]);
			else chunkXpath.push(xpathList[xpathIndex++]);
		}
	const SELECTOR_COUNT_SCRIPT = trustedScript(`return ((css, xpath) => {
			const out = { css: [], xpath: [] };
			for (const selector of css) {
				try { out.css.push(document.querySelectorAll(selector).length); } catch { out.css.push(-1); }
			}
			for (const selector of xpath) {
				try { const r = document.evaluate(selector, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null); out.xpath.push(r.snapshotLength); } catch { out.xpath.push(-1); }
			}
			return out;
		})(${JSON.stringify(chunkCss)}, ${JSON.stringify(chunkXpath)});`);
		const evaluated = await Promise.resolve(facade.evaluate(
			SELECTOR_COUNT_SCRIPT
		)).catch(() => null);
		const counts = evaluated?.ok === true ? evaluated.value : null;
		if (!counts) continue; // chunk failed: those selectors stay not-verified (honest)
		let chunkCssIndex = 0;
		let chunkXpathIndex = 0;
		for (const entry of chunk) {
			const count = entry.kind === 'css' ? counts.css?.[chunkCssIndex++] : counts.xpath?.[chunkXpathIndex++];
			if (count === -1 || count === undefined) continue;
			const result = results.get(entry.id) ?? {};
			result[entry.kind] = count;
			results.set(entry.id, result);
		}
	}
	void byId;
	return results;
}

/**
 * Stamps the six-status vocabulary + reliability onto ASSEMBLED records.
 * Records are frozen (createInspectionRecord) — this returns NEW records
 * with the statuses attached.
 * @param {object[]} records assembled 26-field records
 * @param {Map} validation elementId → { css, xpath } counts
 * @returns {object[]} new record objects with selectorStatuses/selectorReliability
 */
export function stampSelectorStatuses(records, validation) {
	return records.map(record => {
		if (record.inspectionStatus === 'failed' || !record.tagName) return record; // failed-assembly stubs keep their honest failure shape
		const statuses = recordSelectorStatuses(record, validation, record.cssStrategy ?? 'path');
		const counts = validation?.get?.(record.elementId) ?? EMPTY;
		const reliability = reliabilityFromStatuses(record, statuses, counts);
		return { ...record, selectorStatuses: statuses, selectorReliability: { ...reliability, strategy: record.cssStrategy ?? 'path' } };
	});
}

/** Reliability score from the six-status view (mirrors selectorReliability semantics). */
function reliabilityFromStatuses(record, statuses, counts) {
	const combined = statuses.combined;
	if (combined === 'valid-unique') {
		const stable = ['id', 'test-attribute', 'aria-label', 'name', 'role-name'].includes(record.cssStrategy);
		return { score: stable ? 'high' : 'medium', reason: stable ? 'stable strategy, unique' : 'unique but positional', uniqueMatch: true, matchCount: 1 };
	}
	if (combined === 'valid-multiple') return { score: 'low', reason: 'ambiguous', uniqueMatch: false, matchCount: counts.css ?? null };
	if (combined === 'invalid') return { score: 'low', reason: 'invalid', uniqueMatch: false, matchCount: 0 };
	if (combined === 'unstable') return { score: 'low', reason: 'unstable: generated values in selector', uniqueMatch: false, matchCount: counts.css ?? null };
	if (combined === 'unsupported') return { score: 'low', reason: 'unsupported selector shape', uniqueMatch: false, matchCount: null };
	return { score: 'unknown', reason: 'unvalidated', uniqueMatch: null };
}

/** Aggregate selector-status counts over a record set (reported, never guessed). */
export function safariSelectorSummary(records) {
	return summarizeSelectorStatuses(records);
}

export { selectorStatus };
