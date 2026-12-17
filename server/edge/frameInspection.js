/**
 * Edge iframe & nested-frame inspection service — Phase 04 (#24454).
 *
 * Reuses the shared engine-independent core (server/dom/frames.js) on the
 * REAL Edge page:
 *   - enumerateFrames: iframe element detection (standard/nested/dynamic/
 *     hidden/detached/empty-src), full attributes (src, srcdoc, name, title,
 *     sandbox, loading), frame hierarchy with unique ids + parent
 *     relationships, origin classification (same-origin vs cross-origin);
 *   - inspectFrame: frame-document inspection via frame.evaluate (the same
 *     TreeWalker walk as the page's own).
 *
 * Edge Phase 04 contract on top:
 *   - statuses INSPECTED / PARTIALLY_INSPECTED / BLOCKED_BY_BROWSER_SECURITY /
 *     FRAME_UNAVAILABLE / FRAME_NAVIGATING / FRAME_DETACHED /
 *     INSPECTION_FAILED / NOT_APPLICABLE;
 *   - same-origin frames inspected fully; cross-origin frames via Playwright
 *     frame-level APIs only (url()/name() — never content injection);
 *   - cross-origin limits are browser security restrictions, NOT application
 *     defects — recorded as restrictions, never as bugs;
 *   - per-frame error isolation + per-frame timeout guard;
 *   - safe detached-frame recovery: a frame that detaches mid-inspection is
 *     reported honestly, never retried into a stale reference.
 */
import { enumerateFrames, inspectFrame, frameAttributesOf, originClassificationOf, isSandboxed } from '../dom/frames.js';

export const EDGE_FRAME_INSPECTION_VERSION = '1.0.0';

/** Frame inspection statuses (Phase 04 spec). */
export const FRAME_INSPECTION_STATUS = Object.freeze({
	INSPECTED: 'INSPECTED',
	PARTIALLY_INSPECTED: 'PARTIALLY_INSPECTED',
	BLOCKED_BY_BROWSER_SECURITY: 'BLOCKED_BY_BROWSER_SECURITY',
	FRAME_UNAVAILABLE: 'FRAME_UNAVAILABLE',
	FRAME_NAVIGATING: 'FRAME_NAVIGATING',
	FRAME_DETACHED: 'FRAME_DETACHED',
	INSPECTION_FAILED: 'INSPECTION_FAILED',
	NOT_APPLICABLE: 'NOT_APPLICABLE',
});

const DEFAULT_LIMITS = Object.freeze({ maxFrames: 300, maxDepth: 3, frameTimeoutMs: 30000 });

/**
 * Inspects every iframe on the Edge page (frame hierarchy + documents).
 *
 * @param {object} options
 * @param {object} options.page live Playwright page from an Edge session
 * @param {string} [options.sessionId] Edge session id for provenance
 * @param {object} [options.limits] { maxFrames, maxDepth, frameTimeoutMs }
 * @param {object} [options.cdp] optional Edge CDP session (Phase 02) — reserved for enrichment
 * @returns {Promise<object>} structured frame inspection result
 */
