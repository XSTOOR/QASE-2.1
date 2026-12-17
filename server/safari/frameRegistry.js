/**
 * Safari DOM Intelligence Engine — Phase 04 · Iframe detection & frame
 * registry (ticket #23652).
 *
 * Detects all iframe elements at every nesting level from the V2 extraction
 * payload, mints STABLE unique frame identifiers (consistent across repeated
 * inspections of the same session — same frame element ⇒ same id), keeps
 * parent-child hierarchy, origin classification, loading/visibility states,
 * and derives dynamic-change events (created / removed / src-changed) by
 * comparing consecutive snapshots. Reuses the Chrome path's pure helpers
 * (`server/dom/frames.js`: frameAttributesOf, originClassificationOf,
 * isSandboxed) — those are transport-agnostic data functions.
 *
 * Pure data layer: all browser access stays in the page facade/extraction.
 * No CDP, no Chromium APIs, never Playwright WebKit as Safari.
 *
 * HONESTY: unit tests run this against LABELED FAKES shaped like the V2
 * extraction payload. Live Safari validation deferred until a real macOS
 * WebDriver endpoint exists (deviation authorized 2026-12-08).
 */

import {
	frameAttributesOf,
	originClassificationOf,
	isSandboxed,
} from '../dom/frames.js';

export const FRAME_STATUS = Object.freeze({
	LOADING: 'loading',
	LOADED: 'loaded',
	LOAD_FAILED: 'load-failed',
	VISIBLE: 'visible',
	HIDDEN: 'hidden',
	DETACHED: 'detached',
	REMOVED: 'removed',
	ADDED: 'added',
	SRC_CHANGED: 'src-changed',
});

const MAX_FRAMES = 300;
const MAX_DEPTH = 10;

/**
 * Persistent per-session frame registry: assigns stable frame ids
 * (`safari-frame-<n>`, sequential mint order) and reconciles consecutive
 * snapshots into dynamic-change events. The registry instance lives across
 * repeated inspections of the same session.
 */
export function createFrameRegistry({ maxFrames = MAX_FRAMES, maxDepth = MAX_DEPTH, now = () => new Date().toISOString() } = {}) {
	let nextSequence = 1;
	/** frameKey (context chain) → frame id */
	const idByKey = new Map();
	const frames = new Map(); // frameId → frame record
	const changeEvents = [];

	/**
	 * Registers frames from one snapshot. Frame keys are the record's frame
	 * context chain (path up to the frame segment, e.g. 'document/frame3'
	 * or 'document/frame0/frame1' for nested) — stable across snapshots of
	 * the same DOM even when the underlying element ids are re-minted.
	 */
	function registerSnapshot(snapshot, { documentUrl }) {
		const entries = extractFrameEntries(snapshot, { maxFrames, maxDepth, documentUrl });
		const seen = new Set();
		for (const entry of entries) {
			seen.add(entry.frameKey);
			const existing = idByKey.get(entry.frameKey);
			if (existing) {
				reconcile(existing, entry);
			} else if (frames.size < maxFrames) {
				const frameId = `safari-frame-${nextSequence}`;
				nextSequence += 1;
				idByKey.set(entry.frameKey, frameId);
				const record = {
					...entry,
					frameId,
					firstSeenAt: now(),
					lastSeenAt: now(),
					srcHistory: entry.attributes.src ? [entry.attributes.src] : [],
					statuses: new Set([entry.loadingStatus]),
					changeEvents: []
				};
				frames.set(frameId, record);
				changeEvents.push({
					frameId,
					frameKey: entry.frameKey,
					event: FRAME_STATUS.ADDED,
					at: now(),
					src: entry.attributes.src ?? null
				});
			}
		}
		// Removals: keys present before but absent now.
		for (const [frameKey, frameId] of idByKey) {
			if (!seen.has(frameKey)) {
				const record = frames.get(frameId);
				if (!record || record.statuses.has(FRAME_STATUS.REMOVED)) continue;
				record.statuses.add(FRAME_STATUS.REMOVED);
				record.lastSeenAt = now();
				changeEvents.push({
					frameId,
					frameKey,
					event: FRAME_STATUS.REMOVED,
					at: now(),
					src: record.attributes.src ?? null
				});
			}
		}
		return entries.length;
	}

	function reconcile(frameId, entry) {
		const record = frames.get(frameId);
		record.lastSeenAt = now();
		record.parentFrameKey = entry.parentFrameKey;
		record.depth = entry.depth;
		record.frameAttributes = entry.frameAttributes;
		record.originClassification = entry.originClassification;
		record.sandboxed = entry.sandboxed;
		record.loadingStatus = entry.loadingStatus;
		record.visibility = entry.visibility;
		const previousSrc = record.attributes.src ?? null;
		const nextSrc = entry.attributes.src ?? null;
		if (previousSrc !== nextSrc) {
			record.srcHistory = [...record.srcHistory, nextSrc].slice(-20);
			if (nextSrc !== null) {
				record.statuses.add(FRAME_STATUS.SRC_CHANGED);
				changeEvents.push({
					frameId,
					frameKey: entry.frameKey,
					event: FRAME_STATUS.SRC_CHANGED,
					at: now(),
					src: nextSrc,
					previousSrc
				});
			}
		}
		if (entry.detached) record.statuses.add(FRAME_STATUS.DETACHED);
		if (!entry.loadingStatus === false) { /* keep as-is */ }
	}

	/** Serialization view (no circular refs; stable field order). */
	function list() {
		return [...frames.values()].map(record => ({
			frameId: record.frameId,
			frameKey: record.frameKey,
			parentFrameId: record.parentFrameKey ? (idByKey.get(record.parentFrameKey) ?? null) : null,
			parentFrameKey: record.parentFrameKey ?? null,
			depth: record.depth,
			documentUrl: record.documentUrl,
			attributes: record.attributes,
			frameAttributes: record.frameAttributes,
			originClassification: record.originClassification,
			sandboxed: record.sandboxed,
			loadingStatus: record.loadingStatus,
			visibility: record.visibility,
			srcHistory: [...record.srcHistory],
			statuses: [...record.statuses],
			firstSeenAt: record.firstSeenAt,
			lastSeenAt: record.lastSeenAt
		}));
	}

	function changes() {
		return [...changeEvents].map(event => ({ ...event }));
	}

	return { registerSnapshot, list, changes, get size() { return frames.size; } };
}

