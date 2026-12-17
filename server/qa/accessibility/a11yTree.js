/**
 * Accessibility tree inspection (Phase 6, Requirement 1).
 *
 * Two complementary sources:
 *   1. CDP `Accessibility.getFullAXTree` — Chromium only, richest: roles,
 *      computed names + name sources, states, properties, parent/child,
 *      ignored nodes, backendDOMNodeId.
 *   2. Playwright `page.ariaSnapshot()` — all engines, a compact accessible
 *      outline; the fallback and cross-check.
 *
 * Both are passive reads. Unsupported CDP (non-Chromium / remote) returns a
 * structured unsupported result — never a throw into the run.
 */
import { sanitizeEvidenceText } from './htmlSanitize.js';

const MAX_AX_NODES = 15000;

/**
 * Full accessibility tree.
 * @param {object} page live Playwright page
 * @param {object} cdp Phase 2 CDP manager (browser.cdp) — optional
 * @returns {Promise<{nodes, sources, statuses, counts, issues}>}
 *   nodes: [{nodeId, role, name, description, ignored, states, properties,
 *            parentId, childIds, backendDOMNodeId, frameId:'main'}]
 */
export async function inspectAccessibilityTree(page, cdp) {
  const startedAt = Date.now();
  const sources = [];
  const issues = [];
  let cdpNodes = [];
  let cdpStatus = 'not-requested';

  // ---- Source 1: CDP full AX tree (Chromium, capability-gated) ----
  // NOTE: supported() returns an object ({supported:true} | {supported:false,reason}) —
  // always truthy; check the flag, never the object itself.
  const capability = cdp?.supported?.();
  if (capability?.supported) {
    try {
      const result = await cdp.sendCommand(page, 'Accessibility.getFullAXTree', {}, { timeoutMs: 10000 });
      if (result?.unsupported) {
        cdpStatus = 'unsupported';
        issues.push({ check: 'cdp-ax-tree', reason: result.reason ?? 'CDP accessibility unavailable in this context.' });
      } else if (Array.isArray(result?.nodes)) {
        cdpNodes = result.nodes.slice(0, MAX_AX_NODES);
        cdpStatus = 'completed';
        sources.push('cdp');
        if (result.nodes.length > MAX_AX_NODES) {
          cdpStatus = 'partially-completed';
          issues.push({ check: 'cdp-ax-tree', reason: `AX tree capped at ${MAX_AX_NODES} of ${result.nodes.length} nodes.` });
        }
      } else if (result?.error) {
        cdpStatus = 'failed';
        issues.push({ check: 'cdp-ax-tree', reason: String(result.error.message ?? result.error).slice(0, 200) });
      } else {
        cdpStatus = 'failed';
        issues.push({ check: 'cdp-ax-tree', reason: 'CDP returned no node array.' });
      }
    } catch (error) {
      const message = String(error?.message ?? error);
      // Capabilities surface as structured unsupported results; timeouts /
      // protocol errors surface as failed. Both keep the scan honest.
      if (/not supported|unsupported|unavailable|not available/i.test(message)) {
        cdpStatus = 'unsupported';
      } else {
        cdpStatus = 'failed';
      }
      issues.push({ check: 'cdp-ax-tree', reason: message.slice(0, 200) });
    }
  } else if (cdp) {
    cdpStatus = 'unsupported';
    issues.push({ check: 'cdp-ax-tree', reason: capability?.reason ?? 'CDP not supported on this engine.' });
  }

  // ---- Source 2: Playwright ariaSnapshot (all engines) ----
  let ariaSnapshot = '';
  let snapStatus = 'not-requested';
  try {
    ariaSnapshot = await page.ariaSnapshot();
    snapStatus = typeof ariaSnapshot === 'string' && ariaSnapshot.trim() ? 'completed' : 'completed-empty';
    sources.push('playwright');
  } catch (error) {
    snapStatus = 'failed';
    issues.push({ check: 'aria-snapshot', reason: String(error?.message ?? error).slice(0, 200) });
  }

  const nodes = normalizeAxNodes(cdpNodes, cdpStatus === 'completed' || cdpStatus === 'partially-completed');
  const snapshotNodes = snapshotToNodes(ariaSnapshot, snapStatus);

  return {
    nodes,
    snapshotNodes,
    ariaSnapshot: snapStatus === 'failed' ? '' : sanitizeEvidenceText(ariaSnapshot, 4000),
    sources,
    statuses: { cdpAxTree: cdpStatus, ariaSnapshot: snapStatus },
    counts: { cdpNodes: cdpNodes.length, normalizedNodes: nodes.length, snapshotNodes: snapshotNodes.length },
    issues,
    durationMs: Date.now() - startedAt
  };
}

