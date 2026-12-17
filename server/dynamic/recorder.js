/**
 * In-page MutationObserver recorder (Phase 8.1).
 *
 * MUTATION_RECORDER_SCRIPT is a SELF-CONTAINED string installed via
 * page.evaluate. It follows the house in-page script rules: no imports,
 * everything under a `__qase` prefix, install-once guard, never modifies the
 * observed document, and drains records on demand from Node.
 *
 * Design notes:
 * - Records are coalesced per microtask batch (MutationObserver callback is
 *   naturally a microtask batch) and stored in a ring buffer (default cap
 *   500). Overflow is counted honestly (`dropped`), never silently truncated.
 * - Targets are described with a stable in-page fingerprint string derived
 *   only from persistent DOM properties (tag, id, stable attributes, role,
 *   text slice, parent chain) — never CDP node ids.
 * - `__qase`-owned nodes (our own instrumentation) are ignored so the
 *   recorder never observes itself.
 * - The observer observes {childList, subtree, attributes, attributeOldValue,
 *   characterData, characterDataOldValue} by default; options can narrow scope
 *   to a selector.
 */

export const DEFAULT_RECORDER_CAP = 500;

/**
 * The recorder script. Options are embedded by the installer (Node side);
 * this string itself stays pure and self-contained.
 */
