/**
 * DAE F9 (#24685): combined vision + DOM reasoning payloads.
 *
 * Pure computation only — no I/O, no model calls, no browser work. The
 * visual executor captures DOM context alongside a screenshot; this module
 * turns that pair into the text block the vision prompt carries, groups
 * multi-image requests, guards incompatible pairings, and fingerprints
 * evidence so unchanged shots are not re-analyzed.
 *
 * Invariants:
 *  - Nothing fabricated: absent DOM context degrades to today's
 *    screenshot+context behavior (payload function returns null and the
 *    caller sends what it always sent).
 *  - Element excerpt is bounded (element cap, text cap) and REDACTED —
 *    the extractor already redacts sensitive attributes/values, but this
 *    module re-clamps every text field defensively.
 *  - Multi-image grouping only ever joins shots of the SAME URL under the
 *    same engine family AND same viewport — the crossBrowserComparison
 *    image policy (COMPARISON_IMAGE_POLICY 'same-engine-family-and-
 *    viewport-only'). Anything else is a separate, single-image request.
 */

import { createHash } from 'node:crypto';
import { ENGINE_IDS } from '../browserEngines.js';

/** Same family map as crossBrowserComparison.js — one source of truth
 *  would be better, but importing from a sibling view module couples
 *  engines; the map is frozen and tiny, and this comment pins the sync. */
export const ENGINE_FAMILY = Object.freeze({
	chromium: 'chromium', edge: 'chromium', firefox: 'gecko', webkit: 'webkit'
});

export const COMBINED_PAYLOAD_POLICY = 'same-engine-family-and-viewport-only';

const MAX_PAYLOAD_ELEMENTS = 80;
const MAX_TEXT_FIELD = 120;
const MAX_TITLE_FIELD = 120;
const MAX_PROMPT_ELEMENTS = 60;

const clampText = (value, max = MAX_TEXT_FIELD) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/**
 * Build the DOM reasoning text block for one screenshot.
 * `domContext` shape (produced by the engine's capture site, from
 * extractDomHierarchy records + page facts):
 *   { title, elements: [{ tagName, elementType, text, attributes,
 *      elementId, parentElementId, depth }], counts, engine?, viewport?,
 *      executionId? }
 * Returns null when there is nothing honest to send (no elements, or the
 * excerpt would be empty) — the caller then keeps the legacy prompt.
 */
export function buildDomReasoningBlock(domContext = {}) {
	if (!domContext || typeof domContext !== 'object') return null;
	const elements = Array.isArray(domContext.elements) ? domContext.elements : [];
	if (!elements.length) return null;
	const lines = [];
	const title = clampText(domContext.title, MAX_TITLE_FIELD);
	if (title) lines.push(`Page title: ${title}`);
	const counts = domContext.counts && typeof domContext.counts === 'object' ? domContext.counts : {};
	if (Number.isFinite(counts.inspected)) lines.push(`DOM elements inspected: ${counts.inspected}${Number.isFinite(counts.uninspected) ? ` (+${counts.uninspected} not inspected)` : ''}`);
	// Element excerpt: document order, bounded, defensively re-clamped.
	const shown = elements.slice(0, MAX_PAYLOAD_ELEMENTS);
	const treeLines = [];
	for (const element of shown) {
		if (!element || typeof element !== 'object') continue;
		const tag = clampText(element.tagName, 40);
		if (!tag) continue;
		const type = clampText(element.elementType, 40);
		const text = clampText(element.text, MAX_TEXT_FIELD);
		const id = clampText(element.elementId, 64);
		const parentId = clampText(element.parentElementId, 64);
		const depth = Number.isInteger(element.depth) ? element.depth : null;
		const attrs = element.attributes && typeof element.attributes === 'object' ? element.attributes : {};
		// Two or three discriminating attributes max, redacted upstream;
		// re-clamped here defensively.
		const attrParts = [];
		for (const [key, value] of Object.entries(attrs)) {
			if (attrParts.length >= 3) break;
			const attrValue = clampText(value, 60);
			if (attrValue) attrParts.push(`${clampText(key, 30)}="${attrValue}"`);
		}
		const indent = depth != null ? '  '.repeat(Math.min(depth, 12)) : '';
		const locator = id ? (parentId ? ` #${id}→#${parentId}` : ` #${id}`) : '';
		treeLines.push(`${indent}${tag}${type && type !== tag ? ` (${type})` : ''}${locator}${attrParts.length ? ` ${attrParts.join(' ')}` : ''}${text ? ` — "${text}"` : ''}`);
	}
	if (!treeLines.length) return null;
	const elementExcerpt = treeLines.slice(0, MAX_PROMPT_ELEMENTS);
	if (treeLines.length > MAX_PROMPT_ELEMENTS) elementExcerpt.push(`(+${treeLines.length - MAX_PROMPT_ELEMENTS} more element lines not shown)`);
	if (shown.length < elements.length) elementExcerpt.push(`(+${elements.length - shown.length} more elements not shown)`);
	lines.push('DOM element excerpt (document order, id→parent):', ...elementExcerpt);
	return lines.join('\n');
}