/** Flat CDP AX nodes → normalized records with hierarchy + DOM links. */
function normalizeAxNodes(rawNodes, includeIgnored) {
  const byId = new Map();
  const nodes = [];
  for (const raw of rawNodes) {
    if (!includeIgnored && raw?.ignored) continue;
    const node = {
      nodeId: String(raw.nodeId ?? ''),
      role: axValue(raw.role),
      name: sanitizeEvidenceText(axValue(raw.name), 120),
      description: sanitizeEvidenceText(axValue(raw.description), 200),
      ignored: Boolean(raw.ignored),
      nameSources: summarizeNameSources(raw.name?.sources),
      states: axProperties(raw.properties, true),
      properties: axProperties(raw.properties),
      value: raw.value ? sanitizeEvidenceText(axValue(raw.value), 120) : undefined,
      backendDOMNodeId: raw.backendDOMNodeId ?? undefined,
      parentId: undefined,
      childIds: [],
      frameId: 'main'
    };
    if (raw.ignored) node.ignoredReason = raw.ignoredReasons?.[0]?.value?.description ?? undefined;
    nodes.push(node);
    byId.set(node.nodeId, node);
  }
  // Hierarchy: CDP full AX tree is a flat list where parent ids are implicit
  // via childIds entries on parents; derive both from `childIds` on raw nodes.
  const seenChild = new Map();
  for (let i = 0; i < rawNodes.length; i++) {
    const raw = rawNodes[i];
    if (!raw?.childIds) continue;
    const parent = byId.get(String(raw.nodeId));
    if (!parent) continue;
    for (const childId of raw.childIds) {
      const child = byId.get(String(childId));
      if (!child) continue;
      if (seenChild.has(String(childId))) continue;
      seenChild.set(String(childId), true);
      child.parentId = parent.nodeId;
      parent.childIds.push(child.nodeId);
    }
  }
  return nodes;
}

