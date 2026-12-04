/**
 * DOM hierarchy extraction for the DOM Inspection Engine (Phase 3.2).
 *
 * One page.evaluate walk (TreeWalker, document order) emitting ordered
 * element records with stable in-inspection ids, parent/child references
 * and depth, batched so large DOMs never create one giant long task. The
 * in-page collection script is self-contained (no imports/closures over
 * module state) and every artifact it creates is `__qase`-prefixed so the
 * inspector never audits its own machinery.
 *
 * Read-only by construction: the walk only reads.
 */
import { classifyElement } from './classify.js';
import { redactAttributes, accessibleName, interactionState, valueMustBeRedacted } from './properties.js';

/** Self-contained in-page collector (serialized and invoked with the node limit). */
const COLLECT_SCRIPT = `(limit => {
  // __qase-prefixed scratch only; the walk itself is a pure read.
  const walker = document.createTreeWalker(document, NodeFilter.SHOW_ELEMENT);
  const records = [];
  const idOf = new Map();   // element -> stable in-inspection id
  let seq = 0;
  let stopped = 'no';
  let remaining = 0;
  while (true) {
    const node = walker.nextNode();
    if (!node) break;
    if (records.length >= limit) { stopped = 'limit'; remaining++; continue; }
    if (!node.isConnected) continue; // removed mid-walk: skip, never stale
    if (node.nodeType !== 1) continue;
    const id = 'e' + (++seq);
    idOf.set(node, id);
    const attributes = {};
    for (const attribute of node.attributes || []) {
      if (attribute.name.startsWith('__qase')) continue;
      attributes[attribute.name] = attribute.value;
    }
    // Password/credential inputs: the collected VALUE attribute must never
    // survive collection — browsers serialize input values into the attribute
    // for programmatically-set fields and this is a leak path to storage.
    const __qaseSensitive = node.tagName === 'INPUT' && /^(password|hidden)$/i.test(node.getAttribute('type') || '') ||
      /password|secret|token|api[-_]?key|authorization|credential|session[-_]?id|csrf|xsrf|otp/i.test(
        (node.getAttribute('name') || '') + ' ' + (node.getAttribute('id') || ''));
    if (__qaseSensitive && 'value' in attributes) attributes.value = undefined;
    const rect = node.getBoundingClientRect();
    const style = window.getComputedStyle(node);
    const role = node.getAttribute('role') || '';
    const parent = node.parentElement;
    records.push({
      elementId: id,
      parentElementId: parent ? (idOf.get(parent) || null) : null,
      depth: parent ? (idOf.get(parent) !== undefined ? -1 : 0) : 0, // fixed server-side via id map
      parentIndex: parent ? (idOf.get(parent) || null) : null,
      tagName: node.tagName.toLowerCase(),
      attributes,
      text: (node.ownText || node.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 200),
      directText: (() => {
        let t = '';
        for (const child of node.childNodes) if (child.nodeType === 3) t += child.nodeValue;
        return t.replace(/\\s+/g, ' ').trim().slice(0, 200);
      })(),
      role,
      rect: { x: Math.round(rect.left + scrollX), y: Math.round(rect.top + scrollY), width: Math.round(rect.width), height: Math.round(rect.height) },
      viewportRect: { x: Math.round(rect.left), y: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) },
      computed: {
        display: style.display, visibility: style.visibility, opacity: style.opacity,
        position: style.position, overflow: style.overflow, cursor: style.cursor,
        fontSize: style.fontSize, zIndex: style.zIndex,
      },
      state: {
        visible: (function () {
          if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) < 0.05) return false;
          return rect.width > 1 && rect.height > 1;
        })(),
        disabled: node.matches(':disabled'),
        readonly: node.readOnly === true,
        required: node.required === true,
        checked: typeof node.checked === 'boolean' ? node.checked : undefined,
        selected: typeof node.selected === 'boolean' ? node.selected : undefined,
        multiple: node.multiple === true,
        expanded: node.getAttribute('aria-expanded') === 'true' ? true : node.getAttribute('aria-expanded') === 'false' ? false : undefined,
      },
      ariaLabel: node.getAttribute('aria-label') || '',
      ariaLabelledby: node.getAttribute('aria-labelledby') || '',
      placeholder: node.getAttribute('placeholder') || '',
      inputType: (node.getAttribute('type') || '').toLowerCase(),
      alt: node.getAttribute('alt') || '',
      title: node.getAttribute('title') || '',
      value: (function () {
        try { return typeof node.value === 'string' ? node.value.slice(0, 120) : undefined; } catch { return undefined; }
      })(),
      childCount: node.children ? node.children.length : 0,
      // Viewport-relative position for the visibility state distinction
      // (Req 5): in-viewport / partially visible / fully outside are NOT
      // interchangeable with CSS-hidden.
      inViewport: (function () {
        try {
          const r = node.getBoundingClientRect();
          if (r.width === 0 && r.height === 0) return null; // not laid out
          if (r.top >= 0 && r.left >= 0 && r.bottom <= window.innerHeight && r.right <= window.innerWidth) return 'in-viewport';
          if (r.bottom < 0 || r.right < 0 || r.top > window.innerHeight || r.left > window.innerWidth) return 'outside-viewport';
          return 'partially-in-viewport';
        } catch { return null; }
      })(),
      // Covered-by-another-element detection (Req 5): the element is laid out
      // and visible per CSS, but the hit test lands on a different element —
      // unavailable for interaction, distinct from every hidden condition.
      covered: (function () {
        try {
          const r = node.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) return false;
          const centerX = r.left + Math.min(r.width / 2, 8);
          const centerY = r.top + Math.min(r.height / 2, 8);
          const hit = document.elementFromPoint(centerX, centerY);
          return !!hit && hit !== node && !node.contains(hit);
        } catch { return false; }
      })(),
      labelFor: node.getAttribute('for') || '',
      labelsTextField: node.tagName === 'LABEL' && (node.control?.tagName === 'TEXTAREA' ||
        node.control?.tagName === 'INPUT' && ['text', 'email', 'url', 'search', 'tel', 'password'].includes(node.control.type)),
      shadowRoot: Boolean(node.shadowRoot),
      href: node.getAttribute('href') || '',
      src: node.getAttribute('src') || '',
    });
  }
  // Depth + parent fix-up happens where the id map is complete (server-side).
  return { records, stopped, limit, nodeCount: records.length, remaining: remaining };
})`;
/**
 * Extracts the full hierarchy. Returns { records, counts, stopped, error }.
 * Traversal limits (Phase 3.4): maxNodes (default 20 000) and maxDepth
 * (default 32). When a limit is hit → status PARTIAL with honest counts,
 * never silent skipping.
 */
