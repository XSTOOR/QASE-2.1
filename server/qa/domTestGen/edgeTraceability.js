/**
 * Phase 11 Edge (#24932) · Element→test traceability engine.
 *
 * Stable element identity = elementId + fingerprint (+ page URL + inspection
 * id), NEVER the CSS selector alone — a selector can match a different node
 * after a redesign; the fingerprint proves whether it is the same evidence
 * node. Built on the EXISTING ai_test_case_dom_mappings table (migration
 * 061) and its aiRepo — no new schema.
 *
 * Exports:
 *   TRACEABILITY_VERSION
 *   buildMappingForCandidate(candidate, { context, edge }) — one mapping row
 *     (aiRepo.recordDomMappings input shape) for a generated candidate.
 *   detectDomChanges(context, previousMappings) — compares a CURRENT context
 *     inventory against previously recorded mappings:
 *       { changed: [pageUrl], missing: [...], fingerprintBySelector }
 *   revalidateMappings(mappings, context) — per mapping:
 *       { elementId, selector, status, reason }
 *       status ∈ revalidated | selector_moved | stale | unresolved |
 *                removed | unverified
 *   revalidateCandidates(candidates, context) — per candidate:
 *       { index, status, issues } — mirrors edgeValidation's vocabulary
 *       (dom_reference_changed) so the review UI shows one consistent
 *       staleness signal.
 *
 * HONESTY: a mapping with no current inspection is `unverified`, NEVER
 * silently revalidated. Only REAL inventory elements are revalidated.
 */
import { contextFingerprint } from './context.js';

export const TRACEABILITY_VERSION = '1.0.0';

export const REVALIDATION_STATUSES = Object.freeze([
	'revalidated',      // element id + fingerprint match the current inventory
	'selector_moved',   // fingerprint matches via elementId but the selector changed
	'stale',            // same page + selector, DIFFERENT fingerprint → changed node
	'removed',          // element no longer in the inventory for that page
	'unresolved',       // mapping has neither elementId nor selector to compare
	'unverified',       // no current inspection for the mapping's page
]);

/**
 * Build one DOM mapping row for a generated candidate (persisted via the
 * EXISTING aiRepo.recordDomMappings — the ai_test_case_dom_mappings shape).
 */
export function buildMappingForCandidate(candidate, { context = null, edge = null } = {}) {
	const element = resolveInventoryElement(candidate, context);
	const page = resolveInventoryPage(candidate, context);
	return {
		elementId: candidate?.elementId ?? element?.elementId ?? null,
		selector: candidate?.selector ?? element?.selector ?? null,
		fingerprint: candidate?.fingerprint ?? candidate?.extra?.fingerprint ?? element?.fingerprint ?? null,
		inspectionId: page?.inspectionId ?? candidate?.extra?.inspectionId ?? null,
		snapshotId: candidate?.extra?.snapshotId ?? null,
		browserScope: candidate?.browserScope ?? edge?.engine ?? null,
		pageUrl: candidate?.targetPage ?? page?.url ?? null,
		inspectedAt: null,
	};
}

/**
 * Detect DOM changes between a CURRENT context inventory and the previously
 * recorded mappings. Returns:
 *   changed    — [{ pageUrl, fingerprint, elementId, selector }] for elements
 *                whose fingerprint differs from a recorded mapping on the
 *                same page+selector (feed to aiRepo.markDomMappingsStale).
 *   removed    — recorded elementIds/selectors no longer in the inventory.
 *   unchanged  — count of mappings that still match exactly.
 */
export function detectDomChanges(context, previousMappings = []) {
	const inventory = contextInventory(context);
	const byPage = new Map();
	for (const element of inventory) {
		if (!element.pageUrl) continue;
		if (!byPage.has(element.pageUrl)) byPage.set(element.pageUrl, []);
		byPage.get(element.pageUrl).push(element);
	}
	const changes = { changed: [], removed: [], unchanged: 0 };
	const seen = new Set();
	for (const mapping of previousMappings ?? []) {
		if (!mapping || typeof mapping !== 'object') continue;
		const key = mappingKey(mapping);
		if (seen.has(key)) continue;
		seen.add(key);
		const pageElements = byPage.get(mapping.pageUrl) ?? [];
		if (!pageElements.length) continue; // page not re-inspected → unverified, not changed
		const current = pageElements.find(element => sameElement(mapping, element));
		if (!current) {
			changes.removed.push({ pageUrl: mapping.pageUrl, elementId: mapping.elementId ?? null, selector: mapping.selector ?? null });
			continue;
		}
		if (mapping.fingerprint && current.fingerprint && mapping.fingerprint !== current.fingerprint) {
			changes.changed.push({
				pageUrl: mapping.pageUrl,
				elementId: current.elementId ?? mapping.elementId ?? null,
				selector: current.selector ?? mapping.selector ?? null,
				fingerprint: current.fingerprint,
				previousFingerprint: mapping.fingerprint,
			});
			continue;
		}
		changes.unchanged++;
	}
	return changes;
}

