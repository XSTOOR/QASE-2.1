/**
 * Accessible name & description validation (Phase 6, Requirement 2).
 * Buttons, links, inputs, images-as-controls, custom interactive components.
 * Decorative, correctly hidden elements are never flagged.
 */
import {
  isInteractiveRecord, isHiddenFromAt, hasValidNaming, allElementIds,
  idRefs, buildLabelIndex, makeFinding, checkResult
} from './checksCommon.js';

const NAMELESS_INTERACTIVE_RULE = 'names.interactive_unnamed';
const BROKEN_LABELLEDBY_RULE = 'names.aria_labelledby_broken';
const BROKEN_DESCRIBEDBY_RULE = 'names.aria_describedby_broken';
const AMBIGUOUS_DUPLICATE_RULE = 'names.duplicate_ambiguous';

const NONSEMANTIC_TAGS = new Set(['div', 'span', 'li', 'p', 'td', 'figure']);
const CONTROL_TAGS = new Set(['button', 'a', 'input', 'select', 'textarea', 'summary']);

export function checkNames(domRecords, { joinIndex, pageUrl, stepId } = {}) {
  const labelIndex = buildLabelIndex(domRecords);
  const allIds = allElementIds(domRecords);
  const findings = [];

  for (const record of domRecords) {
    if (isHiddenFromAt(record)) continue;
    const tag = String(record.tagName);

    // --- Interactive elements without accessible names ---
    const isControl = CONTROL_TAGS.has(tag) || isInteractiveRecord(record);
    if (isControl && !hasValidNaming(record, labelIndex, { allIds })) {
      const role = String(record.aria?.role ?? record.attributes?.role ?? tag);
      const nonSemantic = NONSEMANTIC_TAGS.has(tag) && !record.aria?.role;
      findings.push(makeFinding(record, {
        rule: NAMELESS_INTERACTIVE_RULE,
        title: nonSemantic
          ? `Interactive ${tag} has no accessible name and no semantic role`
          : `${cap(role)} has no accessible name`,
        description: nonSemantic
          ? `A <${tag}> is used as an interactive control but exposes no accessible role or name. Screen-reader users cannot identify or operate it.`
          : `An interactive ${role} exposes no accessible name (no text content, aria-label, aria-labelledby, associated label or title). Screen-reader users hear only its role.`,
        actual: `The ${role} is announced without a name.`,
        expected: 'Every interactive control announces a name that describes its purpose.',
        fix: nonSemantic
          ? `Use a native <button> or <a>, or add role="button" and an accessible name (text content, aria-label or aria-labelledby).`
          : 'Add a text label, aria-label, aria-labelledby reference, or an associated <label> element.',
        evidence: snippet(record),
        classification: 'potential_violation',
        severity: record.state?.disabled ? 'low' : 'high',
        joinIndex, pageUrl, stepId,
        data: { role, tag }
      }));
    }

    // --- Broken aria-labelledby references ---
    for (const ref of idRefs(record, 'aria-labelledby')) {
      if (!allIds.has(ref)) {
        findings.push(makeFinding(record, {
          rule: BROKEN_LABELLEDBY_RULE,
          title: 'aria-labelledby references a missing element',
          description: `aria-labelledby="${ref}" points to an element that does not exist on the page, so the accessible name computation falls back (or is empty).`,
          actual: `Reference "${ref}" does not resolve.`,
          expected: 'aria-labelledby references must resolve to existing elements.',
          fix: 'Fix the id, or label the element directly.',
          evidence: snippet(record),
          classification: 'verified_violation',
          severity: 'medium',
          joinIndex, pageUrl, stepId,
          data: { missingRef: ref }
        }));
      }
    }

    // --- Broken aria-describedby references ---
    for (const ref of idRefs(record, 'aria-describedby')) {
      if (!allIds.has(ref)) {
        findings.push(makeFinding(record, {
          rule: BROKEN_DESCRIBEDBY_RULE,
          title: 'aria-describedby references a missing element',
          description: `aria-describedby="${ref}" points to an element that does not exist, so the description is never announced.`,
          actual: `Reference "${ref}" does not resolve.`,
          expected: 'aria-describedby references must resolve to existing elements.',
          fix: 'Fix the id or remove the attribute.',
          evidence: snippet(record),
          classification: 'verified_violation',
          severity: 'low',
          joinIndex, pageUrl, stepId,
          data: { missingRef: ref }
        }));
      }
    }
  }

  // --- Duplicate accessible names on controls with different actions ---
  const byName = new Map();
  for (const record of domRecords) {
    if (isHiddenFromAt(record)) continue;
    if (!isInteractiveRecord(record)) continue;
    const name = String(record.accessibleName ?? '').trim().toLowerCase();
    if (!name) continue;
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push(record);
  }
  for (const [name, group] of byName) {
    if (group.length < 2) continue;
    // Ambiguity heuristic: same name but different hrefs/actions or different roles.
    const hrefs = new Set(group.map(r => r.href ?? r.attributes?.type ?? r.aria?.role ?? r.tagName));
    if (hrefs.size === 1) continue;
    for (const record of group) {
      findings.push(makeFinding(record, {
        rule: AMBIGUOUS_DUPLICATE_RULE,
        title: `Duplicate accessible name "${name}" on controls with different actions`,
        description: `${group.length} interactive elements share the accessible name "${name}" but perform different actions, which makes them ambiguous for screen-reader users navigating by name.`,
        actual: `${group.length} controls named "${name}" with differing targets.`,
        expected: 'Controls with different actions should have distinguishable accessible names.',
        fix: 'Give each control a distinct accessible name (contextual suffix, aria-label or visible text).',
        evidence: snippet(record),
        classification: 'best_practice',
        severity: 'low',
        joinIndex, pageUrl, stepId,
        data: { sharedName: name, count: group.length }
      }));
    }
  }

  return checkResult('names', findings);
}

const snippet = record => `<${record.tagName}${record.attributes?.id ? ` id="${record.attributes.id}"` : ''}>${String(record.text ?? '').slice(0, 80)}`;
const cap = s => String(s).charAt(0).toUpperCase() + String(s).slice(1);