export async function inspectEdgeFrames(options = {}) {
	const { page, sessionId = null, limits = {}, cdp = null } = options;
	if (!page || typeof page.evaluate !== 'function') {
		return frameFailure(FRAME_INSPECTION_STATUS.INSPECTION_FAILED, 'Frame inspection needs a live Edge session page.');
	}
	const effectiveLimits = { ...DEFAULT_LIMITS, ...limits };
	const startedAt = new Date().toISOString();
	const events = [];
	const note = (kind, detail) => { events.push({ kind, detail, ts: new Date().toISOString() }); };

	// ── 1. Enumerate the frame hierarchy (shared core, real Edge page) ──
	let enumeration = null;
	try {
		enumeration = await enumerateFrames(page, { maxDepth: effectiveLimits.maxDepth });
	} catch (error) {
		note('enumeration-failed', String(error?.message ?? error).split('\n')[0].slice(0, 300));
		return frameFailure(FRAME_INSPECTION_STATUS.INSPECTION_FAILED, `Frame enumeration failed: ${String(error?.message ?? error).slice(0, 200)}`);
	}
	const reachable = (enumeration?.iframes ?? []).slice(0, effectiveLimits.maxFrames);
	const unreachable = (enumeration?.skipped ?? []).slice(0, effectiveLimits.maxFrames);
	if ((enumeration?.iframes ?? []).length > effectiveLimits.maxFrames) {
		note('truncated', `frames capped at ${effectiveLimits.maxFrames}`);
	}

	// ── 2. Per-frame inspection with error isolation ──
	const frames = [];
	for (const entry of reachable) {
		frames.push(await inspectOneEdgeFrame(entry, effectiveLimits, note));
	}
	for (const skipped of unreachable) {
		frames.push(skippedFrameRecord(skipped));
	}

	const counts = summarizeFrameCounts(frames);
	const status = resolveOverallStatus(frames, counts, events);

	return {
		inspectionVersion: EDGE_FRAME_INSPECTION_VERSION,
		inspectionPhase: 'PHASE_04',
		sessionId,
		startedAt,
		finishedAt: new Date().toISOString(),
		status,
		frames,
		counts,
		restrictions: collectRestrictions(frames),
		hierarchy: buildHierarchy(frames),
		events,
	};
}

/** Inspects a single reachable frame entry (isolated failure handling). */
async function inspectOneEdgeFrame(entry, limits, note) {
	const { frame, frameId, frameUrl, parentFrameId, frameAttributes, originClassification, sandboxed, depth, frameElementRecord } = entry;
	const record = {
		frameId,
		parentFrameId,
		frameUrl,
		originClassification,
		sandboxed,
		depth,
		attributes: frameAttributes,
		frameElementId: frameElementRecord?.elementId ?? null,
		methodProvenance: 'playwright-frame-evaluate',
	};
	// A frame element that exists but resolves to an empty about:blank document
	// with no srcdoc: no document to inspect — NOT_APPLICABLE, honestly.
	const isBlankDoc = !frameUrl || frameUrl === 'about:blank';
	const hasSourceDoc = Boolean(frameAttributes.srcdoc);
	if (isBlankDoc && !hasSourceDoc && !frameAttributes.src) {
		return { ...record, status: FRAME_INSPECTION_STATUS.NOT_APPLICABLE, reason: 'The iframe has no src or srcdoc; there is no document to inspect.', elementCount: 0, elements: [] };
	}

	try {
		// Navigation-in-flight: if the frame is mid-navigation, page evaluation
		// inside it fails with 'Execution context destroyed' — detect before.
		const urlNow = safeCall(() => frame.url());
		const navigating = urlNow && frameUrl && urlNow !== frameUrl;
		const elements = await withTimeout(inspectFrame(frame, { frameId }), limits.frameTimeoutMs, `Frame inspection timed out after ${limits.frameTimeoutMs}ms`);
		return {
			...record,
			frameUrl: urlNow ?? frameUrl,
			status: elements.length
				? (navigating ? FRAME_INSPECTION_STATUS.PARTIALLY_INSPECTED : FRAME_INSPECTION_STATUS.INSPECTED)
				: FRAME_INSPECTION_STATUS.PARTIALLY_INSPECTED,
			...(navigating ? { reason: `The frame navigated during inspection (${frameUrl} → ${urlNow}); the reported elements are from the earlier document.` } : {}),
			...(elements.length ? {} : { emptyReason: 'The frame document is empty or has no element nodes.' }),
			elementCount: elements.length,
			elements,
		};
	} catch (error) {
		const message = String(error?.message ?? error);
		if (/destroyed|navigat/i.test(message)) {
			return { ...record, status: FRAME_INSPECTION_STATUS.FRAME_NAVIGATING, reason: `The frame's execution context was destroyed during inspection (mid-navigation). ${message.slice(0, 150)}`, elementCount: 0, elements: [] };
		}
		if (/detached|Target closed|Frame was detached/i.test(message)) {
			return { ...record, status: FRAME_INSPECTION_STATUS.FRAME_DETACHED, reason: `The frame detached during inspection. ${message.slice(0, 150)}`, elementCount: 0, elements: [] };
		}
		if (error?.code === 'DOM_FRAME_TIMEOUT') {
			return { ...record, status: FRAME_INSPECTION_STATUS.FRAME_UNAVAILABLE, reason: `The frame document did not respond within the per-frame timeout.`, elementCount: 0, elements: [] };
		}
		return { ...record, status: FRAME_INSPECTION_STATUS.INSPECTION_FAILED, reason: `Frame inspection failed: ${message.slice(0, 200)}`, elementCount: 0, elements: [] };
	}
}