/**
 * Revalidate recorded mappings against a current context: per-mapping status
 * with a human-readable reason. Identity is elementId + fingerprint, with the
 * selector as a fallback locator only.
 */
export function revalidateMappings(mappings, context) {
	const inventory = contextInventory(context);
	const results = [];
	for (const mapping of mappings ?? []) {
		if (!mapping || typeof mapping !== 'object') continue;
		results.push(revalidateMapping(mapping, inventory));
	}
	return results;
}

function revalidateMapping(mapping, inventory) {
	const pageUrl = mapping.pageUrl ?? null;
	const samePage = inventory.filter(element => element.pageUrl === pageUrl);
	if (pageUrl && !samePage.length) {
		return statusRow(mapping, 'unverified', 'The mapping\'s page was not part of the latest inspection — the reference cannot be verified.');
	}
	// Identity order: elementId first, then selector, then fingerprint.
	let current = null;
	if (mapping.elementId) current = samePage.find(element => element.elementId === mapping.elementId);
	if (!current && mapping.selector) current = samePage.find(element => element.selector === mapping.selector);
	if (!current && mapping.fingerprint) current = samePage.find(element => element.fingerprint === mapping.fingerprint);
	if (!current) {
		if (!mapping.elementId && !mapping.selector && !mapping.fingerprint) {
			return statusRow(mapping, 'unresolved', 'The mapping carries no element id, selector or fingerprint to compare.');
		}
		return statusRow(mapping, 'removed', 'The mapped element is no longer present on the inspected page.');
	}
	if (mapping.fingerprint && current.fingerprint && mapping.fingerprint !== current.fingerprint) {
		return statusRow(mapping, 'stale', 'The element at this reference has a different fingerprint — the DOM node changed since the mapping was recorded.');
	}
	if (mapping.selector && current.selector && mapping.selector !== current.selector) {
		return statusRow(mapping, 'selector_moved', 'The element is still present (fingerprint matches) but its recorded selector changed — update the locator before executing.');
	}
	return statusRow(mapping, 'revalidated', 'The element id, selector and fingerprint all match the current inspection.');
}

/**
 * Revalidate GENERATED candidates (pre-save selector revalidation, phase
 * prompt §6): per-candidate status + issues mirroring edgeValidation's
 * vocabulary so one staleness signal serves the whole review surface.
 */
export function revalidateCandidates(candidates, context) {
	const inventory = contextInventory(context);
	return (candidates ?? []).map((candidate, index) => {
		const mapping = buildMappingForCandidate(candidate, { context });
		const result = revalidateMapping(mapping, inventory);
		const issues = [];
		let status = result.status;
		if (status === 'stale') {
			status = 'dom_reference_changed';
			issues.push(result.reason);
		} else if (status === 'removed') {
			status = 'dom_reference_changed';
			issues.push(result.reason);
		} else if (status === 'selector_moved') {
			issues.push(result.reason);
		} else if (status === 'unresolved' || status === 'unverified') {
			issues.push(result.reason);
		}
		return { index, status, issues, mapping };
	});
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function contextInventory(context) {
	const pages = Array.isArray(context?.pages) ? context.pages : [];
	const elements = [];
	for (const page of pages) {
		for (const element of page.elements ?? []) {
			elements.push({
				pageUrl: page.url ?? null,
				elementId: element.elementId ?? null,
				selector: element.selector ?? null,
				xpath: element.xpath ?? null,
				fingerprint: element.fingerprint ?? null,
			});
		}
	}
	return elements;
}

function sameElement(mapping, element) {
	if (mapping.elementId && element.elementId) return mapping.elementId === element.elementId;
	if (mapping.selector && element.selector) return mapping.selector === element.selector;
	if (mapping.fingerprint && element.fingerprint) return mapping.fingerprint === element.fingerprint;
	return false;
}

function mappingKey(mapping) {
	return `${mapping.pageUrl ?? ''}|${mapping.elementId ?? ''}|${mapping.selector ?? ''}|${mapping.fingerprint ?? ''}`;
}

function statusRow(mapping, status, reason) {
	return {
		elementId: mapping.elementId ?? null,
		selector: mapping.selector ?? null,
		fingerprint: mapping.fingerprint ?? null,
		pageUrl: mapping.pageUrl ?? null,
		status,
		reason,
	};
}

/** Shared fingerprint helper re-exported for the Edge job runner. */
export { contextFingerprint };

function resolveInventoryElement(candidate, context) {
	const pages = Array.isArray(context?.pages) ? context.pages : [];
	for (const page of pages) {
		for (const element of page.elements ?? []) {
			if (candidate?.elementId && element.elementId === candidate.elementId) return element;
			if (candidate?.selector && element.selector === candidate.selector && sameUrl(page.url, candidate.targetPage)) return element;
		}
	}
	return null;
}

function resolveInventoryPage(candidate, context) {
	const pages = Array.isArray(context?.pages) ? context.pages : [];
	return pages.find(page => sameUrl(page.url, candidate?.targetPage)) ?? null;
}

function sameUrl(a, b) {
	if (!a || !b) return false;
	return String(a).trim() === String(b).trim();
}