/** Playwright ariaSnapshot (YAML outline) → flat pseudo-node records. */
function snapshotToNodes(ariaSnapshot, status) {
  if (status !== 'completed' || !ariaSnapshot) return [];
  const nodes = [];
  const lines = ariaSnapshot.split('\n');
  let depth = 0;
  const stack = [];
  for (const line of lines) {
    const indentMatch = line.match(/^(\s*)-/);
    if (!indentMatch) continue;
    const indent = indentMatch[1].length;
    const body = line.slice(indentMatch[0].length).trim();
    const level = Math.floor(indent / 2);
    // Parse "- role \"name\"" or "- role:" or "- text \"...\"" forms.
    const m = body.match(/^([A-Za-z][\w-]*)(?::\s*(.*)|(\s+"([^"]*)"))?/);
    if (!m) continue;
    const node = {
      nodeId: `snap-${nodes.length}`,
      role: m[1].toLowerCase(),
      name: sanitizeEvidenceText(m[4] ?? (m[2] ? m[2].replace(/^["']|["']$/g, '') : ''), 120),
      description: '',
      ignored: false,
      states: {},
      properties: {},
      source: 'ariaSnapshot',
      parentId: stack.length && stack[stack.length - 1] && level > 0 ? stack[Math.min(level - 1, stack.length - 1)]?.nodeId : undefined,
      childIds: [],
      frameId: 'main'
    };
    nodes.push(node);
    while (stack.length > level) stack.pop();
    while (stack.length < level && nodes.length > 1) stack.push(nodes[nodes.length - 2]);
    stack.push(node);
  }
  for (const node of nodes) {
    if (node.parentId != null) {
      const parent = nodes.find(n => n.nodeId === node.parentId);
      if (parent) parent.childIds.push(node.nodeId);
    }
  }
  return nodes;
}

/** CDP value wrappers → plain values. */
function axValue(wrapper) {
  if (wrapper == null) return '';
  if (typeof wrapper === 'string' || typeof wrapper === 'boolean' || typeof wrapper === 'number') return wrapper;
  return String(wrapper.value ?? '').slice(0, 200);
}

/** CDP properties array → object (booleans kept as booleans when booleanFilter). */
function axProperties(properties, booleanFilter) {
  const out = {};
  for (const property of properties ?? []) {
    const value = property?.value;
    const name = property?.name;
    if (!name) continue;
    if (booleanFilter) {
      if (value?.type === 'boolean' || value?.type === 'booleanOrUndefined') out[name] = Boolean(value.value);
      continue;
    }
    if (value == null) continue;
    out[name] = value.type === 'boolean' || value.type === 'booleanOrUndefined' ? Boolean(value.value)
      : value.type === 'tristetoken' ? value.value
      : value.type === 'value' ? value.value
      : String(value.value ?? '').slice(0, 120);
  }
  return out;
}

/** Name sources → compact strings (which mechanism produced the name). */
function summarizeNameSources(sources) {
  return (sources ?? []).slice(0, 6).map(source => source?.type === 'relatedElement' && source?.nativeSource
    ? `native:${source.nativeSource}${source?.attribute ? `:${source.attribute}` : ''}`
    : String(source?.attribute ?? source?.type ?? 'unknown').slice(0, 40));
}

/**
 * DOM element records that appear interactive/meaningful but are missing
 * from the AX tree when they should be accessible (Requirement 1).
 * @param {Array} axNodes normalized AX nodes (with backendDOMNodeId)
 * @param {Array} domRecords Phase 3 element records
 * @returns {Array} [{ domElementId, tag, selector, reason }]
 */
export function findDomElementsMissingFromAxTree(axNodes, domRecords) {
  const knownDomNodeIds = new Set(axNodes.filter(n => n.backendDOMNodeId).map(n => n.backendDOMNodeId));
  const domBackendIds = new Map((domRecords ?? []).filter(r => r.backendDOMNodeId).map(r => [r.backendDOMNodeId, r]));
  if (!domBackendIds.size) return []; // no join data: honest empty, not speculation
  const missing = [];
  for (const [backendId, record] of domBackendIds) {
    if (knownDomNodeIds.has(backendId)) continue;
    if (record.ignored === true) continue;
    if (record.visibilityState && record.visibilityState !== 'visible') continue;
    // Only flag elements that look interactive or structurally meaningful.
    const interactive = INTERACTIVE_HINT.test(record.tagName) || INTERACTIVE_ATTR.test(Object.keys(record.attributes ?? {}).join(' '));
    if (!interactive) continue;
    if (record.interactionState?.hidden || record.attributes?.hidden) continue;
    missing.push({
      domElementId: record.elementId,
      tag: record.tagName,
      selector: record.cssSelector ?? undefined,
      backendDOMNodeId: backendId,
      reason: 'Present in the DOM and interactive, but absent from the accessibility tree.'
    });
  }
  return missing;
}

const INTERACTIVE_HINT = /^(button|a|input|select|textarea|summary|details|optgroup|option|area|label|fieldset)$/i;
const INTERACTIVE_ATTR = /\b(role|tabindex|onclick|onkeydown|aria-label|aria-labelledby)\b/i;
