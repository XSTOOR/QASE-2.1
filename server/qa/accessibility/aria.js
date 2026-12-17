/**
 * ARIA attribute validation (Phase 6, Requirement 7).
 * Invalid values, unsupported roles, missing required attributes, broken
 * references, conflicting states, aria-hidden on interactive elements,
 * ARIA states contradicting actual element state. Native HTML first:
 * never recommends ARIA where native semantics already work.
 */
import { allElementIds, isInteractiveRecord, isHiddenFromAt, makeFinding, checkResult } from './checksCommon.js';

const INVALID_ROLE_RULE = 'aria.invalid_role';
const INVALID_VALUE_RULE = 'aria.invalid_value';
const MISSING_REQUIRED_RULE = 'aria.required_attribute_missing';
const BROKEN_REF_RULE = 'aria.broken_reference';
const HIDDEN_INTERACTIVE_RULE = 'aria.hidden_on_interactive';
const STATE_CONTRADICTION_RULE = 'aria.state_contradicts_element';
const REDUNDANT_ARIA_RULE = 'aria.redundant_with_native';

/** ARIA role → required states/properties (subset covering common widgets). */
const ROLE_REQUIRED = {
  checkbox: ['aria-checked'], switch: ['aria-checked'], radio: ['aria-checked'],
  option: ['aria-selected'], tab: ['aria-selected'], menuitemcheckbox: ['aria-checked'], menuitemradio: ['aria-checked'],
  combobox: ['aria-expanded'], scrollbar: ['aria-valuenow'], slider: ['aria-valuenow'], spinbutton: ['aria-valuenow'],
  dialog: [], alertdialog: []
};

/** ARIA state/property → allowed token values (subset with enums). */
const ENUM_VALUES = {
  'aria-checked': ['true', 'false', 'mixed'],
  'aria-selected': ['true', 'false'],
  'aria-expanded': ['true', 'false'],
  'aria-pressed': ['true', 'false', 'mixed'],
  'aria-invalid': ['true', 'false', 'grammar', 'spelling'],
  'aria-disabled': ['true', 'false'],
  'aria-required': ['true', 'false'],
  'aria-hidden': ['true', 'false'],
  'aria-haspopup': ['false', 'true', 'menu', 'listbox', 'tree', 'grid', 'dialog'],
  'aria-live': ['off', 'polite', 'assertive'],
  'aria-autocomplete': ['none', 'inline', 'list', 'both'],
  'aria-busy': ['true', 'false'],
  'aria-modal': ['true', 'false'],
  'aria-atomic': ['true', 'false'],
  'aria-sort': ['none', 'ascending', 'descending', 'other'],
  'aria-level': [], 'aria-valuemin': [], 'aria-valuemax': [], 'aria-valuenow': [], 'aria-valuetext': [],
  'aria-posinset': [], 'aria-setsize': [], 'aria-colspan': [], 'aria-rowspan': []
};

/** Valid non-landmark ARIA roles (kept in sync with landmarks.js coverage). */
const VALID_ROLES = new Set([
  'alert', 'alertdialog', 'application', 'article', 'banner', 'blockquote', 'button', 'caption',
  'cell', 'checkbox', 'code', 'columnheader', 'combobox', 'complementary', 'contentinfo', 'definition',
  'deletion', 'dialog', 'directory', 'document', 'emphasis', 'feed', 'figure', 'form', 'generic',
  'grid', 'gridcell', 'group', 'heading', 'img', 'insertion', 'link', 'list', 'listbox', 'listitem',
  'log', 'main', 'mark', 'marquee', 'math', 'menu', 'menubar', 'menuitem', 'menuitemcheckbox',
  'menuitemradio', 'meter', 'navigation', 'none', 'note', 'option', 'paragraph', 'presentation',
  'progressbar', 'radio', 'radiogroup', 'region', 'row', 'rowgroup', 'rowheader', 'scrollbar',
  'search', 'searchbox', 'separator', 'slider', 'spinbutton', 'status', 'strong', 'subscript',
  'superscript', 'switch', 'tab', 'table', 'tablist', 'tabpanel', 'term', 'textbox', 'time', 'timer',
  'toolbar', 'tooltip', 'tree', 'treegrid', 'treeitem'
]);

/** Native tags whose semantics make some ARIA attributes redundant (native-first rule).
 * NOTE: aria-pressed on <button> is deliberately NOT listed — native toggle
 * buttons legitimately use it. */
const NATIVE_REDUNDANT = {
  select: { 'aria-expanded': 'native <select> announces expansion itself' },
  option: { 'aria-selected': 'native <option> manages selected state' },
  checkbox: { 'aria-checked': 'native checkbox manages checked state' },
  radio: { 'aria-checked': 'native radio manages checked state' },
  details: { 'aria-expanded': 'native <details> announces expanded state' },
  input: { 'aria-required': 'the required attribute covers this' },
  textarea: { 'aria-required': 'the required attribute covers this' }
};

