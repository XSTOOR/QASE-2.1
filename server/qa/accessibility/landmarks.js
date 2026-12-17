/**
 * Landmark & page structure validation (Phase 6, Requirement 6).
 * Checks banner/main/navigation/complementary/contentinfo/search/form/region.
 * Accounts for page type — does NOT demand every landmark on every page.
 */
import { isHiddenFromAt, landmarkRoleOf, makeFinding, checkResult, LANDMARK_ROLES } from './checksCommon.js';

const NO_MAIN_RULE = 'landmarks.no_main';
const DUPLICATE_MAIN_RULE = 'landmarks.duplicate_main';
const DUPLICATE_NAV_RULE = 'landmarks.duplicate_ambiguous_nav';
const INVALID_ROLE_RULE = 'landmarks.invalid_role';
const NESTED_LANDMARK_RULE = 'landmarks.incorrectly_nested';

const KNOWN_ROLES = LANDMARK_ROLES;

/** Explicit labeling only: aria-label / resolvable aria-labelledby / title.
 * Content-derived accessible names do not disambiguate landmarks. */
function landmarkLabel(record) {
  const attrs = record.attributes ?? {};
  if (String(attrs['aria-label'] ?? '').trim()) return true;
  if (String(attrs.title ?? '').trim()) return true;
  return false; // labelledby resolution happens in names.js; here it is not the distinguishing case
}

export function checkLandmarks(domRecords, { joinIndex, pageUrl, stepId } = {}) {
  const findings = [];
  const byId = new Map(domRecords.map(r => [r.elementId, r]));
  const landmarks = [];
  for (const record of domRecords) {
    const role = landmarkRoleOf(record);
    if (!role) continue;
    if (isHiddenFromAt(record)) continue;
    landmarks.push({ record, role });
  }

  // --- Missing main landmark (only on pages that plausibly need one) ---
  const mains = landmarks.filter(l => l.role === 'main');
  if (mains.length === 0 && domRecords.length > 25) {
    findings.push(makeFinding(domRecords[0], {
      rule: NO_MAIN_RULE,
      title: 'Page has no main landmark',
      description: 'No <main> element or role="main" was found on a content-rich page. Screen-reader users cannot jump directly to the primary content and must tab through banner/navigation first.',
      actual: 'No main landmark present.',
      expected: 'Primary content is wrapped in a main landmark.',
      fix: 'Wrap the primary content in <main> (or role="main"), and skip-link to it.',
      evidence: `<body> (${domRecords.length} elements, no main)`,
      classification: 'potential_violation',
      severity: 'medium',
      joinIndex, pageUrl, stepId
    }));
  }

  // --- Duplicate main landmarks ---
  if (mains.length > 1) {
    for (const { record } of mains.slice(1)) {
      findings.push(makeFinding(record, {
        rule: DUPLICATE_MAIN_RULE,
        title: 'Multiple main landmarks on one page',
        description: `${mains.length} main landmarks exist; assistive technology expects exactly one main per page (per context), so navigation to primary content becomes ambiguous.`,
        actual: `${mains.length} main landmarks.`,
        expected: 'Exactly one main landmark per page.',
        fix: 'Keep one <main>; mark the other regions with a different landmark or plain section.',
        evidence: `<${record.tagName}${record.attributes?.role ? ` role="${record.attributes.role}"` : ''}>`,
        classification: 'verified_violation',
        severity: 'medium',
        joinIndex, pageUrl, stepId,
        data: { count: mains.length }
      }));
    }
  }

  // --- Duplicate, unlabeled navigation landmarks ---
  // A landmark's accessible NAME must come from aria-label/aria-labelledby/
  // title — content text is NOT a distinguishing label for landmarks, so a
  // name derived purely from content does not disambiguate.
  const navs = landmarks.filter(l => l.role === 'navigation');
  if (navs.length > 1) {
    const explicitlyLabeled = ({ record }) => landmarkLabel(record);
    if (navs.filter(explicitlyLabeled).length < navs.length) {
      for (const { record } of navs) {
        if (landmarkLabel(record)) continue;
        findings.push(makeFinding(record, {
          rule: DUPLICATE_NAV_RULE,
          title: `One of ${navs.length} navigation landmarks is unlabeled`,
          description: `The page has ${navs.length} navigation landmarks but not all are labeled, so users cannot tell them apart when navigating by landmark.`,
          actual: `${navs.length} navs, ${navs.length - navs.filter(explicitlyLabeled).length} unlabeled.`,
          expected: 'Multiple landmarks of the same type are distinguishably labeled.',
          fix: 'Add aria-label (e.g. aria-label="Main navigation" / "Footer navigation") to each nav.',
          evidence: `<${record.tagName}${record.attributes?.role ? ` role="${record.attributes.role}"` : ''}>`,
          classification: 'best_practice',
          severity: 'low',
          joinIndex, pageUrl, stepId,
          data: { count: navs.length }
        }));
      }
    }
  }

  // --- Invalid landmark roles (typos / invented roles) ---
  for (const record of domRecords) {
    const role = String(record.attributes?.role ?? record.aria?.role ?? '');
    if (!role) continue;
    if (KNOWN_ROLES.has(role)) continue;
    if (NONLANDMARK_ROLES.has(role)) continue; // valid non-landmark role — aria.js handles semantics
    if (TYPO_LANDMARK_ROLES.has(role)) {
      findings.push(makeFinding(record, {
        rule: INVALID_ROLE_RULE,
        title: `role="${role}" is not a valid ARIA landmark role`,
        description: `"${role}" looks like an intended landmark role but is not a valid ARIA role; the element gets no landmark semantics.`,
        actual: `role="${role}" has no effect.`,
        expected: 'Landmark roles come from the ARIA specification.',
        fix: `Use the correct role${TYPO_LANDMARK_ROLES.get(role) ? ` (e.g. "${TYPO_LANDMARK_ROLES.get(role)}")` : ''} or the equivalent HTML element.`,
        evidence: `<${record.tagName} role="${role}">`,
        classification: 'verified_violation',
        severity: 'low',
        joinIndex, pageUrl, stepId,
        data: { role }
      }));
    }
  }

  // --- Landmarks nested inside non-content landmarks ---
  for (const { record, role } of landmarks) {
    if (role === 'banner' || role === 'contentinfo') {
      let parent = record.parentElementId ? byId.get(record.parentElementId) : null;
      while (parent) {
        const parentRole = landmarkRoleOf(parent);
        if (parentRole && parentRole !== 'main' && parentRole !== 'region') {
          findings.push(makeFinding(record, {
            rule: NESTED_LANDMARK_RULE,
            title: `${role} landmark nested inside ${parentRole}`,
            description: `A ${role} landmark is nested inside a ${parentRole} landmark. Banner and contentinfo landmarks are expected at the top level of the page structure.`,
            actual: `${role} inside ${parentRole}.`,
            expected: 'Banner/contentinfo landmarks are not nested in other landmarks.',
            fix: 'Move the landmark to the top level of the page structure.',
            evidence: `<${parent.tagName} role="${parentRole}"> … <${record.tagName} role="${role}">`,
            classification: 'best_practice',
            severity: 'low',
            joinIndex, pageUrl, stepId,
            data: { role, parentRole }
          }));
          break;
        }
        parent = parent.parentElementId ? byId.get(parent.parentElementId) : null;
      }
    }
  }

  return checkResult('landmarks', findings);
}

