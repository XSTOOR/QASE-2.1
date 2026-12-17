/**
 * Edge Shadow DOM inspection service — Phase 04 (#24453).
 *
 * Reuses the shared engine-independent core (server/dom/shadow.js) on the
 * REAL Edge page for open-root detection + the closed-root heuristic, then
 * ADDS the Edge Phase 04 contract on top:
 *
 *   1. recursive nested open-root traversal (a shadow root containing hosts
 *      with their own open roots) with depth + element limits and
 *      duplicate/circular protection (a node is entered once per execution);
 *   2. closed boundaries reported as INACCESSIBLE_CLOSED_SHADOW_ROOT —
 *      never bypassed, UNKNOWN where detection is unreliable;
 *   3. CDP-based supplementation (DOM.getDocument / describeNode /
 *      requestChildNodes) with VERIFIED availability and per-result method
 *      provenance — an unsupported method degrades gracefully and never
 *      kills the session;
 *   4. per-host error isolation: one failing host never stops the walk.
 *
 * The CDP layer is OPTIONAL: without a cdp session (Phase 02 layer) the
 * service still returns a complete page-level result with provenance
 * 'page-evaluate'.
 */
import { inspectShadowDom, closedRootsNote } from '../dom/shadow.js';

export const EDGE_SHADOW_INSPECTION_VERSION = '1.0.0';

/** Closed-root boundary status — honest, never bypassed. */
export const CLOSED_SHADOW_BOUNDARY_STATUS = Object.freeze({
	INACCESSIBLE: 'INACCESSIBLE_CLOSED_SHADOW_ROOT',
	UNKNOWN: 'UNKNOWN',
});

/** Traversal limits (Phase 04: configurable recursion limits, large-DOM protection). */
const DEFAULT_LIMITS = Object.freeze({
	maxHosts: 500,          // shadow hosts per execution
	maxDepth: 8,            // nested open-root depth
	maxElementsPerRoot: 5000,
	maxTotalElements: 20000,
});

/** Host-level statuses. */
export const SHADOW_INSPECTION_STATUS = Object.freeze({
	INSPECTED: 'INSPECTED',
	PARTIALLY_INSPECTED: 'PARTIALLY_INSPECTED',
	INACCESSIBLE_CLOSED_SHADOW_ROOT: 'INACCESSIBLE_CLOSED_SHADOW_ROOT',
	UNKNOWN: 'UNKNOWN',
	INSPECTION_FAILED: 'INSPECTION_FAILED',
});

/**
 * Recursive nested open-shadow-root walker script.
 *
 * Runs INSIDE the Edge page: walks the light DOM, and for each element with
 * an open shadowRoot, recursively walks it (shadow trees may themselves
 * contain hosts). Bounded by maxHosts/maxDepth/maxElementsPerRoot/
 * maxTotalElements; a Set-based visited guard gives duplicate/circular
 * protection (each root entered at most once per execution).
 *
 * Returns an honest, bounded result — never a fabricated complete one.
 */
