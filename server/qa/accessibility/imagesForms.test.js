import test from 'node:test';
import assert from 'node:assert/strict';
import { checkImages } from './images.js';
import { checkForms } from './forms.js';

const PAGE = { pageUrl: 'https://t.example/page', stepId: 's1' };

function rec(overrides = {}) {
  return {
    elementId: 'e1', parentElementId: null, tagName: 'img',
    attributes: {}, text: '', accessibleName: '', elementType: 'image',
    interactionState: { visible: true, hidden: false, disabled: false },
    visibilityState: 'visible', computed: {}, aria: {}, ...overrides
  };
}

// ---------- images ----------
test('images: missing alt flagged as potential violation', () => {
  const img = rec({ attributes: {} }); // no alt key at all
  const findings = checkImages([img], PAGE).findings;
  assert.equal(findings.length, 1);
  assert.equal(findings[0].rule, 'images.alt_missing');
  assert.equal(findings[0].classification, 'potential_violation');
});

test('images: empty alt (decorative) NOT flagged', () => {
  assert.equal(checkImages([rec({ attributes: { alt: '' } })], PAGE).findings.length, 0);
});

test('images: presentation role NOT flagged', () => {
  assert.equal(checkImages([rec({ attributes: { role: 'presentation', src: 'x.png' } })], PAGE).findings.length, 0);
});

test('images: filename-as-alt flagged', () => {
  const img = rec({ attributes: { alt: 'photo_2042.jpg' }, src: 'photo_2042.jpg' });
  const findings = checkImages([img], PAGE).findings;
  assert.equal(findings.length, 1);
  assert.equal(findings[0].rule, 'images.alt_filename');
});

test('images: meaningless generic alt flagged', () => {
  const findings = checkImages([rec({ attributes: { alt: 'image' } })], PAGE).findings;
  assert.equal(findings.length, 1);
});

test('images: meaningful alt NOT flagged', () => {
  assert.equal(checkImages([rec({ attributes: { alt: 'Quarterly revenue chart showing 20% growth' } })], PAGE).findings.length, 0);
});

test('images: aria-label names an image, no alt needed', () => {
  assert.equal(checkImages([rec({ attributes: { 'aria-label': 'Company logo' } })], PAGE).findings.length, 0);
});

test('images: hidden images never flagged', () => {
  assert.equal(checkImages([rec({ visibilityState: 'hidden', attributes: {} })], PAGE).findings.length, 0);
});

test('images: image link without any name flagged as high', () => {
  const link = {
    elementId: 'L1', tagName: 'a', attributes: { href: '/x' }, text: '', accessibleName: '',
    childElementIds: ['e1'], interactionState: { visible: true }, visibilityState: 'visible', computed: {}, aria: {}, elementType: 'link'
  };
  const img = rec({ elementId: 'e1', parentElementId: 'L1', tagName: 'img', attributes: {} });
  const findings = checkImages([link, img], PAGE).findings;
  const control = findings.find(f => f.rule === 'images.image_control_unnamed');
  assert.ok(control);
  assert.equal(control.severity, 'high');
});

test('images: image link with alt on the image NOT flagged', () => {
  const link = {
    elementId: 'L1', tagName: 'a', attributes: { href: '/x' }, text: '', accessibleName: 'Download report',
    childElementIds: ['e1'], interactionState: { visible: true }, visibilityState: 'visible', computed: {}, aria: {}, elementType: 'link'
  };
  const img = rec({ elementId: 'e1', parentElementId: 'L1', attributes: { alt: 'Download report' } });
  assert.equal(checkImages([link, img], PAGE).findings.length, 0);
});

// ---------- forms ----------
function field(overrides = {}) {
  return rec({ tagName: 'input', inputType: 'text', ...overrides });
}

test('forms: unlabeled input flagged', () => {
  const findings = checkForms([field({ attributes: { type: 'text' }, accessibleName: '' })], PAGE).findings;
  assert.equal(findings.length, 1);
  assert.equal(findings[0].rule, 'forms.field_unlabeled');
  assert.equal(findings[0].severity, 'high');
});

