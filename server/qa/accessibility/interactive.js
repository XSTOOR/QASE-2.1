/**
 * Interactive element accessibility (Phase 6, Requirement 10).
 * Interactive components without accessible roles/names, non-semantic
 * elements as controls, incorrect disabled-state announcements, state
 * announcements that do not match behavior.
 */
import {
  isInteractiveRecord, isHiddenFromAt, INTERACTIVE_ROLES, makeFinding, checkResult
} from './checksCommon.js';

const NO_ROLE_RULE = 'interactive.no_accessible_role';
const NONSEMANTIC_CONTROL_RULE = 'interactive.nonsemantic_control';
const DISABLED_ANNOUNCEMENT_RULE = 'interactive.disabled_not_announced';
const STATE_MISMATCH_RULE = 'interactive.state_announcement_mismatch';

const NONSEMANTIC_TAGS = new Set(['div', 'span', 'li', 'p', 'td', 'th', 'figure', 'img']);
/** Elements that are truly non-interactive and must not be flagged. */
const CONTAINER_ROLES = new Set(['list', 'group', 'region', 'article', 'banner', 'contentinfo', 'main', 'navigation', 'complementary', 'form', 'search', 'toolbar', 'tablist', 'grid', 'tree', 'radiogroup', 'menubar']);

export function checkInteractive(domRecords, { joinIndex, pageUrl, stepId } = {}) {
  const findings = [];

  for (const record of domRecords) {
    if (isHiddenFromAt(record)) continue;
    const tag = String(record.tagName);
    const role = String(record.aria?.role ?? record.attributes?.role ?? '');
    const isNativeInteractive = ['a', 'button', 'input', 'select', 'textarea', 'summary', 'details', 'option'].includes(tag);
    const isCustomInteractive = isInteractiveRecord(record) && !isNativeInteractive;

    // --- Clickable non-semantic elements with no role ---
    if (NONSEMANTIC_TAGS.has(tag) && !role && record.computed?.cursor === 'pointer' && record.interactionState?.visible) {
      findings.push(makeFinding(record, {
        rule: NONSEMANTIC_CONTROL_RULE,
        title: `Clickable <${tag}> exposes no accessible role`,
        description: `A <${tag}> with pointer styling looks interactive to sighted mouse users but announces nothing to assistive technology (no role, no name, no keyboard behavior implied).`,
        actual: `Pointer-cursor ${tag} without role/name.`,
        expected: 'Interactive controls expose a role and a name, and are keyboard-operable.',
        fix: 'Use a native <button>/<a>, or add role="button" + tabindex="0" + keyboard handlers + an accessible name.',
        evidence: `<${tag} style="cursor:pointer">…`,
        classification: 'potential_violation',
        severity: 'high',
        joinIndex, pageUrl, stepId,
        data: { tag }
      }));
    }

    // --- Custom interactive elements with an invalid/missing role ---
    if (isCustomInteractive && role && !INTERACTIVE_ROLES.has(role) && !CONTAINER_ROLES.has(role)) {
      findings.push(makeFinding(record, {
        rule: NO_ROLE_RULE,
        title: `Interactive component uses role="${role}" which is not a widget role`,
        description: `The element is focusable/interactive but its role "${role}" does not expose widget semantics; assistive technology users cannot operate it predictably.`,
        actual: `Interactive element with role "${role}".`,
        expected: 'Interactive components use widget roles (button, checkbox, tab, …).',
        fix: `Use an appropriate widget role or a native element.`,
        evidence: `<${tag} role="${role}"${record.attributes?.tabindex != null ? ' tabindex="…"' : ''}>`,
        classification: 'potential_violation',
        severity: 'medium',
        joinIndex, pageUrl, stepId,
        data: { role }
      }));
    }

    // --- Visually disabled controls that are still enabled (or vice versa) ---
    if (isNativeInteractive || (isCustomInteractive && INTERACTIVE_ROLES.has(role))) {
      const looksDisabled = /\b(disabled|inactive|off)\b/i.test(String(record.attributes?.class ?? '') + String(record.attributes?.aria?.label ?? ''));
      const ariaDisabled = record.attributes?.['aria-disabled'] === 'true';
      const nativeDisabled = record.interactionState?.disabled === true;
      if (looksDisabled && !ariaDisabled && !nativeDisabled) {
        findings.push(makeFinding(record, {
          rule: DISABLED_ANNOUNCEMENT_RULE,
          title: 'Control looks disabled but is announced as enabled',
          description: 'The control carries a "disabled" visual style but no disabled attribute/aria-disabled, so screen-reader users are told it is active and may attempt to use it.',
          actual: 'Visual disabled state, programmatic enabled state.',
          expected: 'Disabled appearance matches the announced state.',
          fix: 'Add the disabled attribute or aria-disabled="true" when the control is disabled, and remove the styling when it is not.',
          evidence: `<${tag} class="${clip(record.attributes?.class)}">`,
          classification: 'potential_violation',
          severity: 'medium',
          joinIndex, pageUrl, stepId
        }));
      }
    }

    // --- Expansion state announced but no controlled region exists ---
    const controls = record.attributes?.['aria-controls'];
    if (record.attributes?.['aria-expanded'] != null && controls == null && ['button', 'combobox', 'tab'].includes(role || tag)) {
      findings.push(makeFinding(record, {
        rule: STATE_MISMATCH_RULE,
        title: 'Expanded state announced without a controlled region',
        description: `${role || tag} announces aria-expanded but has no aria-controls, so users learn something expands but cannot identify what. Not always an error (some patterns rely on DOM order), reported as a recommendation.`,
        actual: 'aria-expanded present, aria-controls absent.',
        expected: 'Expanded state identifies what it controls.',
        fix: 'Add aria-controls pointing at the expanded region (or ignore if the pattern is DOM-order based).',
        evidence: `<${tag} role="${role}" aria-expanded="${record.attributes['aria-expanded']}">`,
        classification: 'best_practice',
        severity: 'low',
        joinIndex, pageUrl, stepId
      }));
    }
  }

  return checkResult('interactive', findings);
}

const clip = s => String(s ?? '').slice(0, 40);