export function checkAria(domRecords, { joinIndex, pageUrl, stepId } = {}) {
  const findings = [];
  const allIds = allElementIds(domRecords);

  for (const record of domRecords) {
    const attrs = record.attributes ?? {};
    const tag = String(record.tagName);
    const role = String(attrs.role ?? record.aria?.role ?? '');

    // --- aria-hidden on interactive elements ---
    if (attrs['aria-hidden'] === 'true' && isInteractiveRecord(record) && !record.interactionState?.disabled) {
      findings.push(makeFinding(record, {
        rule: HIDDEN_INTERACTIVE_RULE,
        title: 'aria-hidden="true" on an interactive element',
        description: `An interactive ${role || tag} is marked aria-hidden while remaining focusable/operable: keyboard users can tab to an element that is invisible to assistive technology, producing "silent" focus jumps.`,
        actual: 'Interactive element hidden from assistive technology.',
        expected: 'Interactive elements are either perceivable or actually disabled/removed from the tab order.',
        fix: 'Remove aria-hidden, or make the element truly inert (disabled, tabindex="-1", or removed from the DOM).',
        evidence: `<${tag} aria-hidden="true"${role ? ` role="${role}"` : ''}>`,
        classification: 'verified_violation',
        severity: 'high',
        joinIndex, pageUrl, stepId
      }));
    }

    // --- Invalid role names ---
    if (role && !VALID_ROLES.has(role)) {
      findings.push(makeFinding(record, {
        rule: INVALID_ROLE_RULE,
        title: `role="${role}" is not a valid ARIA role`,
        description: `"${role}" is not in the ARIA specification; the element gets no ARIA semantics and assistive technology falls back to native tag semantics.`,
        actual: `role="${role}" is unknown.`,
        expected: 'Only specification-defined roles are used.',
        fix: `Remove the role or use a valid one${tag === 'button' || tag === 'a' ? ' (the native <' + tag + '> semantics may already suffice)' : ''}.`,
        evidence: `<${tag} role="${role}">`,
        classification: 'verified_violation',
        severity: 'medium',
        joinIndex, pageUrl, stepId,
        data: { role }
      }));
    }

    // --- Required attributes for the role ---
    if (role && ROLE_REQUIRED[role]) {
      for (const requiredAttr of ROLE_REQUIRED[role]) {
        if (attrs[requiredAttr] == null) {
          findings.push(makeFinding(record, {
            rule: MISSING_REQUIRED_RULE,
            title: `role="${role}" is missing ${requiredAttr}`,
            description: `The ${role} role requires ${requiredAttr} to convey its state; without it assistive technology cannot announce the current value.`,
            actual: `${requiredAttr} absent on a ${role}.`,
            expected: `role="${role}" elements carry ${requiredAttr}.`,
            fix: `Add ${requiredAttr} reflecting the actual state.`,
            evidence: `<${tag} role="${role}">`,
            classification: 'verified_violation',
            severity: 'medium',
            joinIndex, pageUrl, stepId,
            data: { role, requiredAttr }
          }));
        }
      }
    }

    // --- Attribute values (enum + id references + booleans) ---
    for (const [attr, value] of Object.entries(attrs)) {
      if (!attr.startsWith('aria-')) continue;
      if (!isKnownAriaAttr(attr)) continue;
      const strValue = String(value ?? '').trim();

      // Enum validation.
      if (ENUM_VALUES[attr]?.length && strValue && !ENUM_VALUES[attr].includes(strValue.toLowerCase())) {
        findings.push(makeFinding(record, {
          rule: INVALID_VALUE_RULE,
          title: `${attr}="${strValue}" is not a valid value`,
          description: `${attr} only accepts ${ENUM_VALUES[attr].join(', ')}. "${strValue}" is ignored or breaks the announcement.`,
          actual: `${attr}="${strValue}".`,
          expected: `${attr} is one of: ${ENUM_VALUES[attr].join(', ')}.`,
          fix: `Set ${attr} to a valid token.`,
          evidence: `<${tag} ${attr}="${strValue}">`,
          classification: 'verified_violation',
          severity: 'medium',
          joinIndex, pageUrl, stepId,
          data: { attr, value: strValue }
        }));
      }

      // ID-reference validation.
      if (REF_ARIA_ATTRS.has(attr) && strValue) {
        for (const ref of strValue.split(/\s+/).filter(Boolean)) {
          if (!allIds.has(ref)) {
            findings.push(makeFinding(record, {
              rule: BROKEN_REF_RULE,
              title: `${attr} references missing element "${ref}"`,
              description: `${attr}="${ref}" does not resolve; the referenced semantics are never applied.`,
              actual: `Reference "${ref}" unresolved.`,
              expected: `${attr} references existing elements.`,
              fix: 'Fix or remove the reference.',
              evidence: `<${tag} ${attr}="${ref}">`,
              classification: 'verified_violation',
              severity: 'medium',
              joinIndex, pageUrl, stepId,
              data: { attr, ref }
            }));
          }
        }
      }
    }

    // --- State contradictions with the actual element ---
    pushStateContradictions(findings, record, { joinIndex, pageUrl, stepId });

    // --- Redundant ARIA where native HTML suffices ---
    const redundant = NATIVE_REDUNDANT[tag];
    if (redundant) {
      for (const [attr, note] of Object.entries(redundant)) {
        if (attrs[attr] != null && !(role && ROLE_REQUIRED[role]?.includes(attr))) {
          findings.push(makeFinding(record, {
            rule: REDUNDANT_ARIA_RULE,
            title: `${attr} is redundant on native <${tag}>`,
            description: `${note}. Duplicating it via ARIA creates two sources of truth that can drift apart.`,
            actual: `${attr}="${attrs[attr]}" on a native ${tag}.`,
            expected: 'Native semantics are used; ARIA only fills actual gaps.',
            fix: `Remove ${attr} unless the native state is genuinely overridden.`,
            evidence: `<${tag} ${attr}="${attrs[attr]}">`,
            classification: 'informational',
            severity: 'low',
            joinIndex, pageUrl, stepId
          }));
        }
      }
    }
  }

  return checkResult('aria', findings);
}

