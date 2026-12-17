import test from 'node:test';
import assert from 'node:assert/strict';
import { checkNames } from './names.js';

const PAGE = { pageUrl: 'https://t.example/page', stepId: 's1' };

function rec(overrides = {}) {
  return {
    elementId: 'e1', parentElementId: null, tagName: 'button',
    attributes: {}, text: 'Save', accessibleName: 'Save',
    interactionState: { visible: true, hidden: false, disabled: false, required: false, readonly: false, checked: null, selected: null },
    visibilityState: 'visible', computed: { cursor: 'default' },
    aria: {}, ...overrides
  };
}

test('names: unnamed button flagged', () => {
  const findings = checkNames([rec({ text: '', accessibleName: '' })], PAGE).findings;
  assert.equal(findings.length, 1);
  assert.equal(findings[0].rule, 'names.interactive_unnamed');
  assert.equal(findings[0].classification, 'potential_violation');
  assert.equal(findings[0].severity, 'high');
  assert.equal(findings[0].elementMapping.ruleId, 'names.interactive_unnamed');
});

test('names: named button NOT flagged', () => {
  assert.equal(checkNames([rec()], PAGE).findings.length, 0);
});

test('names: aria-labelled button NOT flagged', () => {
  const button = rec({ text: '', accessibleName: '', attributes: { 'aria-label': 'Save' } });
  assert.equal(checkNames([button], PAGE).findings.length, 0);
});

test('names: non-semantic interactive control gets the stronger wording', () => {
  const div = rec({ tagName: 'div', text: '', accessibleName: '', attributes: { tabindex: '0' }, computed: { cursor: 'pointer' } });
  const findings = checkNames([div], PAGE).findings;
  assert.equal(findings.length, 1);
  assert.ok(findings[0].description.includes('no accessible role and no semantic role') || findings[0].title.includes('no semantic role'));
});

test('names: broken aria-labelledby reference flagged as verified', () => {
  const input = rec({ tagName: 'input', text: '', accessibleName: '', attributes: { 'aria-labelledby': 'nope' } });
  const findings = checkNames([input], PAGE).findings;
  const broken = findings.filter(f => f.rule === 'names.aria_labelledby_broken');
  assert.equal(broken.length, 1);
  assert.equal(broken[0].classification, 'verified_violation');
  assert.equal(broken[0].data.missingRef, 'nope');
});

test('names: resolvable aria-labelledby NOT flagged as broken', () => {
  const target = rec({ elementId: 'lbl', tagName: 'span', text: 'Full name', attributes: { id: 'lbl' } });
  const input = rec({ tagName: 'input', text: '', accessibleName: '', attributes: { 'aria-labelledby': 'lbl' } });
  const findings = checkNames([target, input], PAGE).findings;
  assert.equal(findings.filter(f => f.rule === 'names.aria_labelledby_broken').length, 0);
  // input is named via resolvable labelledby → not unnamed either
  assert.equal(findings.filter(f => f.rule === 'names.interactive_unnamed').length, 0);
});

test('names: broken aria-describedby flagged', () => {
  const input = rec({ tagName: 'input', accessibleName: 'Email', attributes: { 'aria-describedby': 'gone' } });
  const findings = checkNames([input], PAGE).findings;
  assert.equal(findings.filter(f => f.rule === 'names.aria_describedby_broken').length, 1);
});

test('names: hidden/decorative elements never flagged', () => {
  const hidden = rec({ text: '', accessibleName: '', attributes: { 'aria-hidden': 'true' } });
  assert.equal(checkNames([hidden], PAGE).findings.length, 0);
  const notVisible = rec({ text: '', accessibleName: '', visibilityState: 'hidden' });
  assert.equal(checkNames([notVisible], PAGE).findings.length, 0);
});

test('names: duplicate ambiguous names across different actions flagged as best practice', () => {
  const a1 = rec({ elementId: 'a1', tagName: 'a', text: 'Read more', accessibleName: 'Read more', href: '/one' });
  const a2 = rec({ elementId: 'a2', tagName: 'a', text: 'Read more', accessibleName: 'Read more', href: '/two' });
  const findings = checkNames([a1, a2], PAGE).findings;
  assert.equal(findings.filter(f => f.rule === 'names.duplicate_ambiguous').length, 2);
  assert.equal(findings[0].classification, 'best_practice');
});

test('names: identical name AND identical action NOT flagged', () => {
  const b1 = rec({ elementId: 'b1', tagName: 'button', text: 'OK', accessibleName: 'OK' });
  const b2 = rec({ elementId: 'b2', tagName: 'button', text: 'OK', accessibleName: 'OK' });
  assert.equal(checkNames([b1, b2], PAGE).findings.length, 0);
});

test('names: label-wrapped input is named, not flagged', () => {
  const label = rec({ elementId: 'lbl1', tagName: 'label', text: 'Search', childElementIds: ['e1'] });
  const input = rec({ tagName: 'input', text: '', accessibleName: '', parentElementId: 'lbl1' });
  const findings = checkNames([label, input], PAGE).findings;
  assert.equal(findings.filter(f => f.rule === 'names.interactive_unnamed').length, 0);
});

test('names: result envelope has honest completed status', () => {
  const result = checkNames([rec()], PAGE);
  assert.equal(result.check, 'names');
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.issues, []);
});
