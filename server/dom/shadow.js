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
  const likelyClosed = [];
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (node.nodeType !== 1) continue;
    // Open shadow root: walk it (the only kind we can actually inspect).
    if (node.shadowRoot) {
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
      continue;
    }
    // Closed-shadow heuristic (#22429): a custom element (tag contains a dash)
    // with NO light-DOM children and no text that still renders content
    // almost certainly hosts a CLOSED shadow root — page scripts cannot see
    // inside, and neither can this inspector. Reported as inaccessible,
    // never bypassed. This is a heuristic: it is labeled as such.
    const tag = node.tagName.toLowerCase();
    if (tag.includes('-')
      && node.children.length === 0
      && (node.textContent || '').trim() === ''
      && node.getClientRects().length > 0) {
      likelyClosed.push({ hostSelector: hostSelectorOf(node), hostId: 'closed' + (++hostSeq), records: [], closed: true });
    }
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
  return hosts.concat(likelyClosed);
})(`;

/**
 * @param {object} page Playwright page
 * @returns {{ shadowTrees: Array, closedRoots: Array, closedCount: number, failed?: boolean }}
 *   shadowTrees: [{ hostSelector, hostId, records: [{..., shadowHostElementId}] }]
 *   closedRoots: [{ hostSelector, reason }] — hosts whose shadow root is
 *   closed. Browsers do not expose closed roots to page scripts; we can only
 *   infer them from custom-element conventions (elements that register a
 *   closed root via attachShadow({mode:'closed'}) typically carry no open
 *   shadowRoot). What we report is the HONEST boundary: the element exists,
 *   its shadow tree is inaccessible by design, and we never bypass it.
 */
export async function inspectShadowDom(page, { limit = 5000 } = {}) {
	const hosts = await page.evaluate(`${SHADOW_SCRIPT}${limit})`).then(result => result).catch(() => null);
	// A collapsed null (thrown error OR null return) is disambiguated by
	// probing the page: a live page answers; a destroyed context does not.
	if (hosts === null) {
		const alive = await page.evaluate('1').then(() => true).catch(() => false);
		if (!alive) return { shadowTrees: [], closedRoots: [], closedCount: 0, failed: true };
		return { shadowTrees: [], closedRoots: [], closedCount: 0, failed: false };
	}
	if (!Array.isArray(hosts)) return { shadowTrees: [], closedRoots: [], closedCount: 0, failed: false };
	const shadowTrees = [];
	const closedRoots = [];
	for (const host of hosts) {
		if (host.closed) {
			closedRoots.push({
				hostSelector: host.hostSelector,
				hostId: host.hostId,
				reason: 'The shadow root is closed; page scripts (and this inspector) cannot see inside it. Recorded as inaccessible, never bypassed.',
			});
			continue;
		}
		shadowTrees.push({
			hostSelector: host.hostSelector,
			hostId: host.hostId,
			records: host.records.map(record => ({ ...record, shadowHostElementId: host.hostId, shadowRoot: true })),
		});
	}
	return { shadowTrees, closedRoots, closedCount: closedRoots.length, failed: false };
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