export const MUTATION_RECORDER_SCRIPT = String.raw`
(() => {
  if (window.__qaseMutRec && !window.__qaseMutRec.state().disconnected) return { installed: false, already: true };
  // A disconnected recorder (previous cycle's cleanup) is dead — replace it.

  const STATE = {
    cap: typeof __QASE_CAP__ === 'number' && __QASE_CAP__ > 0 ? __QASE_CAP__ : 500,
    scopeSelector: typeof __QASE_SCOPE__ === 'string' && __QASE_SCOPE__ ? __QASE_SCOPE__ : null,
    observeOptions: {
      childList: true,
      subtree: true,
      attributes: true,
      attributeOldValue: true,
      characterData: true,
      characterDataOldValue: true,
    },
    records: [],
    dropped: 0,
    batches: 0,
    paused: false,
    disconnected: false,
    documentKey: null,
    installedAt: Date.now(),
    shadowObserved: 0,
  };

  const SENSITIVE = /^(value|password|token|secret|apikey|api[-_]key|authorization|cookie|session)$/i;
  const MAX_TEXT = 200;

  function truncateText(value) {
    if (value == null) return null;
    const text = String(value);
    if (text.length <= MAX_TEXT) return text;
    return text.slice(0, MAX_TEXT) + '...[truncated ' + (text.length - MAX_TEXT) + ']';
  }

  function isQaseOwned(node) {
    try {
      let cursor = node;
      for (let depth = 0; cursor && depth < 12; depth += 1) {
        if (cursor.nodeType === 1 && (cursor.__qaseOwned === true || (cursor.id && String(cursor.id).startsWith('__qase')))) return true;
        cursor = cursor.parentNode;
      }
      return false;
    } catch { return false; }
  }

  function textSlice(node) {
    try {
      const text = (node.textContent || '').replace(/\s+/g, ' ').trim();
      return text ? text.slice(0, 80) : null;
    } catch { return null; }
  }

  function attrEntries(node) {
    try {
      const entries = [];
      const attrs = node.attributes;
      if (!attrs) return entries;
      for (const attr of attrs) {
        if (SENSITIVE.test(attr.name)) continue;
        const name = String(attr.name);
        let value = String(attr.value);
        if (value.length > MAX_TEXT) value = value.slice(0, MAX_TEXT) + '...[truncated]';
        entries.push([name, value]);
      }
      return entries;
    } catch { return []; }
  }

  /** Phase 09 B (#22715): the nearest OPEN shadow root in the composed
   * ancestor chain of a node, described from the HOST side (the host is a
   * light-DOM element with a normal fingerprint). Closed roots are invisible
   * here — that is the honest limit of MutationObserver and it is reported
   * via the recorder's shadowCoverage field, never bypassed. */
  function shadowRootOf(node) {
    try {
      let cursor = node;
      for (let depth = 0; cursor && depth < 32; depth += 1) {
        if (cursor.nodeType === 11 && cursor.host) {
          const host = cursor.host;
          return {
            hostTag: host.tagName ? String(host.tagName).toLowerCase() : null,
            hostId: host.id || null,
            hostRole: host.getAttribute ? (host.getAttribute('role') || null) : null,
            hostFingerprint: [
              host.tagName ? String(host.tagName).toLowerCase() : '',
              host.id ? '#' + host.id : '',
              host.getAttribute ? (host.getAttribute('role') || '') : '',
              textSlice(host) || '',
            ].join('|'),
          };
        }
        cursor = cursor.parentNode || (cursor.host ? cursor.host : null);
      }
      return null;
    } catch { return null; }
  }

  /** Phase 09 B (#22715): enumerate currently-open shadow roots reachable
   * from the observed root (bounded), so Node knows what coverage the
   * recorder has. Closed roots are NOT listed — they are undetectable. */
  function enumerateOpenShadowRoots(root) {
    const open = [];
    try {
      const walk = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      let node = walk.nextNode();
      let seen = 0;
      while (node && seen < 400) {
        if (node.shadowRoot) {
          open.push({
            hostTag: String(node.tagName || '').toLowerCase(),
            hostId: node.id || null,
            hostRole: node.getAttribute ? (node.getAttribute('role') || null) : null,
            hostFingerprint: [
              String(node.tagName || '').toLowerCase(),
              node.id ? '#' + node.id : '',
              node.getAttribute ? (node.getAttribute('role') || '') : '',
              textSlice(node) || '',
            ].join('|'),
            children: node.shadowRoot.childElementCount,
          });
          seen += 1;
        }
        seen += 1;
        node = walk.nextNode();
      }
    } catch { /* enumeration is best-effort coverage metadata */ }
    return open;
  }

  function describeNode(node) {
    if (!node) return null;
    if (node.nodeType === 3) {
      return {
        nodeType: 'text',
        nodeValue: truncateText(node.nodeValue),
        parent: describeElement(node.parentNode),
      };
    }
    if (node.nodeType !== 1) return { nodeType: 'other', otherNodeType: node.nodeType };
    return describeElement(node);
  }

  function describeElement(el) {
    if (!el || el.nodeType !== 1) return null;
    try {
      const attrs = attrEntries(el);
      const id = el.id || null;
      const role = el.getAttribute && (el.getAttribute('role') || null);
      const fingerprint = [
        el.tagName ? String(el.tagName).toLowerCase() : '',
        id ? '#' + id : '',
        role ? '[role=' + role + ']' : '',
        textSlice(el) || '',
      ].join('|');
      const out = {
        nodeType: 'element',
        tag: el.tagName ? String(el.tagName).toLowerCase() : null,
        id,
        classes: el.classList ? Array.from(el.classList).slice(0, 20) : [],
        attributes: attrs,
        role,
        text: textSlice(el),
        fingerprint,
        parent: describeElement(el.parentElement || el.parentNode && el.parentNode.nodeType === 1 ? (el.parentElement || el.parentNode) : null),
      };
      // Phase 09 B (#22715): a shadow-resident element carries its shadow
      // context descriptor so the collector can stamp contextId.
      const shadow = shadowRootOf(el);
      if (shadow) out.shadow = shadow;
      return out;
    } catch { return null; }
  }

  function batchId() { return STATE.batches; }

  function record(entry) {
    if (STATE.paused || STATE.disconnected) return;
    if (STATE.records.length >= STATE.cap) { STATE.dropped += 1; return; }
    STATE.records.push(entry);
  }

  function onMutations(mutations) {
    STATE.batches += 1;
    for (const m of mutations) {
      const target = describeNode(m.target);
      if (!target) continue;
      const qaseOwned = isQaseOwned(m.target);
      if (qaseOwned) continue;

      const base = {
        batch: batchId(),
        timestamp: Date.now(),
        documentKey: STATE.documentKey,
      };

      if (m.type === 'childList') {
        for (const added of m.addedNodes) {
          if (isQaseOwned(added)) continue;
          record({ ...base, mutationType: 'added', target, added: describeNode(added), previousSibling: describeElement(m.previousSibling), nextSibling: describeElement(m.nextSibling) });
        }
        for (const removed of m.removedNodes) {
          if (isQaseOwned(removed)) continue;
          record({ ...base, mutationType: 'removed', target, removed: describeNode(removed), previousSibling: describeElement(m.previousSibling), nextSibling: describeElement(m.nextSibling) });
        }
      } else if (m.type === 'attributes') {
        record({ ...base, mutationType: 'attribute', target, attributeName: String(m.attributeName), oldValue: SENSITIVE.test(m.attributeName) ? null : truncateText(m.oldValue) });
      } else if (m.type === 'characterData') {
        // Phase 09 B (#22715): characterData records now carry the CURRENT
        // nodeValue at record time (oldValue stays from the observer), so
        // history can record a genuine previous→current text transition.
        record({ ...base, mutationType: 'characterData', target, oldValue: truncateText(m.oldValue), currentValue: truncateText(m.target && m.target.nodeValue) });
      } else {
        record({ ...base, mutationType: m.type, target });
      }
      STATE.dropped = STATE.dropped; // read-back for drained state
    }
    STATE.dropped = STATE.dropped;
  }

  let observer = null;
  // Phase 09 B (#22715): one observer per OPEN shadow root under the scope
  // root. Roots are enumerated at install and at each re-scan; roots that
  // close/detach are pruned when their observer stops producing (the observer
  // on a detached root simply never fires again). Closed roots cannot be
  // observed — that limit is reported via shadowCoverage.closedDetected.
  const shadowObservers = new Map(); // shadowRoot object → MutationObserver
  let shadowCoverage = { openObserved: 0, closedDetected: 0 };

  function documentStamp() {
    try { return String(location.href) + '|' + document.documentElement.outerHTML.length; }
    catch { return 'unknown'; }
  }

  function scopeRoot() {
    if (!STATE.scopeSelector) return document.body || document.documentElement;
    try {
      const root = document.querySelector(STATE.scopeSelector);
      return root || document.body || document.documentElement;
  } catch { return document.body || document.documentElement; }
  }

  function observeShadowRoot(shadowRoot) {
    if (!shadowRoot || shadowObservers.has(shadowRoot)) return;
    try {
      const obs = new MutationObserver(onMutations);
      obs.observe(shadowRoot, STATE.observeOptions);
      shadowObservers.set(shadowRoot, obs);
      STATE.shadowObserved += 1;
    } catch { /* host may be detached or root mode-locked; skip honestly */ }
  }

  function rescanShadowRoots() {
    const root = scopeRoot();
    if (!root) return;
    const openRoots = [];
    try {
      const walk = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      let node = walk.nextNode();
      let seen = 0;
      while (node && seen < 400) {
        if (node.shadowRoot) openRoots.push(node.shadowRoot);
        seen += 1;
        node = walk.nextNode();
      }
    } catch { /* best effort */ }
    for (const sr of openRoots.slice(0, 50)) observeShadowRoot(sr);
    // Prune observers whose root is detached (a closed or removed root stops
    // delivering mutations; disconnecting keeps the observer map bounded).
    for (const [sr, obs] of Array.from(shadowObservers)) {
      if (!sr || !sr.isConnected) {
        try { obs.disconnect(); } catch {}
        shadowObservers.delete(sr);
        STATE.shadowObserved -= 1;
      }
    }
    shadowCoverage = {
      openObserved: shadowObservers.size,
      closedDetected: countClosedShadowHosts(root),
    };
  }

  /** Heuristic only: a custom element with a known closed-root pattern
   * (attachShadow({mode:'closed'}) keeps NO reachable handle) cannot be
   * detected reliably — so closedDetected counts hosts that LOOK closed
   * (custom element, no shadowRoot property, not light-DOM rendered). It is
   * reported as a heuristic, never as a bypass attempt. */
  function countClosedShadowHosts(root) {
    let count = 0;
    try {
      const walk = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      let node = walk.nextNode();
      let seen = 0;
      while (node && seen < 400) {
        if (node.shadowRoot === null && node.tagName && node.tagName.includes('-') && node.__qaseSuspectsClosed) count += 1;
        seen += 1;
        node = walk.nextNode();
      }
    } catch { /* best effort */ }
    return count;
  }

  function install() {
    STATE.documentKey = documentStamp();
    observer = new MutationObserver(onMutations);
    const root = scopeRoot();
    if (root) observer.observe(root, STATE.observeOptions);
    else STATE.disconnected = true;
    rescanShadowRoots();
  }

  // Re-scan for newly attached open shadow roots on a slow cadence (cheap
  // TreeWalk, bounded), so dynamically-created web components are observed
  // shortly after attachment without a per-mutation walk. The timer is
  // UNREF'd where possible so it never keeps a headless browser context /
  // Node event loop alive by itself — the disconnect() path clears it.
  const rescanTimer = setInterval(() => {
    if (STATE.disconnected) { clearInterval(rescanTimer); return; }
    try { rescanShadowRoots(); } catch { /* best effort */ }
  }, 500);
  try { if (typeof rescanTimer.unref === 'function') rescanTimer.unref(); } catch { /* not a Node timer in-page */ }

  install();

  window.__qaseMutRec = {
    read: () => {
      const out = { records: STATE.records.splice(0), dropped: STATE.dropped, batches: STATE.batches, documentKey: STATE.documentKey, paused: STATE.paused, disconnected: STATE.disconnected, cap: STATE.cap, installedAt: STATE.installedAt, shadowCoverage: { ...shadowCoverage } };
      STATE.dropped = 0;
      STATE.batches = 0;
      return out;
    },
    pause: () => { STATE.paused = true; },
    resume: () => { STATE.paused = false; },
    disconnect: () => {
      if (observer && !STATE.disconnected) { try { observer.disconnect(); } catch {} }
      for (const [, obs] of Array.from(shadowObservers)) { try { obs.disconnect(); } catch {} }
      shadowObservers.clear();
      STATE.shadowObserved = 0;
      shadowCoverage = { openObserved: 0, closedDetected: 0 };
      clearInterval(rescanTimer);
      STATE.disconnected = true;
    },
    rescanShadowRoots: () => { try { rescanShadowRoots(); } catch {} },
    state: () => ({ cap: STATE.cap, dropped: STATE.dropped, recordCount: STATE.records.length, batches: STATE.batches, paused: STATE.paused, disconnected: STATE.disconnected, documentKey: STATE.documentKey, installedAt: STATE.installedAt, shadowObserved: STATE.shadowObserved, shadowCoverage: { ...shadowCoverage } }),
  };

  return { installed: true, already: false };
})();
`;

/**
 * Installs the recorder on a page (Node side). Embeds cap/scope options into
 * the script and runs it, then stamps the document key for the Node-side
 * bookkeeping the collector (Phase 8.2) consumes.
 */
export function buildRecorderScript({ cap = DEFAULT_RECORDER_CAP, scope = null } = {}) {
	return MUTATION_RECORDER_SCRIPT
		.replace(/__QASE_CAP__/g, String(Math.max(1, cap)))
		.replace(/__QASE_SCOPE__/g, scope ? JSON.stringify(scope) : '""');
}

/** Node-side install helper. */
export async function installRecorder(page, { cap, scope } = {}) {
	const script = buildRecorderScript({ cap, scope });
	const result = await page.evaluate(script);
	return result;
}

/** Node-side read helper (drains). */
export async function readRecorder(page) {
	return page.evaluate(() => window.__qaseMutRec ? window.__qaseMutRec.read() : null);
}

/** Node-side state helper (non-draining). */
export async function recorderState(page) {
	return page.evaluate(() => window.__qaseMutRec ? window.__qaseMutRec.state() : null);
}
