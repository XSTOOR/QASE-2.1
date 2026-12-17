import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deriveFormScenarios, validateFormFieldResult, submissionAuthorized, findFieldMessage, evaluateNativeValidation } from './forms.js';

const fields = [
	{ elementId: 'em', elementType: 'text-input', inputType: 'email', required: true, attributes: {} },
	{ elementId: 'pw', elementType: 'password-input', inputType: 'password', required: true, attributes: {} },
	{ elementId: 'age', elementType: 'text-input', inputType: 'number', required: false, attributes: { min: '18', max: '99' } },
	{ elementId: 'country', elementType: 'select', required: true, attributes: {} },
	{ elementId: 'bio', elementType: 'textarea', required: false, attributes: { maxlength: '50' } },
];

test('form scenarios derive from actual DOM properties only', () => {
	const scenarios = deriveFormScenarios({ elementId: 'signup' }, fields);
	const kinds = scenarios.map(s => s.kind).sort();
	assert.deepEqual(kinds, ['empty-required', 'empty-required', 'empty-required', 'invalid-value', 'invalid-value', 'missing-selection', 'out-of-bounds', 'out-of-bounds', 'valid-submission']);
	// no fabricated per-field expectations
	for (const scenario of scenarios) assert.equal(scenario.expect, ['invalid + message', 'valid form passes validation'].includes(scenario.expect) ? scenario.expect : null);
});

test('field result: invalid + message → passed with source distinction', () => {
	const result = validateFormFieldResult({
		expected: 'invalid + message',
		native: { exists: true, valid: false, failedConstraints: ['typeMismatch'] },
		message: { native: 'Enter a valid email address', custom: null, associated: true },
		associated: true,
	});
	assert.equal(result.status, 'passed');
	assert.equal(result.messageSource, 'browser-native');
});

test('field result: invalid WITHOUT message → failed (user gets no feedback)', () => {
	const result = validateFormFieldResult({
		expected: 'invalid + message',
		native: { exists: true, valid: false, failedConstraints: ['valueMissing'] },
		message: { native: null, custom: null, associated: false },
	});
	assert.equal(result.status, 'failed');
	assert.match(result.reason, /NO validation message/);
});

test('field result: accepted invalid value → failed', () => {
	const result = validateFormFieldResult({
		expected: 'invalid + message',
		native: { exists: true, valid: true, failedConstraints: [] },
		message: { native: null, custom: null, associated: false },
	});
	assert.equal(result.status, 'failed');
	assert.match(result.reason, /should have been rejected/);
});

test('field result: custom-JS message source is named, not conflated with native', () => {
	const result = validateFormFieldResult({
		expected: 'invalid + message',
		native: { exists: true, valid: false, failedConstraints: ['patternMismatch'] },
		message: { native: null, custom: 'Please use letters only', associated: true },
		associated: true,
	});
	assert.equal(result.status, 'passed');
	assert.equal(result.messageSource, 'custom-js');
});

test('submission authorization defaults to OFF; skipped-with-reason without a window', () => {
	assert.equal(submissionAuthorized({}), false);
	assert.equal(submissionAuthorized({ authorizedWindow: true }), true);
});

test('page-query helpers degrade honestly on stub pages', async () => {
	const broken = { evaluate: async () => { throw new Error('closed'); } };
	assert.deepEqual(await findFieldMessage(broken, '#x'), { found: false, native: null, custom: null, associated: false });
	assert.deepEqual(await evaluateNativeValidation(broken, '#x'), { valid: true, failedConstraints: [], message: null, exists: false });
});
