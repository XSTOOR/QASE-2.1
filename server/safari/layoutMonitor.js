/**
 * Safari DOM Snapshot & Change Detection — Phase 05 · layout change detection
 * (ticket #23806).
 *
 * Per-element rect + computed-visibility sampling diff with threshold
 * filtering (config layoutThresholdPx): position shifts, dimension shifts,
 * visibility (display/visibility-state) shifts, and containment checks for
 * moved-out-of-container / unexpected-overlap candidates.
 *
 * COMPLEMENTARY — NOT a replacement for screenshot-based visual regression:
 * rects and computed visibility are geometry+style facts, not rendered
 * pixels. Every report carries that limitation.
 *
 * Pure: operates on decoded snapshot records (bounds + visibilityState
 * fields the capture script already collects).
 */

const DEFAULT_LAYOUT_CONFIG = Object.freeze({ layoutThresholdPx: 8 });

function keyOf(element) {
	return element.fingerprint?.primary ?? `${element.nodeName}[${element.nodeIndex}]`;
}

/**
 * Diff the layout of two snapshots. Returns { status, changes, counts } with
 * change records: { changeType: 'dimension-position-change' |
 * 'visibility-change', kind, fingerprint, frameId, previous, current, delta,
 * threshold } — sub-threshold shifts yield NO change (that is the point of
 * the threshold).
 */
export function diffLayout(previous, current, { layoutThresholdPx = DEFAULT_LAYOUT_CONFIG.layoutThresholdPx } = {}) {
	if (!previous || !current) return { status: 'failed', reason: 'layout diff requires both snapshots', changes: [] };
	const threshold = Math.max(0, Number(layoutThresholdPx) || 0);
	const changes = [];
	const previousByKey = new Map();
	for (const document of previous.documents ?? []) {
		for (const element of document.elements ?? []) previousByKey.set(`${document.frameId}|${keyOf(element)}`, element);
	}
	for (const document of current.documents ?? []) {
		for (const element of document.elements ?? []) {
			const before = previousByKey.get(`${document.frameId}|${keyOf(element)}`);
			if (!before) continue;
			const rectBefore = before.bounds ?? before.rect;
			const rectAfter = element.bounds ?? element.rect;
			if (!rectBefore || !rectAfter) continue;
			// Position shift.
			const dx = Math.abs((rectAfter.x ?? 0) - (rectBefore.x ?? 0));
			const dy = Math.abs((rectAfter.y ?? 0) - (rectBefore.y ?? 0));
			if (Math.max(dx, dy) >= threshold && threshold > 0 || (threshold === 0 && (dx > 0 || dy > 0))) {
				changes.push(makeLayoutChange(element, document.frameId, {
					kind: 'position-shift',
					previous: { x: rectBefore.x, y: rectBefore.y },
					current: { x: rectAfter.x, y: rectAfter.y },
					delta: { dx, dy },
					threshold,
				}));
			}
			// Dimension shift.
			const dw = Math.abs((rectAfter.width ?? 0) - (rectBefore.width ?? 0));
			const dh = Math.abs((rectAfter.height ?? 0) - (rectBefore.height ?? 0));
			if (dw >= threshold && threshold > 0 || (threshold === 0 && dw > 0) || (dh >= threshold && threshold > 0) || (threshold === 0 && dh > 0)) {
				changes.push(makeLayoutChange(element, document.frameId, {
					kind: 'dimension-shift',
					previous: { width: rectBefore.width, height: rectBefore.height },
					current: { width: rectAfter.width, height: rectAfter.height },
					delta: { dw, dh },
					threshold,
				}));
			}
			// Visibility-related layout collapse (visible ↔ hidden/zero-size).
			if (before.visibilityState !== element.visibilityState) {
				changes.push(makeLayoutChange(element, document.frameId, {
					kind: 'layout-visibility-shift',
					previous: before.visibilityState,
					current: element.visibilityState,
					delta: {},
					threshold,
				}));
			}
			// Containment: element rect now outside its parent's rect
			// (moved-out-of-container candidate — flagged, not asserted).
			const parentBefore = parentOf(previous, document.frameId, before);
			const parentAfter = parentOf(current, document.frameId, element);
			if (parentBefore && parentAfter && rectInside(rectBefore, parentBefore.bounds ?? parentBefore.rect) && !rectInside(rectAfter, parentAfter.bounds ?? parentAfter.rect)) {
				changes.push(makeLayoutChange(element, document.frameId, {
					kind: 'moved-out-of-container-candidate',
					previous: { parent: keyOf(parentBefore), inside: true },
					current: { parent: keyOf(parentAfter), inside: false },
					delta: {},
					threshold,
				}));
			}
		}
	}
	const counts = {};
	for (const change of changes) counts[change.kind] = (counts[change.kind] ?? 0) + 1;
	return { status: 'completed', changes, counts, threshold, limitations: ['rects and computed visibility are geometry+style facts, not rendered pixels — complementary to screenshot-based visual regression, never a replacement'] };
}

function parentOf(snapshot, frameId, element) {
	const document = (snapshot.documents ?? []).find(d => d.frameId === frameId);
	if (!document || element.parentIndex === null || element.parentIndex === undefined) return null;
	return document.elements[element.parentIndex] ?? null;
}

function rectInside(rect, parentRect) {
	if (!rect || !parentRect) return true; // unknown → not flagged
	return rect.x >= parentRect.x && rect.y >= parentRect.y
		&& rect.x + (rect.width ?? 0) <= parentRect.x + (parentRect.width ?? 0) + 1
		&& rect.y + (rect.height ?? 0) <= parentRect.y + (parentRect.height ?? 0) + 1;
}

function makeLayoutChange(element, frameId, detail) {
	return Object.freeze({
		changeType: detail.kind === 'layout-visibility-shift' ? 'visibility-change' : 'dimension-position-change',
		frameId,
		fingerprint: element.fingerprint ?? null,
		element: { nodeName: element.nodeName, tag: element.tagName, nodeIndex: element.nodeIndex },
		at: new Date().toISOString(),
		...detail,
	});
}

export { DEFAULT_LAYOUT_CONFIG };
