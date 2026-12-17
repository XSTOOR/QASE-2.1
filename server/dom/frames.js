/**
 * Iframe inspection for the DOM Inspection Engine (Phase 3.4, Phase 04 #22500).
 *
 * Enumerates iframe elements, maps them to Playwright frames, recurses into
 * accessible frames INCLUDING NESTED iframes (each element record carries its
 * frame id), classifies each frame's origin relationship to its owning page,
 * captures structured frame attributes (id/name/src/title/sandbox/...), and
 * reports unreachable / cross-origin-locked frames as honest SKIPPED records
 * with a reason. Never bypasses browser security: a frame we cannot reach
 * through Playwright is recorded, not forced.
 */
import { extractDomHierarchy } from './extract.js';

/**
 * Structured attributes for a frame entry (Phase 04 #22500): captured from the
 * iframe element record's attributes. Only what the DOM actually exposes.
 */
export function frameAttributesOf(elementRecord) {
	const attributes = elementRecord?.attributes ?? {};
	const out = {};
	for (const key of ['id', 'name', 'src', 'title', 'sandbox', 'loading', 'srcdoc', 'allow', 'referrerpolicy', 'aria-label', 'aria-labelledby', 'aria-hidden']) {
		if (attributes[key] !== undefined && attributes[key] !== null && attributes[key] !== '') out[key] = attributes[key];
	}
	return out;
}

/**
 * Origin relationship between a frame URL and its owning page URL (Phase 04
 * #22500). Classification only — reachability is a SEPARATE fact reported by
 * whether a Playwright frame resolved. A cross-origin frame is NOT assumed
 * inaccessible: automation may reach it legitimately.
 */
export function originClassificationOf(frameUrl, ownerUrl) {
	try {
		const frame = new URL(frameUrl, ownerUrl);
		const owner = new URL(ownerUrl);
		if (frame.origin === owner.origin) return 'same-origin';
	} catch { /* unparseable URLs classify unknown */ }
	return 'cross-origin';
}

/**
 * Sandbox detection (Phase 04 #22500): an iframe with a sandbox attribute is
 * sandbox-restricted by design. We report it; whether its content is still
 * reachable through Playwright is an independent fact.
 */
export function isSandboxed(elementRecord) {
	const sandbox = elementRecord?.attributes?.sandbox;
	return sandbox !== undefined && sandbox !== null;
}

/**
 * @param {object} page a Playwright page
 * @returns {{ iframes: Array, frameById: Map, skipped: Array }}
 *   iframes: [{ frameElementRecord, frame, frameId, frameUrl, parentFrameId,
 *               frameAttributes, originClassification, sandboxed, depth }]
 */
export async function enumerateFrames(page, { extract = extractDomHierarchy, maxDepth = 3 } = {}) {
	const iframes = [];
	const skipped = [];
	const pageRecords = await extract(page);
	const playwrightFrames = page.frames ? page.frames() : [];
	// Phase 04 (#22500): the owning page URL (used for relative src resolution
	// and origin classification) — guard for pages that do not expose url().
	const pageUrl = typeof page?.url === 'function' ? page.url() : String(page?.url ?? '');
	// Map URL → *queue* of frames for the reachable ones: N iframes may share one
	// URL and each must map to its OWN Playwright frame. Playwright's frame set
	// IS the security boundary we respect: anything not in it is unreachable.
	const byUrl = new Map();
	for (const frame of playwrightFrames) {
		const list = byUrl.get(frame.url()) ?? [];
		list.push(frame);
		byUrl.set(frame.url(), list);
	}
	// Phase 04 (#22498): counts same-URL element→frame assignments so the URL
	// fallback in frameIdOf can disambiguate (stable ids, no collisions).
	const urlAssignmentCount = new Map();
	// Phase 04 (#22500): the FRAME TREE — every entry records its owning frame's
	// Playwright parent so parentContextId resolves frame→frame, not by the
	// light-DOM position of the <iframe> element. Depth caps recursion.
	const visit = async (frameDoc, elementRecords, depth, ownerUrl, owningFrame) => {
		const iframeElements = elementRecords.filter(r => r.tagName === 'iframe');
		for (const element of iframeElements) {
			// frameEvaluate records carry iframe attrs (src/href) inside
			// `attributes`, main-doc extract records expose them at both levels.
			const raw = element.src || element.href || element.attributes?.src || element.attributes?.href || '';
			let url = '';
			if (raw) { try { url = new URL(raw, ownerUrl).href; } catch { url = raw; } }
			const frame = url ? byUrl.get(url)?.shift() : undefined;
			const frameAttributes = frameAttributesOf(element);
			const sandboxed = isSandboxed(element);
			const originClassification = url ? originClassificationOf(url, ownerUrl) : 'unknown';
			const parentFrameId = owningFrame ? frameIdOf(owningFrame, null, 0) : null;
			if (frame) {
				// URL-fallback disambiguation ordinal: only counts when the id
				// resolution will actually fall through to the URL branch.
				const ordinal = urlAssignmentCount.get(url) ?? 0;
				urlAssignmentCount.set(url, ordinal + 1);
				iframes.push({
					frameElementRecord: element,
					// Phase 04 (#22498): keep the ENUMERATION-resolved frame. The
					// engine previously re-found frames by URL with .find(), which
					// returns the FIRST match — two same-URL iframes each consumed
					// the same first frame, undoing this queue's per-element mapping.
					frame,
					frameId: frameIdOf(frame, element, ordinal),
					frameUrl: frame.url(),
					// Phase 04 (#22500): the parent FRAME id (null for top-level
					// frames — the engine resolves that to the page context), never
					// the light-DOM parent of the <iframe> element.
					parentFrameId,
					frameAttributes,
					originClassification,
					sandboxed,
					depth,
				});
				// Phase 04 (#22500): recursion into accessible child frames. The
				// Playwright frame set already told us this frame is reachable;
				// extracting its document is the same act as extracting the page's.
				if (depth < maxDepth) {
					try {
						const childRecords = await frameEvaluate(frame, 20000);
						if (childRecords.length) await visit(frame, childRecords, depth + 1, frame.url(), frame);
					} catch {
						// A frame we cannot read is honestly reported by its own
						// inspection pass (or as restricted); recursion just stops.
					}
				}
			} else {
				const reason = url && isExternalUrl(url, ownerUrl)
					? `The iframe src "${url.slice(0, 120)}" did not load or is cross-origin; Playwright cannot reach it, so it was skipped rather than bypassed.`
					: `The iframe (element ${element.elementId}) exposes no reachable frame; it may not have loaded yet. It was skipped.`;
				skipped.push({ kind: 'frame-unreachable', reason, frameElementId: element.elementId, url, frameAttributes, originClassification, sandboxed, parentFrameId, depth });
			}
		}
	};
	await visit(page, pageRecords.records, 0, pageUrl, null);
	return { iframes, skipped, pageRecords };
}