test('forms: label[for] association means NOT flagged', () => {
  const label = rec({ elementId: 'lbl', tagName: 'label', attributes: { for: 'f1' }, text: 'First name' });
  const input = field({ elementId: 'f1', attributes: { id: 'f1', type: 'text' } });
  assert.equal(checkForms([label, input], PAGE).findings.filter(f => f.rule === 'forms.field_unlabeled').length, 0);
});

test('forms: aria-label means NOT flagged', () => {
  const input = field({ attributes: { type: 'text', 'aria-label': 'Search' } });
  assert.equal(checkForms([input], PAGE).findings.length, 0);
});

test('forms: label[for] pointing at missing element flagged as verified', () => {
  const label = rec({ tagName: 'label', attributes: { for: 'ghost' }, text: 'Email' });
  const findings = checkForms([label], PAGE).findings;
  assert.equal(findings.length, 1);
  assert.equal(findings[0].rule, 'forms.label_for_broken');
  assert.equal(findings[0].classification, 'verified_violation');
});

test('forms: label[for] pointing at a non-control flagged', () => {
  const label = rec({ tagName: 'label', attributes: { for: 'div1' }, text: 'Email' });
  const div = rec({ elementId: 'div1', tagName: 'div', attributes: { id: 'div1' } });
  const findings = checkForms([label, div], PAGE).findings;
  assert.equal(findings.filter(f => f.rule === 'forms.label_for_broken').length, 1);
  assert.ok(findings[0].description.includes('not a form control'));
});

test('forms: unassociated label (no for, wraps nothing) flagged', () => {
  const label = rec({ tagName: 'label', text: 'Email' });
  const input = field({ elementId: 'f2', attributes: { id: 'f2', type: 'email' }, parentElementId: 'other' });
  const findings = checkForms([label, input], PAGE).findings;
  assert.equal(findings.filter(f => f.rule === 'forms.label_unassociated').length, 1);
});

test('forms: label wrapping the input NOT flagged', () => {
  const label = rec({ elementId: 'lbl', tagName: 'label', text: 'Email', childElementIds: ['f1'] });
  const input = field({ elementId: 'f1', attributes: { id: 'f1', type: 'email' }, parentElementId: 'lbl' });
  const findings = checkForms([label, input], PAGE).findings;
  assert.equal(findings.length, 0);
});

test('forms: unlabeled select and textarea flagged', () => {
  const select = rec({ elementId: 's1', tagName: 'select', attributes: {}, accessibleName: '' });
  const textarea = rec({ elementId: 't1', tagName: 'textarea', attributes: {}, accessibleName: '' });
  const findings = checkForms([select, textarea], PAGE).findings;
  assert.equal(findings.filter(f => f.rule === 'forms.field_unlabeled').length, 2);
});

test('forms: hidden fields not flagged', () => {
  const input = field({ visibilityState: 'hidden', attributes: {} });
  assert.equal(checkForms([input], PAGE).findings.length, 0);
});

test('forms: invalid field without error association flagged', () => {
  const input = field({ attributes: { type: 'text', 'aria-invalid': 'true' }, accessibleName: 'Email' });
  const findings = checkForms([input], PAGE).findings;
  assert.equal(findings.length, 1);
  assert.equal(findings[0].rule, 'forms.error_not_associated');
});

test('forms: invalid field WITH describedby NOT flagged', () => {
  const input = field({ attributes: { type: 'text', 'aria-invalid': 'true', 'aria-describedby': 'err1' }, accessibleName: 'Email' });
  const err = rec({ elementId: 'err1', tagName: 'span', attributes: { id: 'err1' }, text: 'Enter a valid email' });
  assert.equal(checkForms([input, err], PAGE).findings.length, 0);
});

test('forms: password field unlabeled → medium, name judged by mechanisms not value', () => {
  const pw = field({ inputType: 'password', attributes: { type: 'password' }, accessibleName: '', text: '' });
  const findings = checkForms([pw], PAGE).findings;
  assert.equal(findings.length, 1);
  assert.equal(findings[0].severity, 'medium');
});
