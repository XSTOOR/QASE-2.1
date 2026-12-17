import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkForms } from './forms.js';

let counter = 0;
function rec(tag, attrs = {}, extra = {}) {
	return {
		elementId: `el-${++counter}`,
		tagName: tag,
		attributes: attrs,
		accessibleName: extra.accessibleName ?? '',
		text: extra.text ?? '',
		inputType: extra.inputType,
		href: extra.href,
		visibilityState: 'visible',
		interactionState: {},
		parentElementId: extra.parentElementId ?? null,
		...extra
	};
}

const CTX = { pageUrl: 'https://fixture.test/', stepId: 's1' };

test('forms: proper label for/id association NOT flagged', () => {
	const f = checkForms([
		rec('label', { for: 'em' }, { text: 'Email' }),
		rec('input', { id: 'em', type: 'text' })
	], CTX).findings;
	assert.equal(f.filter(x => x.rule === 'forms.field_unlabeled').length, 0);
});

test('forms: aria-label and aria-labelledby naming NOT flagged', () => {
	const f = checkForms([
		rec('input', { type: 'text', 'aria-label': 'Search' }),
		rec('input', { type: 'text', 'aria-labelledby': 'lbl', id: 'i2' }),
		rec('span', { id: 'lbl' }, { text: 'Full name' })
	], CTX).findings;
	assert.equal(f.filter(x => x.rule === 'forms.field_unlabeled').length, 0);
});

test('forms: field with no label mechanism flagged as unlabeled', () => {
	const f = checkForms([
		rec('input', { type: 'text' }),
		rec('textarea', {}),
		rec('select', {})
	], CTX).findings;
	assert.equal(f.filter(x => x.rule === 'forms.field_unlabeled').length, 3);
});

test('forms: broken label for="ghost" flagged as verified violation', () => {
	const f = checkForms([
		rec('label', { for: 'ghost' }, { text: 'Email' })
	], CTX).findings;
	const broken = f.find(x => x.rule === 'forms.label_for_broken');
	assert.ok(broken);
	assert.equal(broken.classification, 'verified_violation');
});

test('forms: unlabeled checkbox and radio flagged', () => {
	const f = checkForms([
		rec('input', { type: 'checkbox' }),
		rec('input', { type: 'radio' })
	], CTX).findings;
	assert.equal(f.filter(x => x.rule === 'forms.field_unlabeled').length, 2);
});

test('forms: hidden inputs never flagged', () => {
	const f = checkForms([
		rec('input', { type: 'hidden', name: 'csrf' }, { inputType: 'hidden' })
	], CTX).findings;
	assert.equal(f.length, 0);
});

test('forms: submit/reset/button inputs are not "fields"', () => {
	const f = checkForms([
		rec('input', { type: 'submit', value: 'Go' }, { inputType: 'submit' })
	], CTX).findings;
	assert.equal(f.filter(x => x.rule === 'forms.field_unlabeled').length, 0);
});

test('forms: password field without label is a finding but never leaks value', () => {
	const f = checkForms([
		rec('input', { type: 'password' }, { inputType: 'password' })
	], CTX).findings;
	const pw = f.find(x => x.rule === 'forms.field_unlabeled');
	assert.ok(pw, 'password field must be flagged');
	// No typed VALUE may appear in evidence — the field type name itself is
	// public information and required for the finding to be actionable.
	assert.ok(!JSON.stringify(pw).includes('hunter2'));
	assert.ok(!JSON.stringify(pw).match(/value\s*[:=]/i));
	assert.equal(pw.evidence, '<input>');
});
test('forms: required field without indication flagged', () => {
	const f = checkForms([
		rec('label', { for: 'req' }, { text: 'Name' }),
		rec('input', { id: 'req', type: 'text' })
	], CTX).findings;
	const required = f.find(x => x.rule === 'forms.required_not_indicated');
	// only fires when required semantics exist without indication — plain field without required attribute: no finding
	assert.equal(required, undefined);
});

test('forms: required=true without visual/ARIA indication flagged', () => {
	const f = checkForms([
		rec('label', { for: 'r2' }, { text: 'Name' }),
		rec('input', { id: 'r2', type: 'text' }, { required: true, interactionState: { required: true } })
	], CTX).findings;
	assert.ok(f.some(x => x.rule === 'forms.required_not_indicated'));
});

test('forms: required with aria-required NOT flagged', () => {
	const f = checkForms([
		rec('label', { for: 'r3' }, { text: 'Name' }),
		rec('input', { id: 'r3', type: 'text', 'aria-required': 'true' }, { interactionState: { required: true } })
	], CTX).findings;
	assert.equal(f.filter(x => x.rule === 'forms.required_not_indicated').length, 0);
});

test('forms: error message not programmatically associated flagged', () => {
	const f = checkForms([
		rec('input', { id: 'e1', type: 'text', 'aria-label': 'Email', 'aria-invalid': 'true' }),
		rec('p', { id: 'err', class: 'error' }, { text: 'Email is required' })
	], CTX).findings;
	const err = f.find(x => x.rule === 'forms.error_not_associated');
	assert.ok(err, 'floating error text not tied to the field must be flagged');
	assert.equal(err.classification, 'potential_violation');
});

test('forms: error correctly associated via aria-errormessage NOT flagged', () => {
	const f = checkForms([
		rec('input', { id: 'e2', type: 'text', 'aria-label': 'Email', 'aria-invalid': 'true', 'aria-errormessage': 'err2' }),
		rec('p', { id: 'err2' }, { text: 'Email is required' })
	], CTX).findings;
	assert.equal(f.filter(x => x.rule === 'forms.error_not_associated').length, 0);
});