/** A frame the enumeration could not reach: honest record, never bypassed. */
function skippedFrameRecord(skipped) {
	const crossOrigin = skipped.originClassification === 'cross-origin';
	// An iframe with no src/srcdoc at all has no document — NOT_APPLICABLE.
	const noSource = !skipped.url && !skipped.frameAttributes?.src && !skipped.frameAttributes?.srcdoc;
	return {
		frameId: `unreachable:${skipped.frameElementId ?? 'unknown'}`,
		parentFrameId: skipped.parentFrameId ?? null,
		frameUrl: skipped.url ?? null,
		originClassification: skipped.originClassification ?? 'unknown',
		sandboxed: Boolean(skipped.sandboxed),
		depth: skipped.depth ?? 0,
		attributes: skipped.frameAttributes ?? {},
		frameElementId: skipped.frameElementId ?? null,
		status: noSource
			? FRAME_INSPECTION_STATUS.NOT_APPLICABLE
			: crossOrigin
				? FRAME_INSPECTION_STATUS.BLOCKED_BY_BROWSER_SECURITY
				: FRAME_INSPECTION_STATUS.FRAME_UNAVAILABLE,
		reason: noSource
			? 'The iframe has no src or srcdoc; there is no document to inspect.'
			: skipped.reason,
		elementCount: 0,
		elements: [],
		methodProvenance: 'playwright-frame-api-only',
		restriction: crossOrigin
			? { classification: 'browser-security-restriction', note: 'Cross-origin frame content is restricted by the browser security model; url/name facts only. Not an application defect.' }
			: undefined,
	};
}

function summarizeFrameCounts(frames) {
	const counts = {
		totalFrames: frames.length,
		inspected: 0,
		partiallyInspected: 0,
		blockedByBrowserSecurity: 0,
		frameUnavailable: 0,
		frameNavigating: 0,
		frameDetached: 0,
		inspectionFailed: 0,
		notApplicable: 0,
		elementTotal: 0,
	};
	for (const frame of frames) {
		if (frame.status === FRAME_INSPECTION_STATUS.INSPECTED) counts.inspected += 1;
		else if (frame.status === FRAME_INSPECTION_STATUS.PARTIALLY_INSPECTED) counts.partiallyInspected += 1;
		else if (frame.status === FRAME_INSPECTION_STATUS.BLOCKED_BY_BROWSER_SECURITY) counts.blockedByBrowserSecurity += 1;
		else if (frame.status === FRAME_INSPECTION_STATUS.FRAME_UNAVAILABLE) counts.frameUnavailable += 1;
		else if (frame.status === FRAME_INSPECTION_STATUS.FRAME_NAVIGATING) counts.frameNavigating += 1;
		else if (frame.status === FRAME_INSPECTION_STATUS.FRAME_DETACHED) counts.frameDetached += 1;
		else if (frame.status === FRAME_INSPECTION_STATUS.INSPECTION_FAILED) counts.inspectionFailed += 1;
		else if (frame.status === FRAME_INSPECTION_STATUS.NOT_APPLICABLE) counts.notApplicable += 1;
		counts.elementTotal += frame.elementCount ?? 0;
	}
	return counts;
}