/** ARIA state vs real element state (uses Phase 3 interactionState). */
function pushStateContradictions(findings, record, ctx) {
  const attrs = record.attributes ?? {};
  const state = record.interactionState ?? {};
  const contradictions = [];

  if (attrs['aria-checked'] === 'true' && state.checked === false) contradictions.push(['aria-checked', 'true', 'unchecked']);
  if (attrs['aria-checked'] === 'false' && state.checked === true) contradictions.push(['aria-checked', 'false', 'checked']);
  if (attrs['aria-selected'] === 'true' && state.selected === false) contradictions.push(['aria-selected', 'true', 'unselected']);
  if (attrs['aria-disabled'] === 'false' && state.disabled === true) contradictions.push(['aria-disabled', 'false', 'disabled']);
  if (attrs['aria-disabled'] === 'true' && state.disabled === false) contradictions.push(['aria-disabled', 'true', 'enabled']);
  if (attrs['aria-readonly'] === 'false' && state.readonly === true) contradictions.push(['aria-readonly', 'false', 'readonly']);
  if (attrs['aria-required'] === 'false' && state.required === true) contradictions.push(['aria-required', 'false', 'required']);

  for (const [attr, declared, actual] of contradictions) {
    findings.push(makeFinding(record, {
      rule: STATE_CONTRADICTION_RULE,
      title: `${attr}="${declared}" contradicts the element's actual state (${actual})`,
      description: `The ARIA state says ${declared} but the element is actually ${actual}. Screen-reader users act on wrong information.`,
      actual: `${attr}="${declared}", element is ${actual}.`,
      expected: 'ARIA states reflect the real element state.',
      fix: `Set ${attr} to match the element state, or drive it from the real state.`,
      evidence: `<${record.tagName} ${attr}="${declared}">`,
      classification: 'verified_violation',
      severity: 'medium',
      ...ctx,
      data: { attr, declared, actual }
    }));
  }
}

const REF_ARIA_ATTRS = new Set(['aria-labelledby', 'aria-describedby', 'aria-controls', 'aria-errormessage', 'aria-owns', 'aria-details', 'aria-flowto', 'aria-activedescendant']);
const KNOWN_ARIA_ATTRS = new Set([
  ...Object.keys(ENUM_VALUES), ...REF_ARIA_ATTRS,
  'aria-label', 'aria-placeholder', 'aria-roledescription', 'aria-description', 'aria-valuemin',
  'aria-valuemax', 'aria-valuenow', 'aria-valuetext', 'aria-level', 'aria-posinset', 'aria-setsize',
  'aria-colindex', 'aria-rowindex', 'aria-colcount', 'aria-rowcount', 'aria-colspan', 'aria-rowspan',
  'aria-multiselectable', 'aria-orientation', 'aria-relevant', 'aria-dropeffect', 'aria-grabbed',
  'aria-keyshortcuts', 'aria-braillelabel', 'aria-brailleroledescription', 'aria-rowtext',
  'aria-current', 'aria-details'
]);

function isKnownAriaAttr(attr) {
  return KNOWN_ARIA_ATTRS.has(attr);
}
