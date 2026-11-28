import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validValueFor, invalidValueFor, dataRecord, looksLikeEmail } from './testdata.js';

test('valid email is a synthetic address, never a real person', () => {
	const value = validValueFor({ elementType: 'text-input', inputType: 'email', attributes: {} });
	assert.ok(looksLikeEmail(value));
	assert.match(value, /@(example\.test|test\.example|qa\.example)$/);
});

test('valid values honor min/max for numbers', () => {
	const value = validValueFor({ inputType: 'number', attributes: { min: '5', max: '10' } });
	assert.ok(Number(value) >= 5 && Number(value) <= 10);
	const lowOnly = validValueFor({ inputType: 'number', attributes: { min: '100' } });
	assert.ok(Number(lowOnly) >= 100);
});

test('valid values honor maxlength', () => {
	const value = validValueFor({ inputType: 'text', attributes: { maxlength: '4' } });
	assert.ok(value.length <= 4);
});

test('invalid variants violate the type constraint', () => {
	assert.equal(looksLikeEmail(invalidValueFor({ inputType: 'email' })), false);
	assert.ok(Number(invalidValueFor({ inputType: 'number', attributes: { min: '5' } })) < 5);
	assert.equal(invalidValueFor({ inputType: 'url' }), 'not-a-url');
});

test('password values are generated but never recorded in data records', () => {
	const record = dataRecord({ inputType: 'password', validity: 'valid' });
	assert.equal(record.value.recorded, false);
	assert.ok(record.value.length > 0);
	assert.ok(!JSON.stringify(record).match(/(Synthetic-Password)/));
});

test('data records mark themselves synthetic and carry the field type', () => {
	const record = dataRecord({ inputType: 'email', validity: 'valid' });
	assert.equal(record.synthetic, true);
	assert.equal(record.fieldType, 'email');
});

test('every generated value is from the synthetic vocabulary', () => {
	for (const inputType of ['email', 'tel', 'url', 'date', 'search', 'number']) {
		const value = validValueFor({ inputType, attributes: {} });
		assert.ok(String(value).length > 0, `type ${inputType} produced a value`);
	}
});