function resolveOverallStatus(frames, counts, events) {
	if (counts.inspectionFailed > 0 && counts.inspected === 0) return FRAME_INSPECTION_STATUS.INSPECTION_FAILED;
	if (counts.inspected > 0 || counts.notApplicable > 0) {
		if (counts.partiallyInspected > 0 || counts.frameNavigating > 0 || counts.frameDetached > 0) return FRAME_INSPECTION_STATUS.PARTIALLY_INSPECTED;
		return FRAME_INSPECTION_STATUS.INSPECTED;
	}
	// Nothing inspected: frames either blocked/unavailable/failed — an honest
	// blocked status when browser security dominates, unavailable otherwise.
	if (counts.blockedByBrowserSecurity > 0 && counts.inspectionFailed === 0) return FRAME_INSPECTION_STATUS.BLOCKED_BY_BROWSER_SECURITY;
	if (counts.inspectionFailed > 0) return FRAME_INSPECTION_STATUS.INSPECTION_FAILED;
	if (counts.frameUnavailable > 0 || counts.frameDetached > 0) return FRAME_INSPECTION_STATUS.FRAME_UNAVAILABLE;
	return FRAME_INSPECTION_STATUS.NOT_APPLICABLE;
}

function collectRestrictions(frames) {
	const restrictions = [];
	for (const frame of frames) {
		if (frame.status === FRAME_INSPECTION_STATUS.BLOCKED_BY_BROWSER_SECURITY || frame.restriction) {
			restrictions.push({
				frameId: frame.frameId,
				reason: frame.reason ?? frame.restriction?.note ?? 'cross-origin restriction',
				classification: 'browser-security-restriction',
				timestamp: frame.finishedAt ?? new Date().toISOString(),
			});
		}
	}
	return restrictions;
}

/** Frame hierarchy (parent/child) from the frame records. */
function buildHierarchy(frames) {
	const byFrameId = new Map(frames.map(frame => [frame.frameId, frame]));
	const roots = [];
	const childrenOf = new Map();
	for (const frame of frames) {
		if (frame.parentFrameId && byFrameId.has(frame.parentFrameId)) {
			const list = childrenOf.get(frame.parentFrameId) ?? [];
			list.push(frame.frameId);
			childrenOf.set(frame.parentFrameId, list);
		} else {
			roots.push(frame.frameId);
		}
	}
	const nodeOf = (frameId) => {
		const frame = byFrameId.get(frameId);
		return {
			frameId,
			status: frame?.status,
			frameUrl: frame?.frameUrl ?? null,
			originClassification: frame?.originClassification ?? null,
			depth: frame?.depth ?? 0,
			children: (childrenOf.get(frameId) ?? []).map(nodeOf),
		};
	};
	return roots.map(nodeOf);
}

function withTimeout(promise, ms, message) {
	let timer = null;
	const timeout = new Promise((_resolve, reject) => {
		timer = setTimeout(() => {
			const error = new Error(message);
			error.code = 'DOM_FRAME_TIMEOUT';
			reject(error);
		}, ms);
	});
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function safeCall(fn) {
	try { return fn(); } catch { return null; }
}

function frameFailure(status, reason) {
	return {
		inspectionVersion: EDGE_FRAME_INSPECTION_VERSION,
		inspectionPhase: 'PHASE_04',
		sessionId: null,
		status,
		frames: [],
		counts: { totalFrames: 0, inspected: 0, partiallyInspected: 0, blockedByBrowserSecurity: 0, frameUnavailable: 0, frameNavigating: 0, frameDetached: 0, inspectionFailed: 0, notApplicable: 0, elementTotal: 0 },
		restrictions: [],
		hierarchy: [],
		events: [{ kind: 'failure', detail: reason, ts: new Date().toISOString() }],
	};
}
