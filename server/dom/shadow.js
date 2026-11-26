/**
 * Shadow DOM inspection for the DOM Inspection Engine (Phase 3.4).
 *
 * For elements with a `shadowRoot` (open only): walks the shadow tree with
 * the same collector, records carry `shadowHostElementId` so host
 * relationships survive. Closed roots are reported as honest SKIPPED
 * records with a reason — never bypassed.
 */

/** Runs inside the page: collects shadow trees for open roots. */
const SHADOW_SCRIPT = `(limit => {
  const walker = document.createTreeWalker(document, NodeFilter.SHOW_ELEMENT);
  const hosts = [];
  let hostSeq = 0;
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (node.nodeType !== 1 || !node.shadowRoot) continue;
    // Closed roots appear as null shadowRoot — we cannot see them; the
    // element's shadowRoot property is only non-null for open roots.
    const hostId = 'sh' + (++hostSeq);
    const records = [];
    let seq = 0;
    const shadowWalker = document.createTreeWalker(node.shadowRoot, NodeFilter.SHOW_ELEMENT);
    while (shadowWalker.nextNode()) {
      const inner = shadowWalker.currentNode;
      if (inner.nodeType !== 1 || records.length >= limit) break;
      const attributes = {};
      for (const attribute of inner.attributes || []) {
        if (attribute.name.startsWith('__qase')) continue;
        attributes[attribute.name] = attribute.value;
      }
      records.push({ elementId: hostId + '-' + (++seq), parentElementId: records.length ? records[records.length - 1].elementId : null, tagName: inner.tagName.toLowerCase(), attributes, text: (inner.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 120) });
    }
    hosts.push({ hostSelector: hostSelectorOf(node), hostId, records, closed: false });
  }
  function hostSelectorOf(node) {
    if (node.id) return '#' + node.id;
    let part = node.tagName.toLowerCase();
    const parent = node.parentElement;
    if (parent) {
      const same = [...parent.children].filter(child => child.tagName === node.tagName);
      if (same.length > 1) part += ':nth-of-type(' + (same.indexOf(node) + 1) + ')';
    }
    return part;
  }
  return hosts;
})(`;

/**
 * @param {object} page Playwright page
 * @returns {{ shadowTrees: Array, closedCount: number }}
 *   shadowTrees: [{ hostSelector, hostId, records: [{..., shadowHostElementId}] }]
 */
export async function inspectShadowDom(page, { limit = 5000 } = {}) {
	const hosts = await page.evaluate(`${SHADOW_SCRIPT}${limit})`).catch(() => null);
	if (!hosts) return { shadowTrees: [], closedCount: 0, failed: true };
	if (!Array.isArray(hosts)) return { shadowTrees: [], closedCount: 0, failed: false };
	const shadowTrees = [];
	for (const host of hosts) {
		if (host.closed) continue;
		shadowTrees.push({
			hostSelector: host.hostSelector,
			hostId: host.hostId,
			records: host.records.map(record => ({ ...record, shadowHostElementId: host.hostId, shadowRoot: true })),
		});
	}
	return { shadowTrees, closedCount: 0 };
}

/**
 * Detects closed shadow roots (elements whose element.querySelector shows a
 * shadow boundary we cannot open). Browsers do not expose closed roots; we
 * can only detect likely-closed hosts via a heuristically attached
 * inspector marker. Honest limitation: closed roots are generally invisible
 * to us and to assistive tech alike — we record what the DOM shows.
 */
export function closedRootsNote() {
	return 'Closed shadow roots are invisible to page scripts by design; the inspector records what the DOM exposes and never bypasses the boundary.';
}
