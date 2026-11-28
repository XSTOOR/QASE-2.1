/**
 * DOM element mapping for accessibility findings (Phase 6, Requirement 13).
 *
 * Joins AX tree nodes to Phase 3 DOM element records so every finding can
 * carry: tag, role, accessible name, CSS selector, XPath, frame reference
 * and the Phase 3 elementId. Join strategies, in order:
 *
 *   1. backendDOMNodeId (Chromium CDP: exact, free)
 *   2. role + name match against DOM record's computed name (heuristic)
 *
 * There is deliberately NO positional fallback (tag+index guessing): when no
 * join is reliable, the finding records the limitation instead of inventing
 * a selector (honesty contract).
 */
import { buildCssSelector, buildXPath } from '../../dom/selectors.js';

/**
 * Builds a join index from DOM element records (Phase 3 shape: records
 * straight from extraction, carrying elementId, tagName, attributes, text…).
 * @returns {object} { byBackendId: Map, byRoleName: Map, domRecords }
 */
export function buildDomJoinIndex(domRecords = []) {
  const byBackendId = new Map();
  const byRoleName = new Map(); // 'role|lower(name)' → [records]
  for (const record of domRecords) {
    if (record.backendDOMNodeId != null) byBackendId.set(Number(record.backendDOMNodeId), record);
    const role = String(record.attributes?.role ?? '').toLowerCase().trim();
    const name = String(record._accessibleName ?? record.accessibleName ?? record.text ?? '').toLowerCase().trim();
    // Role alone (empty name) is never a unique-enough key for the heuristic
    // join — only role+name pairs are indexed, and both must be non-empty.
    if (role && name) {
      const key = `${role}|${name.slice(0, 80)}`;
      if (!byRoleName.has(key)) byRoleName.set(key, []);
      byRoleName.get(key).push(record);
    }
  }
  return { byBackendId, byRoleName, domRecords };
}

/**
 * Joins one AX node to a DOM record.
 * @returns {{ domRecord: object|null, confidence: 'exact'|'heuristic'|'positional'|null, limitation?: string }}
 */
export function joinAxNodeToDom(axNode, joinIndex) {
  if (!joinIndex) return { domRecord: null, confidence: null, limitation: 'No DOM inspection data was available for this page.' };
  // 1. backendDOMNodeId exact join.
  if (axNode.backendDOMNodeId != null) {
    const record = joinIndex.byBackendId.get(Number(axNode.backendDOMNodeId));
    if (record) return { domRecord: record, confidence: 'exact' };
    if (joinIndex.byBackendId.size > 0) {
      return { domRecord: null, confidence: null, limitation: 'The AX node\'s DOM node id has no matching DOM record (the element was likely filtered out of the DOM inventory).' };
    }
  }
  // 2. role + accessible name heuristic.
  const role = String(axNode.role ?? '').toLowerCase();
  const name = String(axNode.name ?? '').toLowerCase().trim();
  if (role && name) {
    const candidates = joinIndex.byRoleName.get(`${role}|${name.slice(0, 80)}`) ?? [];
    if (candidates.length === 1) return { domRecord: candidates[0], confidence: 'heuristic' };
    if (candidates.length > 1) {
      return { domRecord: candidates[0], confidence: 'heuristic', limitation: `Matched ${candidates.length} DOM records with the same role+name; the first was used.` };
    }
  }
  // 3. No join: honest limitation, never a fabricated selector.
  return { domRecord: null, confidence: null, limitation: 'The AX node could not be reliably mapped to a DOM element (no shared DOM node id, and no unique role+name match).' };
}

/**
 * The element-mapping payload for a finding (Requirement 13 fields).
 * Pure: builds selectors from the record via Phase 3 selector builders.
 */
export function elementMappingFor({ axNode, joinIndex, pageUrl, stepId, ruleId }) {
  const { domRecord, confidence, limitation } = joinAxNodeToDom(axNode, joinIndex);
  if (!domRecord) {
    return {
      element: null,
      mappingStatus: 'unmapped',
      limitation: limitation ?? 'This finding could not be mapped to a specific DOM element.',
      ruleId,
      pageUrl,
      frameRef: axNode?.frameId ?? 'main',
      stepId
    };
  }
  const css = buildCssSelector(domRecord, { duplicateIds: new Set(), siblingCounts: new Map() });
  const xpath = buildXPath(domRecord, { duplicateIds: new Set(), siblingCounts: new Map() });
  return {
    element: {
      elementId: domRecord.elementId,
      domFingerprint: `${domRecord.tagName?.toLowerCase()}#${domRecord.elementId}`,
      tag: String(domRecord.tagName ?? '').toLowerCase(),
      role: String(domRecord.attributes?.role ?? axNode?.role ?? '').toLowerCase() || undefined,
      accessibleName: domRecord._accessibleName ?? domRecord.accessibleName ?? axNode?.name ?? '',
      cssSelector: domRecord.cssSelector || css?.selector || '',
      cssStrategy: css?.strategy,
      xpathSelector: domRecord.xpathSelector || xpath?.selector || '',
      frameRef: domRecord.frameId ?? 'main',
      parentElementId: domRecord.parentElementId ?? null,
      aria: ariaAttributesOf(domRecord),
      rect: domRecord.rect ?? undefined
    },
    mappingStatus: 'mapped',
    confidence,
    ruleId,
    pageUrl,
    frameRef: domRecord.frameId ?? 'main',
    stepId
  };
}

/** ARIA attributes of a DOM record, sensitive values already redacted upstream. */
function ariaAttributesOf(domRecord) {
  const out = {};
  for (const [key, value] of Object.entries(domRecord.attributes ?? {})) {
    if (/^aria-/.test(key)) out[key] = value;
    else if (key === 'role' && String(value ?? '').trim()) out[key] = value;
  }
  return out;
}

/**
 * Deduplication fingerprint for element-linked findings (Requirement 14
 * building block): stable per underlying element + issue category.
 */
export function domElementFingerprint(elementMapping) {
  if (!elementMapping?.element) return 'unmapped';
  const e = elementMapping.element;
  const parts = [
    e.tag,
    e.role ?? '',
    String(e.accessibleName ?? '').slice(0, 60).toLowerCase(),
    e.cssSelector?.slice(0, 160) ?? '',
    e.frameRef ?? 'main'
  ];
  return parts.join('|');
}