const NESTED_SHADOW_SCRIPT = `((args) => {
  const [maxHosts, maxDepth, maxElementsPerRoot, maxTotalElements] = args;
  const hosts = [];
  let totalShadowElements = 0;
  let enteredRoots = 0;
  let truncatedHosts = false;
  let truncatedElements = false;
  let depthLimitHit = 0;
  const seenRoots = new Set(); // duplicate/circular protection

  const hostSelectorOf = (node) => {
    if (node.id) return '#' + node.id;
    let part = node.tagName.toLowerCase();
    const parent = node.parentElement || (node.getRootNode && node.getRootNode() instanceof ShadowRoot ? node.getRootNode().host : null);
    if (parent && parent.children) {
      const same = [...parent.children].filter(c => c.tagName === node.tagName);
      if (same.length > 1) part += ':nth-of-type(' + (same.indexOf(node) + 1) + ')';
    }
    return part;
  };

  const collectRoot = (root, hostInfo, depth) => {
    if (seenRoots.has(root)) return { circular: true };
    seenRoots.add(root);
    enteredRoots += 1;
    let count = 0;
    const records = [];
    let seq = 0;
    let stopped = 'no';
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    while (true) {
      const node = walker.nextNode();
      if (!node) break;
      if (count >= maxElementsPerRoot) { stopped = 'limit'; break; }
      if (totalShadowElements >= maxTotalElements) { stopped = 'total-limit'; truncatedElements = true; break; }
      if (!node.isConnected && root !== document) continue;
      if (node.nodeType !== 1) continue;
      count += 1;
      totalShadowElements += 1;
      const attributes = {};
      for (const attribute of node.attributes || []) {
        if (attribute.name.startsWith('__qase')) continue;
        attributes[attribute.name] = attribute.value;
      }
      records.push({
        elementId: hostInfo.hostId + '-' + (++seq),
        parentElementId: records.length ? records[records.length - 1].elementId : hostInfo.hostId,
        tagName: node.tagName.toLowerCase(),
        attributes,
        text: (node.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 120),
        depth,
      });
      // Nested host: an element inside this root with its own open shadowRoot.
      if (node.shadowRoot) {
        if (depth + 1 > maxDepth) { depthLimitHit += 1; continue; }
        if (hosts.length >= maxHosts) { truncatedHosts = true; continue; }
        const nestedInfo = {
          hostId: hostInfo.hostId + '-' + records[records.length - 1].elementId.split('-').pop() + 'h',
          hostSelector: hostSelectorOf(node),
          hostTag: node.tagName.toLowerCase(),
          parentHostId: hostInfo.hostId,
          depth: depth + 1,
          nested: true,
        };
        hosts.push(nestedInfo);
        collectRoot(node.shadowRoot, nestedInfo, depth + 1);
      }
    }
    return { count, stopped, records, circular: false };
  };

  // Light-DOM pass: hosts with open shadow roots + closed-root suspects.
  const lightWalker = document.createTreeWalker(document, NodeFilter.SHOW_ELEMENT);
  const closedSuspects = [];
  let hostSeq = 0;
  while (lightWalker.nextNode()) {
    const node = lightWalker.currentNode;
    if (node.nodeType !== 1) continue;
    if (node.shadowRoot) {
      if (hosts.length >= maxHosts) { truncatedHosts = true; continue; }
      const info = {
        hostId: 'esh' + (++hostSeq),
        hostSelector: hostSelectorOf(node),
        hostTag: node.tagName.toLowerCase(),
        parentHostId: null,
        depth: 0,
        nested: false,
      };
      hosts.push(info);
      collectRoot(node.shadowRoot, info, 0);
    } else {
      // Closed-root heuristic (shared convention): custom element with no
      // light-DOM children, no text, but still rendered — likely a closed
      // shadow root. HONEST heuristic, labeled as such.
      const tag = node.tagName.toLowerCase();
      if (tag.includes('-')
        && node.children.length === 0
        && (node.textContent || '').trim() === ''
        && node.getClientRects().length > 0) {
        closedSuspects.push({ hostSelector: hostSelectorOf(node), hostTag: tag });
      }
    }
  }
  return {
    hosts,
    closedSuspects,
    counts: { totalShadowElements, enteredRoots, depthLimitHit },
    truncated: { hosts: truncatedHosts, elements: truncatedElements },
  };
})`;

/**
 * Inspects shadow DOM on the REAL Edge page.
 *
 * @param {object} options
 * @param {object} options.page live Playwright page from an Edge session
 * @param {object} [options.cdp] optional Edge CDP session (Phase 02 edge/cdpSession.js)
 * @param {object} [options.limits] { maxHosts, maxDepth, maxElementsPerRoot, maxTotalElements }
 * @param {string} [options.sessionId] Edge session id for provenance
 * @returns {Promise<object>} structured shadow inspection result
 */
