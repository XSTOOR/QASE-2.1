/**
 * Iframe inspection for the DOM Inspection Engine (Phase 3.4).
 *
 * Enumerates iframe elements, maps them to Playwright frames, recurses into
 * accessible frames (each element record carries its frame id), and reports
 * unreachable / cross-origin-locked frames as honest SKIPPED records with a
 * reason. Never bypasses browser security: a frame we cannot reach through
 * Playwright is recorded, not forced.
 */
import { extractDomHierarchy } from './extract.js';

/**
 * @param {object} page a Playwright page
 * @returns {{ iframes: Array, frameById: Map, skipped: Array }}
 *   iframes: [{ frameElementRecord, frameId, frameUrl, parentFrameId }]
 */
export async function enumerateFrames(page, { extract = extractDomHierarchy } = {}) {
	const iframes = [];
	const skipped = [];
	const pageRecords = await extract(page);
	const iframeElements = pageRecords.records.filter(r => r.tagName === 'iframe');
	const playwrightFrames = page.frames ? page.frames() : [];
	// Map URL → *queue* of frames for the reachable ones: N iframes may share one
	// URL and each must map to its OWN Playwright frame. Playwright's frame set
	// IS the security boundary we respect: anything not in it is unreachable.
	const byUrl = new Map();
	for (const frame of playwrightFrames) {
		const list = byUrl.get(frame.url()) ?? [];
		list.push(frame);
		byUrl.set(frame.url(), list);
	}
	for (const element of iframeElements) {
		const raw = element.src || element.href || '';
		let url = '';
		if (raw) { try { url = new URL(raw, page.url()).href; } catch { url = raw; } }
		const frame = url ? byUrl.get(url)?.shift() : undefined;
		if (frame) {
			iframes.push({
				frameElementRecord: element,
				frameId: frameIdOf(frame, element),
				frameUrl: frame.url(),
				parentFrameId: element.parentElementId,
			});
		} else if (url && isExternalUrl(url, page.url())) {
			skipped.push({ kind: 'frame-unreachable', reason: `The iframe src "${url.slice(0, 120)}" did not load or is cross-origin; Playwright cannot reach it, so it was skipped rather than bypassed.`, frameElementId: element.elementId, url });
		} else {
			skipped.push({ kind: 'frame-unreachable', reason: `The iframe (element ${element.elementId}) exposes no reachable frame; it may not have loaded yet. It was skipped.`, frameElementId: element.elementId, url });
		}
	}
	return { iframes, skipped, pageRecords };
}

function isExternalUrl(url, pageUrl) {
	try { return new URL(url, pageUrl).origin !== new URL(pageUrl).origin; } catch { return false; }
}

/**
 * Stable frame id: Playwright's public frame.id() is not available in this
 * version, so we derive one (name function result, _id, or the frame URL).
 */
function frameIdOf(frame, element) {
	const name = typeof frame.name === 'function' ? frame.name() : frame.name;
	if (typeof name === 'string' && name && !name.includes('about:blank')) return name;
	const raw = typeof frame.id === 'function' ? frame.id() : frame.id;
	if (typeof raw === 'string' && raw) return raw;
	const id = frame._id;
	if (typeof id === 'string' && id) return id;
	const url = frame.url?.() ?? '';
	if (url) return url;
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
	const timeout = setTimeout(() => { const e = new Error('Frame inspection timed out'); e.code = 'DOM_FRAME_TIMEOUT'; throw e; }, 30_000);
	try {
		const out = await frame.evaluate(`(limit => {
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
})(${limit})`);
		return out.records;
	} finally {
		clearTimeout(timeout);
	}
}
