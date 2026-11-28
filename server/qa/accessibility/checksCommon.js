/**
 * Shared helpers for the static a11y checks (Phase 6, Ticket #21672).
 * Pure functions over the Phase 3 DOM element records + Ticket 1 AX tree.
 * All checks normalize detections through a11yFinding (finding.js) so
 * classification/severity finalization (Ticket 5) and dedupe (Ticket 6)
 * can consume a single shape.
 */
import { a11yFinding } from './finding.js';
import { elementMappingFor } from './elementMap.js';
import { sanitizeA11yHtml } from './htmlSanitize.js';

export const INTERACTIVE_TAGS = new Set(['a', 'button', 'input', 'select', 'textarea', 'summary', 'details', 'option', 'area']);
export const INTERACTIVE_ROLES = new Set([
  'button', 'link', 'checkbox', 'radio', 'switch', 'textbox', 'searchbox', 'combobox', 'listbox',
  'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'tab', 'treeitem', 'gridcell', 'slider',
  'spinbutton', 'scrollbar', 'dialog', 'alertdialog', 'menu', 'menubar', 'toolbar', 'tree', 'grid', 'listbox'
]);
const HEADING_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
const LANDMARK_TAGS = { header: 'banner', nav: 'navigation', main: 'main', aside: 'complementary', footer: 'contentinfo', form: 'form', section: 'region' };
export const LANDMARK_ROLES = new Set(['banner', 'navigation', 'main', 'complementary', 'contentinfo', 'search', 'form', 'region']);

/** True when the element is hidden from assistive technology. */
export function isHiddenFromAt(record) {
  if (record.attributes?.['aria-hidden'] === 'true') return true;
  if (record.interactionState?.hidden) return true;
  if (record.visibilityState && record.visibilityState !== 'visible') return true;
  const role = String(record.aria?.role ?? record.attributes?.role ?? '');
  if ((role === 'presentation' || role === 'none') && !INTERACTIVE_ROLES.has(role)) return true;
  return false;
}

/** True when the element is interactive by tag, role, tabindex or pointer cursor. */
export function isInteractiveRecord(record) {
  if (INTERACTIVE_TAGS.has(String(record.tagName))) return true;
  const role = String(record.aria?.role ?? record.attributes?.role ?? '');
  if (INTERACTIVE_ROLES.has(role)) return true;
  if (record.attributes?.tabindex != null) return true;
  if (record.computed?.cursor === 'pointer') return true;
  return false;
}

export function isHeading(record) {
  if (HEADING_TAGS.has(String(record.tagName))) return true;
  const role = String(record.aria?.role ?? record.attributes?.role ?? '');
  return /^heading$|^heading[1-6]$/.test(role) || role === 'heading';
}

export function headingLevel(record) {
  if (HEADING_TAGS.has(String(record.tagName))) return Number(record.tagName[1]);
  const role = String(record.aria?.role ?? record.attributes?.role ?? '');
  const m = role.match(/^heading([1-6])$/);
  if (m) return Number(m[1]);
  const level = record.attributes?.['aria-level'];
  if (level != null && /^[1-6]$/.test(String(level))) return Number(level);
  return null;
}

export function landmarkRoleOf(record) {
  const role = String(record.aria?.role ?? record.attributes?.role ?? '');
  if (LANDMARK_ROLES.has(role)) return role;
  return LANDMARK_TAGS[String(record.tagName)] ?? null;
}

/** Index of <label for="…"> → label record, plus wrapped-label parents. */
export function buildLabelIndex(domRecords = []) {
  const byFor = new Map(); // control id → label record
  const wrapping = new Map(); // control elementId → label record
  const byElementId = new Map(domRecords.map(r => [r.elementId, r]));
  for (const record of domRecords) {
    if (String(record.tagName) === 'label' && record.attributes?.for) {
      byFor.set(String(record.attributes.for), record);
    }
  }
  for (const record of domRecords) {
    if (!INTERACTIVE_TAGS.has(String(record.tagName))) continue;
    if (record.attributes?.id && byFor.has(String(record.attributes.id))) continue;
    let parent = record.parentElementId ? byElementId.get(record.parentElementId) : null;
    let hops = 0;
    while (parent && hops < 3) {
      if (String(parent.tagName) === 'label') { wrapping.set(record.elementId, parent); break; }
      parent = parent.parentElementId ? byElementId.get(parent.parentElementId) : null;
      hops++;
    }
  }
  return { byFor, wrapping, byElementId };
}

/** The label record that names this control, if any (for/id or wrapping). */
export function labelForControl(record, labelIndex) {
  if (record.attributes?.id && labelIndex.byFor.has(String(record.attributes.id))) {
    return labelIndex.byFor.get(String(record.attributes.id));
  }
  return labelIndex.wrapping.get(record.elementId) ?? null;
}

/**
 * Does this control have ANY valid accessible naming mechanism?
 * (accessibleName already folds in aria-label / text / value / alt / title /
 * placeholder; label association is checked here because Phase 3's
 * accessibleName computation does not include <label for> — the same input
 * must never be flagged as unlabeled when it has one.)
 * NOTE: sensitive inputs (password) have accessibleName scrubbed to '' —
 * their naming is judged purely via label/aria mechanisms here.
 */
export function hasValidNaming(record, labelIndex, { allIds }) {
  if (String(record.accessibleName ?? '').trim()) return true;
  if (String(record.attributes?.['aria-label'] ?? '').trim()) return true;
  const labelledby = String(record.attributes?.['aria-labelledby'] ?? '').trim();
  if (labelledby && labelledby.split(/\s+/).every(id => allIds.has(id))) return true;
  if (labelForControl(record, labelIndex)) return true;
  if (String(record.attributes?.title ?? '').trim()) return true;
  // <label> wrapping without for= is handled by labelIndex.wrapping above.
  return false;
}

/** Set of all element ids on the page (for reference validation). */
export function allElementIds(domRecords = []) {
  return new Set(domRecords.map(r => r.attributes?.id).filter(Boolean).map(String));
}

/** Split an id-reference list (aria-labelledby/describedby/controls). */
export function idRefs(record, attributeName) {
  return String(record.attributes?.[attributeName] ?? '').trim().split(/\s+/).filter(Boolean);
}

/** Builds a finding for one DOM record (element mapping via the join index). */
export function makeFinding(record, { rule, title, description, actual, expected, fix, evidence, classification, severity, wcag, joinIndex, pageUrl, stepId, data, axNode }) {
  const syntheticAx = axNode ?? {
    role: String(record.aria?.role ?? record.attributes?.role ?? record.tagName ?? '').toLowerCase(),
    name: String(record.accessibleName ?? ''),
    frameId: 'main'
  };
  const elementMapping = elementMappingFor({ axNode: syntheticAx, joinIndex, pageUrl, stepId, ruleId: rule });
  return a11yFinding({
    rule, title, description, classification, severity, wcag,
    actual, expected, fix,
    evidence: evidence ? sanitizeA11yHtml(evidence) : undefined,
    elementMapping, pageUrl, stepId, data, url: pageUrl
  });
}

/** Standard check-runner result envelope (honest statuses, §8). */
export function checkResult(checkName, findings, { status = 'completed', issues = [] } = {}) {
  return { check: checkName, findings, status, issues };
}
