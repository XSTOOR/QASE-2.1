/**
 * Form field & label validation (Phase 6, Requirement 4).
 * Inputs, selects, textareas, checkboxes, radios, dropdowns — label
 * association via <label for>, wrapping labels, aria-label/labelledby.
 * A field is NEVER flagged when another valid naming mechanism exists.
 */
import {
  isHiddenFromAt, hasValidNaming, allElementIds, idRefs, buildLabelIndex,
  makeFinding, checkResult
} from './checksCommon.js';

const UNLABELED_FIELD_RULE = 'forms.field_unlabeled';
const BROKEN_FOR_RULE = 'forms.label_for_broken';
const UNASSOCIATED_LABEL_RULE = 'forms.label_unassociated';
const REQUIRED_MISSING_RULE = 'forms.required_not_indicated';
const ERROR_NOT_ASSOCIATED_RULE = 'forms.error_not_associated';

const FORM_CONTROL_TAGS = new Set(['input', 'select', 'textarea']);
/** Inputs whose label is the visible custom thing (checkbox/radio) or that are not text fields. */
const NON_TEXT_INPUTS = new Set(['checkbox', 'radio', 'button', 'submit', 'reset', 'image', 'hidden']);

export function checkForms(domRecords, { joinIndex, pageUrl, stepId } = {}) {
  const findings = [];
  const labelIndex = buildLabelIndex(domRecords);
  const allIds = allElementIds(domRecords);
  const byId = new Map(domRecords.map(r => [r.elementId, r]));

  // --- Unlabeled form controls ---
  for (const record of domRecords) {
    const tag = String(record.tagName);
    if (!FORM_CONTROL_TAGS.has(tag)) continue;
    if (NON_TEXT_INPUTS.has(String(record.inputType ?? '')) && tag === 'input' && !['checkbox', 'radio'].includes(String(record.inputType))) continue;
    if (isHiddenFromAt(record)) continue;
    if (record.interactionState?.hidden) continue;
    if (hasValidNaming(record, labelIndex, { allIds })) continue;

    const inputType = String(record.inputType ?? tag);
    findings.push(makeFinding(record, {
      rule: UNLABELED_FIELD_RULE,
      title: `${cap(inputType)} field has no associated label`,
      description: tag === 'select'
        ? 'The dropdown exposes no accessible name — screen-reader users hear only "combobox" with no context.'
        : `The ${inputType} field has no <label for>, wrapping <label>, aria-label, aria-labelledby or title, so screen-reader users do not know what to enter.`,
      actual: `${inputType} field announced without a name.`,
      expected: 'Every form field announces its purpose via an associated label or ARIA naming.',
      fix: 'Associate a <label for="id">, wrap the field in a <label>, or supply aria-label / aria-labelledby.',
      evidence: fieldSnippet(record),
      classification: 'potential_violation',
      severity: inputType === 'password' ? 'medium' : 'high',
      joinIndex, pageUrl, stepId,
      data: { inputType }
    }));
  }

  // --- Labels pointing at nonexistent elements / controls of wrong type ---
  for (const record of domRecords) {
    if (String(record.tagName) !== 'label') continue;
    const forId = record.attributes?.for;
    if (!forId) continue;
    const target = domRecords.find(r => r.attributes?.id === String(forId));
    if (!target) {
      findings.push(makeFinding(record, {
        rule: BROKEN_FOR_RULE,
        title: `Label's for="${forId}" points to a missing element`,
        description: `The <label for="${forId}"> does not match any element on the page, so it names nothing.`,
        actual: `No element with id="${forId}".`,
        expected: 'Label for-attributes reference existing form controls.',
        fix: 'Fix the id or remove the label.',
        evidence: fieldSnippet(record),
        classification: 'verified_violation',
        severity: 'low',
        joinIndex, pageUrl, stepId,
        data: { forId }
      }));
    } else if (!FORM_CONTROL_TAGS.has(String(target.tagName)) && !String(target.attributes?.role ?? '').match(/textbox|searchbox|combobox|checkbox|radio|spinbutton|slider|option|switch/)) {
      findings.push(makeFinding(record, {
        rule: BROKEN_FOR_RULE,
        title: `Label's for="${forId}" points to a non-form element`,
        description: `The <label for="${forId}"> points at a <${target.tagName}>, which is not a form control; the association is ignored.`,
        actual: `Label target is a <${target.tagName}>.`,
        expected: 'Labels associate with form controls.',
        fix: 'Point the label at the intended input/select/textarea, or use aria-labelledby on the control.',
        evidence: fieldSnippet(record),
        classification: 'verified_violation',
        severity: 'low',
        joinIndex, pageUrl, stepId,
        data: { forId }
      }));
    }
  }

  // --- Visible labels not associated with any control (orphan text) ---
  const associatedControlIds = new Set();
  for (const record of domRecords) {
    if (String(record.tagName) !== 'label') continue;
    if (record.attributes?.for) {
      associatedControlIds.add(`for:${record.attributes.for}`);
    }
    for (const child of record.childElementIds ?? []) {
      const childRecord = byId.get(child);
      if (childRecord && FORM_CONTROL_TAGS.has(String(childRecord.tagName))) {
        associatedControlIds.add(`wrap:${record.elementId}`);
      }
    }
  }
  for (const record of domRecords) {
    if (String(record.tagName) !== 'label') continue;
    if (record.attributes?.for) continue;
    const wrapsControl = (record.childElementIds ?? []).some(id => {
      const child = byId.get(id);
      return child && FORM_CONTROL_TAGS.has(String(child.tagName));
    });
    if (!wrapsControl) {
      findings.push(makeFinding(record, {
        rule: UNASSOCIATED_LABEL_RULE,
        title: 'Label is not associated with any form control',
        description: 'A visible <label> exists without a for= attribute and does not wrap a control, so it never names anything — often the intended input sits outside it.',
        actual: 'Label names no control.',
        expected: 'Labels are programmatically bound to their inputs.',
        fix: 'Add for="id" matching the input, or wrap the input inside the label.',
        evidence: fieldSnippet(record),
        classification: 'potential_violation',
        severity: 'medium',
        joinIndex, pageUrl, stepId
      }));
    }
  }

  // --- Required fields without programmatic required indication ---
  for (const record of domRecords) {
    if (!FORM_CONTROL_TAGS.has(String(record.tagName))) continue;
    if (isHiddenFromAt(record)) continue;
    const requiredVisual = /\*\s*$/.test(String(record.text ?? '')) || false;
    const required = record.interactionState?.required === true;
    const ariaRequired = record.attributes?.['aria-required'] === 'true';
    if (required && !ariaRequired) {
      findings.push(makeFinding(record, {
        rule: REQUIRED_MISSING_RULE,
        title: 'Required field relies only on visual indication',
        description: 'The field is required (HTML required) but if the visual requirement indicator (e.g. an asterisk in a sibling label) is the only cue, screen-reader users may not perceive it. The HTML required attribute does announce requirement; verify the visible cue is also programmatically associated.',
        actual: 'Required state present via HTML but the visible indicator is not associated.',
        expected: 'Required state is announced and the visible instruction is programmatically associated.',
        fix: 'Keep required/aria-required, and describe the convention in the field\'s label or description (e.g. "(required)" or aria-describedby).',
        evidence: fieldSnippet(record),
        classification: 'informational',
        severity: 'low',
        joinIndex, pageUrl, stepId
      }));
    }
  }

  // --- Error messages not associated with their fields ---
  for (const record of domRecords) {
    const describedby = idRefs(record, 'aria-describedby');
    const errorId = record.attributes?.['aria-errormessage'];
    const hasErrorAssociation = describedby.length > 0 || errorId != null;
    const invalid = record.attributes?.['aria-invalid'] === 'true';
    if (invalid && !hasErrorAssociation) {
      findings.push(makeFinding(record, {
        rule: ERROR_NOT_ASSOCIATED_RULE,
        title: 'Field marked invalid without an associated error message',
        description: 'aria-invalid="true" is set but no aria-describedby/aria-errormessage connects the field to the error text, so the error is not announced with the field.',
        actual: 'Invalid state set; error message not programmatically associated.',
        expected: 'Error text is linked via aria-describedby or aria-errormessage.',
        fix: 'Add aria-errormessage (and aria-describedby) pointing at the visible error text element.',
        evidence: fieldSnippet(record),
        classification: 'potential_violation',
        severity: 'medium',
        joinIndex, pageUrl, stepId
      }));
    }
  }

  return checkResult('forms', findings);
}

const fieldSnippet = record => `<${record.tagName}${record.attributes?.id ? ` id="${record.attributes.id}"` : ''}${record.attributes?.for ? ` for="${record.attributes.for}"` : ''}>${String(record.text ?? '').slice(0, 60)}`;
const cap = s => String(s).charAt(0).toUpperCase() + String(s).slice(1);