const TYPO_LANDMARK_ROLES = new Map([
  ['navigaton', 'navigation'], ['banner-header', 'banner'], ['main-content', 'main'],
  ['header', 'banner'], ['footer', 'contentinfo'], ['sidebar', 'complementary'],
  ['menu-bar', 'menubar'], ['content-info', 'contentinfo'], ['searchbar', 'search']
]);
const NONLANDMARK_ROLES = new Set([
  'button', 'link', 'checkbox', 'radio', 'textbox', 'combobox', 'listbox', 'option', 'menuitem',
  'menu', 'menubar', 'toolbar', 'tab', 'tablist', 'tabpanel', 'dialog', 'alertdialog', 'alert',
  'status', 'log', 'marquee', 'timer', 'grid', 'tree', 'treegrid', 'list', 'table', 'row', 'rowgroup',
  'columnheader', 'rowheader', 'cell', 'presentation', 'none', 'switch', 'slider', 'spinbutton',
  'progressbar', 'heading', 'img', 'figure', 'note', 'article', 'group', 'tooltip', 'separator',
  'scrollbar', 'feed', 'application', 'document', 'generic', 'paragraph', 'blockquote', 'time',
  'code', 'strong', 'emphasis', 'subscript', 'superscript', 'term', 'definition', 'listitem',
  'caption', 'directory', 'math', 'meter', 'deletion', 'insertion', 'emphasis', 'mark',
  'associationlist', 'associationlistitemkey', 'associationlistitemvalue'
]);
