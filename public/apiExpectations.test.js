/**
 * UCB-10 (#24469) — browser-safe API expectations normalizer tests.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeApiExpectationsInput, hasApiExpectations, API_EXPECTATIONS_MAX } from './apiExpectations.js';

test('#24469: omitted — undefined/null/empty array', () => {
	assert.equal(normalizeApiExpectationsInput(undefined).omitted, true);
	assert.equal(normalizeApiExpectationsInput(null).omitted, true);
	assert.equal(normalizeApiExpectationsInput([]).omitted, true);
	assert.ok(normalizeApiExpectationsInput([]).valid);
});

test('#24469: invalid — non-array, over cap', () => {
	assert.equal(normalizeApiExpectationsInput('nope').valid, false);
	assert.equal(normalizeApiExpectationsInput({}).valid, false);
	const tooMany = Array.from({ length: API_EXPECTATIONS_MAX + 1 }, (_, i) => ({ url: `/api/x${i}` }));
	assert.equal(normalizeApiExpectationsInput(tooMany).valid, false);
	assert.match(normalizeApiExpectationsInput(tooMany).error, /20/);
});

test('#24469: valid entry — full URL, path-only, whitelisted copy', () => {
	const out = normalizeApiExpectationsInput([
		{ url: 'https://api.example.com/users', id: 'users', expectedStatuses: [200, 204], expectedContentType: 'application/json', expectedFields: { id: 'number', tags: 'array' } },
		{ url: '/api/orders' },
	]);
	assert.equal(out.valid, true);
	assert.equal(out.omitted, undefined);
	assert.equal(out.expectations.length, 2);
	// Extra keys are REFUSED (never silently dropped).
	assert.equal(normalizeApiExpectationsInput([{ url: '/x', extra: 'dropped' }]).valid, false);
	assert.deepEqual(out.expectations[1], { url: '/api/orders' });
	assert.deepEqual(out.expectations[0].expectedFields, { id: 'number', tags: 'array' });
	assert.ok(hasApiExpectations(out.expectations));
	assert.equal(hasApiExpectations([]), false);
	assert.equal(hasApiExpectations(undefined), false);
});

test('#24469: invalid entry shapes', () => {
	assert.equal(normalizeApiExpectationsInput([{ url: 42 }]).valid, false);          // non-string url
	assert.equal(normalizeApiExpectationsInput([{}]).valid, false);                  // missing url
	assert.equal(normalizeApiExpectationsInput([{ url: 'http://bad url' }]).valid, false); // unparseable full URL
	assert.equal(normalizeApiExpectationsInput([{ url: '/x', expectedStatuses: [] }]).valid, false);
	assert.equal(normalizeApiExpectationsInput([{ url: '/x', expectedStatuses: [42] }]).valid, false);
	assert.equal(normalizeApiExpectationsInput([{ url: '/x', expectedContentType: 7 }]).valid, false);
	assert.equal(normalizeApiExpectationsInput([{ url: '/x', expectedFields: { a: 'integer' } }]).valid, false);
});

test('#24469: id regex enforced', () => {
	assert.equal(normalizeApiExpectationsInput([{ url: '/x', id: 'good.id-1' }]).valid, true);
	assert.equal(normalizeApiExpectationsInput([{ url: '/x', id: 'bad id!' }]).valid, false);
	assert.equal(normalizeApiExpectationsInput([{ url: '/x', id: 'x'.repeat(81) }]).valid, false);
});