function isExternalUrl(url, pageUrl) {
	try { return new URL(url, pageUrl).origin !== new URL(pageUrl).origin; } catch { return false; }
}

/**
 * Stable frame id: Playwright's public frame.id() is not available in this
 * version, so we derive one (name function result, _id, or the frame URL).
 * Phase 04 (#22498): the URL fallback is disambiguated by the host-element
 * assignment ordinal — multiple same-URL frames get distinct stable ids
 * (`url:<url>`, `url:<url>#1`, ...) instead of colliding on one id.
 */
function frameIdOf(frame, element, ordinal = 0) {
	const name = typeof frame.name === 'function' ? frame.name() : frame.name;
	if (typeof name === 'string' && name && !name.includes('about:blank')) return name;
	const raw = typeof frame.id === 'function' ? frame.id() : frame.id;
	if (typeof raw === 'string' && raw) return raw;
	const id = frame._id;
	if (typeof id === 'string' && id) return id;
	const url = frame.url?.() ?? '';
	if (url) return ordinal > 0 ? `${url}#${ordinal}` : url;
	return element?.elementId ?? 'frame';
}

/**
 * Inspects a frame's own DOM through frame.evaluate (same TreeWalker walk).
 * Returns element records whose frameId matches what enumerateFrames reports.
 */
export async function inspectFrame(frame, { limit = 20000, frameId } = {}) {
	const id = frameId ?? frameIdOf(frame);
	const records = await frameEvaluate(frame, limit);
	for (const record of records) record.frameId = String(id);
	return records;
}

/** Runs the self-contained collector inside a frame with a safety timeout. */
async function frameEvaluate(frame, limit) {
	// Phase 04 (#22498): the previous watchdog threw inside the setTimeout
	// callback — the error never rejected the pending frame.evaluate, so a
	// hung frame hung the whole inspection. Real Promise.race cancellation.
	let evaluation = null;
	const timeout = new Promise((_resolve, reject) => {
		evaluation = setTimeout(() => {
			const e = new Error('Frame inspection timed out');
			e.code = 'DOM_FRAME_TIMEOUT';
			reject(e);
		}, 30_000);
	});
	try {
		const out = await Promise.race([frame.evaluate(`(limit => {
  const walker = document.createTreeWalker(document, NodeFilter.SHOW_ELEMENT);
  const records = []; let seq = 0; let stopped = 'no'; let remaining = 0;
  while (true) {
    const node = walker.nextNode();
    if (!node) break;
    if (records.length >= limit) { stopped = 'limit'; remaining++; continue; }
    if (!node.isConnected || node.nodeType !== 1) continue;
    const attributes = {};
    for (const attribute of node.attributes || []) {
      if (attribute.name.startsWith('__qase')) continue;
      attributes[attribute.name] = attribute.value;
    }
    const id = 'e' + (++seq);
    records.push({ elementId: id, parentElementId: null, tagName: node.tagName.toLowerCase(), attributes, text: (node.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 120) });
  }
  return { records, stopped, limit, remaining };
})(${limit})`), timeout]);
		return out.records;
	} finally {
		clearTimeout(evaluation);
	}
}