/** Stable engine id for a shot — never a guess. */
function engineOfShot(shot = {}) {
	if (ENGINE_IDS.includes(shot.engine)) return shot.engine;
	return null;
}

/** Viewport identity for grouping: numeric w/h when present, else the label. */
function viewportIdentity(shot = {}) {
	const viewport = shot.viewport;
	if (viewport && typeof viewport === 'object' && Number.isFinite(viewport.width) && Number.isFinite(viewport.height)) {
		return `${viewport.width}x${viewport.height}`;
	}
	return clampText(viewport, 60) || null;
}

/**
 * Evidence fingerprint for one shot: url + viewport + content hash.
 * Unchanged evidence within a run (same screenshot bytes, same page, same
 * viewport) skips re-analysis. Pure + deterministic.
 */
export function shotFingerprint(shot = {}) {
	const url = clampText(shot.url, 500);
	const viewport = viewportIdentity(shot);
	const engine = engineOfShot(shot) ?? '';
	const bytesHash = Buffer.isBuffer(shot.bytes)
		? createHash('sha256').update(shot.bytes).digest('hex').slice(0, 16)
		: (typeof shot.bytes === 'string' && shot.bytes
			? createHash('sha256').update(shot.bytes).digest('hex').slice(0, 16)
			: 'no-bytes');
	return createHash('sha256').update([url, viewport ?? '', engine, bytesHash].join('|')).digest('hex').slice(0, 24);
}

/**
 * Pairing guard: may two shots share ONE multi-image request?
 * Same URL + same engine family + same viewport — nothing else.
 * Returns { allowed, reason } — never throws.
 */
export function pairingGuard(a = {}, b = {}) {
	if (clampText(a.url, 500) !== clampText(b.url, 500)) {
		return { allowed: false, reason: 'different URLs — separate requests' };
	}
	const engineA = engineOfShot(a);
	const engineB = engineOfShot(b);
	// Execution ids: shots from different executions are NEVER joined, even
	// when the engine and viewport happen to match.
	if (clampText(a.executionId, 64) !== clampText(b.executionId, 64)) {
		return { allowed: false, reason: 'different executions — never mixed' };
	}
	if (engineA && engineB) {
		if (ENGINE_FAMILY[engineA] !== ENGINE_FAMILY[engineB]) {
			return { allowed: false, reason: `engine families differ (${engineA} vs ${engineB}) — metadata only` };
		}
	} else if (engineA !== engineB) {
		return { allowed: false, reason: 'engine identity incomplete — metadata only' };
	}
	const viewportA = viewportIdentity(a);
	const viewportB = viewportIdentity(b);
	if (viewportA && viewportB) {
		if (viewportA !== viewportB) {
			return { allowed: false, reason: `viewports differ (${viewportA} vs ${viewportB}) — metadata only` };
		}
	} else if (viewportA !== viewportB) {
		return { allowed: false, reason: 'viewport identity incomplete — metadata only' };
	}
	return { allowed: true, reason: 'same URL, engine family, viewport and execution' };
}

/**
 * Group shots into multi-image request groups. Compatible shots of the same
 * URL are joined (up to maxImagesPerGroup); everything else stays alone.
 * Groups keep the input order (first-appearance); each group carries the
 * pairing basis honestly.
 */
export function groupShotsForVision(shots = [], { maxImagesPerGroup = 4 } = {}) {
	const groups = [];
	for (const shot of Array.isArray(shots) ? shots : []) {
		if (!shot || typeof shot !== 'object') continue;
		let placed = false;
		for (const group of groups) {
			if (group.shots.length >= maxImagesPerGroup) continue;
			const guard = pairingGuard(group.shots[0], shot);
			if (guard.allowed) {
				group.shots.push(shot);
				placed = true;
				break;
			}
		}
		if (!placed) groups.push({ shots: [shot] });
	}
	// Honest basis per group: a singleton is trivially compatible; a
	// multi-shot group states the policy that allowed the pairing.
	for (const group of groups) {
		group.basis = group.shots.length > 1
			? `${COMBINED_PAYLOAD_POLICY}: same URL, engine family and viewport`
			: 'single shot';
	}
	return groups;
}

/** Drop shots whose evidence fingerprint was already analyzed this run. */
export function dedupeShots(shots = [], analyzed = new Set()) {
	const kept = [];
	const newlyAnalyzed = [];
	const skipped = [];
	for (const shot of Array.isArray(shots) ? shots : []) {
		const fingerprint = shotFingerprint(shot);
		if (analyzed.has(fingerprint)) {
			skipped.push({ fingerprint, url: shot.url, viewport: shot.viewport });
			continue;
		}
		kept.push(shot);
		newlyAnalyzed.push(fingerprint);
	}
	return { kept, newlyAnalyzed, skipped };
}