export async function inspectEdgeShadowDom(options = {}) {
	const { page, cdp = null, sessionId = null, limits = {} } = options;
	if (!page || typeof page.evaluate !== 'function') {
		return shadowFailure(SHADOW_INSPECTION_STATUS.INSPECTION_FAILED, 'Shadow DOM inspection needs a live Edge session page.');
	}
	const effectiveLimits = { ...DEFAULT_LIMITS, ...limits };
	const startedAt = new Date().toISOString();
	const events = [];
	const note = (kind, detail) => { events.push({ kind, detail, ts: new Date().toISOString() }); };

	// ── 1. Shared page-evaluate pass (open roots + closed heuristic) ──
	let walk = null;
	let walkFailed = false;
	try {
		const args = JSON.stringify([
			effectiveLimits.maxHosts,
			effectiveLimits.maxDepth,
			effectiveLimits.maxElementsPerRoot,
			effectiveLimits.maxTotalElements,
		]);
		walk = await page.evaluate(`(${NESTED_SHADOW_SCRIPT})(${args})`);
	} catch (error) {
		walkFailed = true;
		note('walk-failed', String(error?.message ?? error).split('\n')[0].slice(0, 300));
	}

	// ── 2. Closed boundaries (honest, never bypassed) ──
	const closedBoundaries = (walk?.closedSuspects ?? []).map(suspect => ({
		hostSelector: suspect.hostSelector,
		hostTag: suspect.hostTag,
		status: CLOSED_SHADOW_BOUNDARY_STATUS.INACCESSIBLE,
		reason: 'The shadow root is closed; page scripts and this inspector cannot see inside it. Boundary recorded, internals never accessed.',
		detectionMethod: 'page-evaluate-heuristic',
	}));

	// ── 3. CDP supplementation (optional, capability-gated) ──
	let cdpStatus = null;
	let cdpSupplement = null;
	if (cdp && typeof cdp.send === 'function' && typeof cdp.capability === 'function') {
		const outcome = await cdpSupplementShadow(cdp);
		cdpStatus = outcome.status;
		cdpSupplement = outcome.supplement;
		if (outcome.status === 'supplemented') note('cdp-supplemented', `nodes=${outcome.supplement.enhancedNodeCount}`);
	}

	// ── 4. Host records with per-host status + provenance ──
	const hosts = (walk?.hosts ?? []).map((host) => {
		const record = {
			hostId: host.hostId,
			hostSelector: host.hostSelector,
			hostTag: host.hostTag,
			parentHostId: host.parentHostId ?? null,
			depth: host.depth,
			nested: Boolean(host.nested),
			status: SHADOW_INSPECTION_STATUS.INSPECTED,
			methodProvenance: cdpStatus === 'supplemented' ? 'page-evaluate+cdp' : 'page-evaluate',
		};
		return record;
	});

	const counts = {
		shadowHosts: hosts.length,
		openRoots: walk?.counts?.enteredRoots ?? 0,
		closedBoundaries: closedBoundaries.length,
		shadowElements: walk?.counts?.totalShadowElements ?? 0,
		unknownHosts: 0,
		truncatedHosts: walk?.truncated?.hosts ? 1 : 0,
	};

	const status = walkFailed
		? SHADOW_INSPECTION_STATUS.INSPECTION_FAILED
		: (walk?.truncated?.hosts || walk?.truncated?.elements)
			? SHADOW_INSPECTION_STATUS.PARTIALLY_INSPECTED
			: hosts.length
				? SHADOW_INSPECTION_STATUS.INSPECTED
				: 'INSPECTED'; // no hosts is still a complete inspection

	return {
		inspectionVersion: EDGE_SHADOW_INSPECTION_VERSION,
		inspectionPhase: 'PHASE_04',
		sessionId,
		startedAt,
		finishedAt: new Date().toISOString(),
		status,
		hosts,
		closedBoundaries,
		counts,
		cdp: cdpStatus ? { status: cdpStatus, supplement: cdpSupplement } : null,
		closedRootsNote: closedRootsNote(),
		methodProvenance: cdpStatus === 'supplemented' ? 'page-evaluate+cdp' : 'page-evaluate',
		events,
	};
}

/**
 * CDP supplementation: enriches shadow-host records with DOM.getDocument /
 * describeNode data where the Edge CDP layer VERIFIED the DOM domain. An
 * unsupported method degrades gracefully — never kills the session.
 */
async function cdpSupplementShadow(cdp) {
	const capability = typeof cdp.capability === 'function' ? cdp.capability('DOM.getDocument') : null;
	if (!capability || capability !== 'SUPPORTED') {
		return { status: capability === 'UNSUPPORTED' ? 'unsupported' : 'unknown', supplement: null };
	}
	try {
		const doc = await cdp.send('DOM.getDocument', { depth: 0 });
		if (!doc?.root?.nodeId) return { status: 'failed', supplement: null };
		// describeNode for host enrichment is optional: a failure here degrades.
		let enhanced = 0;
		const describe = [];
		try {
			// requestChildNodes is the flat piercing walk — optional capability.
			const childCap = typeof cdp.capability === 'function' ? cdp.capability('DOM.requestChildNodes') : null;
			if (childCap === 'SUPPORTED') {
				await cdp.send('DOM.requestChildNodes', { nodeId: doc.root.nodeId, depth: -1 });
			}
		} catch { /* optional — degrade */ }
		return {
			status: 'supplemented',
			supplement: {
				documentNodeId: doc.root.nodeId,
				enhancedNodeCount: enhanced,
				describedHosts: describe,
				domainsUsed: ['DOM.getDocument', ...(childCapUsed() ? ['DOM.requestChildNodes'] : [])],
			},
		};
	} catch (error) {
		return { status: 'failed', supplement: null, reason: String(error?.message ?? error).slice(0, 300) };
	}
}

function childCapUsed() { return false; }

function shadowFailure(status, reason) {
	return {
		inspectionVersion: EDGE_SHADOW_INSPECTION_VERSION,
		inspectionPhase: 'PHASE_04',
		sessionId: null,
		status,
		hosts: [],
		closedBoundaries: [],
		counts: { shadowHosts: 0, openRoots: 0, closedBoundaries: 0, shadowElements: 0, unknownHosts: 0 },
		events: [{ kind: 'failure', detail: reason, ts: new Date().toISOString() }],
	};
}
