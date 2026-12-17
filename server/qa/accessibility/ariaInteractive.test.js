import test from 'node:test';
import assert from 'node:assert/strict';
import { checkAria } from './aria.js';
import { checkInteractive } from './interactive.js';

const PAGE = { pageUrl: 'https://t.example/page', stepId: 's1' };

function rec(overrides = {}) {
  return {
    elementId: 'e1', parentElementId: null, tagName: 'div',
    attributes: {}, text: 'Content', accessibleName: 'Content',
    childElementIds: [], childCount: 0,
    interactionState: { visible: true, hidden: false, disabled: false, readonly: false, required: false, checked: null, selected: null },
    visibilityState: 'visible', computed: {}, aria: {}, ...overrides
  };
}

// ---------- aria ----------
test('aria: valid usage produces no findings', () => {
  const records = [
    rec({ tagName: 'button', text: 'Menu', accessibleName: 'Menu', attributes: { 'aria-haspopup': 'true', 'aria-expanded': 'false' } })
  ];
  assert.equal(checkAria(records, PAGE).findings.length, 0);
});

test('aria: invalid enum value flagged as verified violation', () => {
  const records = [rec({ tagName: 'button', accessibleName: 'Go', attributes: { 'aria-pressed': 'yes' } })];
  const findings = checkAria(records, PAGE).findings;
  assert.equal(findings.length, 1);
  assert.equal(findings[0].rule, 'aria.invalid_value');
  assert.equal(findings[0].classification, 'verified_violation');
});

test('aria: unknown role flagged', () => {
  const records = [rec({ tagName: 'div', accessibleName: 'X', attributes: { role: 'toggle' } })];
  const findings = checkAria(records, PAGE).findings;
  assert.equal(findings.length, 1);
  assert.equal(findings[0].rule, 'aria.invalid_role');
});

test('aria: checkbox role without aria-checked flagged as missing required', () => {
  const records = [rec({ tagName: 'span', accessibleName: 'Agree', attributes: { role: 'checkbox', tabindex: '0' } })];
  const findings = checkAria(records, PAGE).findings;
  assert.equal(findings.length, 1);
  assert.equal(findings[0].rule, 'aria.required_attribute_missing');
  assert.equal(findings[0].data.requiredAttr, 'aria-checked');
});

test('aria: aria-hidden on a focusable button flagged as high severity', () => {
  const records = [rec({ tagName: 'button', accessibleName: 'Hidden', attributes: { 'aria-hidden': 'true' } })];
  const findings = checkAria(records, PAGE).findings;
  assert.equal(findings.length, 1);
  assert.equal(findings[0].rule, 'aria.hidden_on_interactive');
  assert.equal(findings[0].severity, 'high');
});

test('aria: aria-hidden on a disabled control not escalated the same way', () => {
  const records = [rec({ tagName: 'button', accessibleName: 'Off', attributes: { 'aria-hidden': 'true' }, interactionState: { disabled: true } })];
  const findings = checkAria(records, PAGE).findings;
  assert.equal(findings.filter(f => f.rule === 'aria.hidden_on_interactive').length, 0);
});

test('aria: aria-controls broken reference flagged', () => {
  const records = [rec({ tagName: 'button', accessibleName: 'Toggle', attributes: { 'aria-controls': 'nonexistent', 'aria-expanded': 'false' } })];
  const findings = checkAria(records, PAGE).findings;
  assert.ok(findings.some(f => f.rule === 'aria.broken_reference' && f.data.ref === 'nonexistent'));
});

test('aria: state contradiction (checked false, element checked) flagged', () => {
  const records = [rec({ tagName: 'input', inputType: 'checkbox', attributes: { 'aria-checked': 'false' }, interactionState: { checked: true, disabled: false } })];
  const findings = checkAria(records, PAGE).findings;
  const contradiction = findings.find(f => f.rule === 'aria.state_contradicts_element');
  assert.ok(contradiction);
  assert.equal(contradiction.classification, 'verified_violation');
  assert.equal(contradiction.data.attr, 'aria-checked');
  assert.equal(contradiction.data.declared, 'false');
  assert.equal(contradiction.data.actual, 'checked');
});

test('aria: aria-disabled on a natively-disabled button is NOT redundant-flagged as contradiction', () => {
  const records = [rec({ tagName: 'button', accessibleName: 'Save', attributes: { 'aria-disabled': 'true' }, interactionState: { disabled: true } })];
  const findings = checkAria(records, PAGE).findings;
  assert.equal(findings.filter(f => f.rule === 'aria.state_contradicts_element').length, 0);
});

test('aria: redundant aria-required on native input with required is informational', () => {
  const records = [rec({ tagName: 'input', accessibleName: 'Email', attributes: { 'aria-required': 'true' }, interactionState: { required: true } })];
  const findings = checkAria(records, PAGE).findings;
  const redundant = findings.find(f => f.rule === 'aria.redundant_with_native');
  assert.ok(redundant);
  assert.equal(redundant.classification, 'informational');
});

// ---------- interactive ----------
test('interactive: pointer-cursor div without role flagged high', () => {
  const records = [rec({ tagName: 'div', attributes: {}, computed: { cursor: 'pointer' } })];
  const findings = checkInteractive(records, PAGE).findings;
  assert.equal(findings.length, 1);
  assert.equal(findings[0].rule, 'interactive.nonsemantic_control');
  assert.equal(findings[0].severity, 'high');
});

test('interactive: div with role=button and name NOT flagged', () => {
  const records = [rec({ tagName: 'div', attributes: { role: 'button', tabindex: '0' }, accessibleName: 'Add item', computed: { cursor: 'pointer' } })];
  assert.equal(checkInteractive(records, PAGE).findings.length, 0);
});

test('interactive: interactive element with a non-widget role (alert) flagged', () => {
  const records = [rec({ tagName: 'div', attributes: { role: 'alert', tabindex: '0' }, accessibleName: 'Banner msg', computed: { cursor: 'pointer' } })];
  const findings = checkInteractive(records, PAGE).findings;
  assert.ok(findings.some(f => f.rule === 'interactive.no_accessible_role'));
});test('interactive: visually-disabled-looking button without disabled state flagged', () => {
  const records = [rec({ tagName: 'button', accessibleName: 'Submit', attributes: { class: 'btn disabled-look' }, interactionState: { disabled: false } })];
  const findings = checkInteractive(records, PAGE).findings;
  assert.equal(findings.length, 1);
  assert.equal(findings[0].rule, 'interactive.disabled_not_announced');
});

test('interactive: expanded button with aria-controls NOT flagged', () => {
  const records = [rec({ tagName: 'button', accessibleName: 'Toggle', attributes: { 'aria-expanded': 'false', 'aria-controls': 'panel1' } })];
  const panel = rec({ elementId: 'panel1', attributes: { id: 'panel1' } });
  assert.equal(checkInteractive([records, panel], PAGE).findings.length, 0);
});

test('interactive: expanded combobox without aria-controls → best practice', () => {
  const records = [rec({ tagName: 'div', attributes: { role: 'combobox', 'aria-expanded': 'true', tabindex: '0' }, accessibleName: 'Country' })];
  const findings = checkInteractive(records, PAGE).findings;
  assert.equal(findings.filter(f => f.rule === 'interactive.state_announcement_mismatch').length, 1);
  assert.equal(findings[0].classification, 'best_practice');
});