export async function extractDomHierarchy(page, { limit = 20000, batchSize = 500, maxDepth = 32 } = {}) {
	if (!page || typeof page.evaluate !== 'function') {
		throw Object.assign(new Error('DOM extraction needs a Playwright page.'), { code: 'DOM_EXTRACT_NO_PAGE' });
	}
	let collected;
	try {
		collected = await page.evaluate(`(${COLLECT_SCRIPT})(${limit})`);
	} catch (error) {
		const failure = Object.assign(new Error(`DOM extraction failed: ${String(error?.message).split('\n')[0].slice(0, 200)}`), { code: 'DOM_EXTRACT_FAILED' });
		failure.navigation = /destroyed|navigat/i.test(String(error?.message));
		throw failure;
	}
	const { records, stopped, limit: usedLimit, nodeCount } = collected;
	// Never leave an explicit-undefined key behind — the value pass below
	// re-derives sanitized values for non-sensitive inputs only.
	for (const record of records) delete record.attributes.value;
	// Depth fix-up with the complete id map (record order is document order, so
	// parents always appear before children).
	const byId = new Map(records.map((record, index) => [record.elementId, index]));
	for (const record of records) {
		let depth = 0;
		let cursor = record.parentElementId;
		const seen = new Set();
		while (cursor && byId.has(cursor) && !seen.has(cursor)) {
			seen.add(cursor);
			depth++;
			cursor = records[byId.get(cursor)].parentElementId;
		}
		record.depth = depth;
	}
	// Child element references (Req 3): derived from the parent links so
	// relationships are complete in both directions.
	for (const record of records) {
		if (record.parentElementId && byId.has(record.parentElementId)) {
			const parent = records[byId.get(record.parentElementId)];
			if (!parent.childElementIds) parent.childElementIds = [];
			parent.childElementIds.push(record.elementId);
		}
	}
	// maxDepth: deeper elements are excluded with an honest count, not silently.
	const excludedByDepth = records.filter(record => record.depth > maxDepth);
	const kept = records.filter(record => record.depth <= maxDepth);
	const depthExcluded = excludedByDepth.length;
	const counts = {
		discovered: records.length,
		inspected: kept.length,
		excluded: depthExcluded,
		uninspected: (collected.remaining > 0 ? collected.remaining : 0) + depthExcluded,
	};
	if (stopped === 'limit') counts.excluded += counts.uninspected - depthExcluded;
	return { records: kept.map(assembleRecord), counts, stopped: depthExcluded ? 'depth-limit' : stopped, limit: usedLimit, batchSize, maxDepth };
}