/**
 * Extracts frame entries from a raw V2 snapshot payload: any record whose
 * tagName is IFRAME (case-insensitive).
 *
 * Frame identity: the iframe element record lives in its PARENT context
 * ('document' or '…/frameX') — the frame segment the V2 extraction mints for
 * its CONTENT only appears in child records' contextIds. So:
 * - When the iframe has child records, the child's contextId is the ground
 *   truth frame key (parentContext + '/frame<name|id|seq>').
 * - When it has none (empty or cross-origin frame — the walk cannot enter),
 *   the segment falls back to 'frame:' + (name | id | 'src:'+src | 'el:'+elementId),
 *   documented as best-effort stability: name/id/src keys survive re-minted
 *   element ids; the elementId fallback only holds when DOM order is
 *   unchanged.
 * - Collisions inside one snapshot (two distinct elements → same key) are
 *   disambiguated with a '#n' suffix (recorded, never silently merged).
 */
export function extractFrameEntries(payload, { maxFrames = MAX_FRAMES, maxDepth = MAX_DEPTH, documentUrl = null } = {}) {
	const records = payload?.records ?? [];
	const restrictions = payload?.restrictions ?? [];
	const pageUrl = documentUrl ?? payload?.documentUrl ?? null;
	const byParent = new Map();
	for (const record of records) {
		if (record?.parentElementId) {
			if (!byParent.has(record.parentElementId)) byParent.set(record.parentElementId, []);
			byParent.get(record.parentElementId).push(record);
		}
	}
	const entries = [];
	const usedKeys = new Set();
	for (const record of records) {
		const tag = String(record.tagName ?? '').toUpperCase();
		if (tag !== 'IFRAME') continue;
		if (entries.length >= maxFrames) break;
		const contextId = String(record.contextId ?? 'document');
		// Child-derived segment (ground truth) when children exist.
		const child = (byParent.get(record.elementId) ?? []).find(Boolean);
		let frameKey;
		if (child && String(child.contextId ?? '').startsWith(`${contextId}/frame`)) {
			frameKey = String(child.contextId);
		} else {
			const segment = frameFallbackSegment(record);
			frameKey = `${contextId}/${segment}`;
		}
		if (usedKeys.has(frameKey)) {
			let n = 2;
			while (usedKeys.has(`${frameKey}#${n}`)) n += 1;
			frameKey = `${frameKey}#${n}`;
		}
		usedKeys.add(frameKey);
		const segments = frameKey.split('/').filter(Boolean);
		// Depth = number of frame segments ABOVE this frame (its ancestors),
		// matching user-level nesting: a main-document iframe is depth 0.
		const frameSegments = segments.filter(s => /^frame/.test(s)).length;
		const depth = frameSegments - 1;
		if (depth > maxDepth) continue;
		// Parent frame key: frameKey minus its LAST frame segment; when no
		// frame segment remains the parent is the main document (null).
		let parentFrameKey = null;
		let lastFrameIdx = -1;
		for (let i = segments.length - 1; i >= 0; i -= 1) {
			if (/^frame/.test(segments[i])) { lastFrameIdx = i; break; }
		}
		if (lastFrameIdx > 0) {
			const candidate = segments.slice(0, lastFrameIdx).join('/');
			if (candidate.split('/').some(s => /^frame/.test(s))) parentFrameKey = candidate;
		}
		const frameAttributes = frameAttributesOf(record);
		const src = frameAttributes.src ?? record.attributes?.src ?? null;
		const originClassification = src ? originClassificationOf(src, pageUrl) : 'unknown';
		const restriction = restrictions.find(r => r.contextId === contextId || (r.frame !== undefined && r.frame === src));
		entries.push({
			frameKey,
			parentFrameKey,
			depth,
			documentUrl: pageUrl,
			elementId: record.elementId,
			tagName: record.tagName,
			attributes: record.attributes ?? {},
			frameAttributes,
			originClassification,
			sandboxed: isSandboxed(record),
			loadingStatus: classifyLoadingStatus(record, restriction),
			visibility: classifyVisibility(record),
			restrictionReason: restriction?.reason ?? null,
			detached: record.detached === true
		});
	}
	return entries;
}