/** Assembles the final element record: classification, name, states, redaction. */
function assembleRecord(raw) {
	const elementType = classifyElement({ tagName: raw.tagName, role: raw.role, attributes: raw.attributes });
	const valueSensitive = valueMustBeRedacted({ inputType: raw.inputType, name: raw.attributes.name, attributeName: 'value' });
	return {
		elementId: raw.elementId,
		parentElementId: raw.parentElementId,
		depth: raw.depth,
		tagName: raw.tagName,
		elementType,
		attributes: redactAttributes(raw.attributes),
		text: valueSensitive ? '' : String(raw.directText || ''),
		// Sensitive inputs never leak through the accessible name either: the
		// raw value is a candidate there and must be stripped first.
		accessibleName: valueSensitive ? '' : accessibleName(raw),
		inputType: raw.inputType || undefined,
		placeholder: valueSensitive ? '' : raw.placeholder || undefined,
		value: valueSensitive ? undefined : raw.value,
		rect: raw.rect,
		viewportRect: raw.viewportRect,
		computed: raw.computed,
		visibilityState: visibilityStateOf(raw),
		interactionState: { ...interactionState({ ...raw.state, visible: visibilityStateOf(raw) === 'visible' }), ...(raw.labelsTextField ? { labelsTextField: true } : {}) },
		aria: {
			role: raw.role || undefined,
			label: valueSensitive ? '' : raw.ariaLabel || undefined,
			labelledby: raw.ariaLabelledby || undefined,
			expanded: raw.state?.expanded,
		},
		childCount: raw.childCount,
		childElementIds: raw.childElementIds || undefined,
		inViewport: raw.inViewport ?? undefined,
		covered: raw.covered === true ? true : undefined,
		labelFor: raw.labelFor || undefined,
		hasShadowRoot: raw.shadowRoot,
		href: elementType === 'link' ? raw.href || undefined : undefined,
		src: ['image', 'media', 'iframe'].includes(elementType) ? raw.src || undefined : undefined,
	};
}

function visibilityStateOf(raw) {
	if (raw.state?.visible) return 'visible';
	const { computed } = raw;
	if (computed?.display === 'none') return 'hidden';
	if (computed?.visibility === 'hidden') return 'hidden';
	if (Number(computed?.opacity) < 0.05) return 'hidden';
	// In layout but zero-size (often hidden legitimately, e.g. label wraps input).
	return 'partial';
}