function frameFallbackSegment(record) {
	const attributes = record?.attributes ?? {};
	if (attributes.name) return `frame:${attributes.name}`;
	if (attributes.id) return `frame:${attributes.id}`;
	if (attributes.src) return `frame:src:${attributes.src}`;
	return `frame:el:${record?.elementId ?? 'unknown'}`;
}

function classifyLoadingStatus(record, restriction) {
	if (restriction && /cross-origin/i.test(String(restriction.reason ?? ''))) return FRAME_STATUS.LOADING;
	const src = record?.attributes?.src ?? null;
	const srcdoc = record?.attributes?.srcdoc ?? null;
	if (!src && !srcdoc) return FRAME_STATUS.LOADING; // no src yet → still loading/empty
	if (src === 'about:blank') return FRAME_STATUS.LOADED;
	if (record?.frameLoadError === true) return FRAME_STATUS.LOAD_FAILED;
	return FRAME_STATUS.LOADING;
}

function classifyVisibility(record) {
	if (record?.detached === true) return FRAME_STATUS.DETACHED;
	if (record?.visibilityState === 'hidden') return FRAME_STATUS.HIDDEN;
	if (record?.visibilityState === 'visible') return FRAME_STATUS.VISIBLE;
	return 'unknown';
}

/**
 * Honest summary — counts only, no guesses.
 */
export function createFrameRegistrySummary(registry) {
	const frames = registry.list();
	const changes = registry.changes();
	const counts = { total: frames.length, crossOrigin: 0, sandboxed: 0, loadFailed: 0, detached: 0, added: 0, removed: 0, srcChanged: 0 };
	for (const frame of frames) {
		if (frame.originClassification === 'cross-origin') counts.crossOrigin += 1;
		if (frame.sandboxed) counts.sandboxed += 1;
		if (frame.loadingStatus === FRAME_STATUS.LOAD_FAILED) counts.loadFailed += 1;
		if (frame.visibility === FRAME_STATUS.DETACHED) counts.detached += 1;
	}
	for (const change of changes) {
		if (change.event === FRAME_STATUS.ADDED) counts.added += 1;
		if (change.event === FRAME_STATUS.REMOVED) counts.removed += 1;
		if (change.event === FRAME_STATUS.SRC_CHANGED) counts.srcChanged += 1;
	}
	return counts;
}
