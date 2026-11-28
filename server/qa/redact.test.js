/**
 * Phase 11 A (#21820) unit tests: pattern-based sensitive-value redaction.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redactText, redactNamedValue, redactUrl, redactAttributes, redactNetworkRecord } from './redact.js';

test('redactText masks long token-like literals but keeps prose', () => {
	const token = 'A'.repeat(48);
	assert.equal(redactText(`key: ${token}`), 'key: «redacted»');
	assert.equal(redactText('The save button did nothing on the checkout page.'), 'The save button did nothing on the checkout page.');
	assert.ok(redactText('Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxIn0.abcDEFghiJKLmnoPQRstuV').includes('«redacted»'));
	assert.ok(redactText('hash da39a3ee5e6b4b0d3255bfef95601890afd80709').includes('«redacted»'));
});

test('redactNamedValue masks sensitive names only', () => {
	assert.equal(redactNamedValue('password', 'hunter2'), '«redacted»');
	assert.equal(redactNamedValue('data-token', 'abc'), '«redacted»');
	assert.equal(redactNamedValue('Authorization', 'Bearer x'), '«redacted»');
	assert.equal(redactNamedValue('name', 'hunter2'), 'hunter2');
	assert.equal(redactNamedValue('aria-label', 'Submit'), 'Submit');
	assert.equal(redactNamedValue('session_id', 'xyz'), '«redacted»');
	assert.equal(redactNamedValue('checked', true), true);
	assert.equal(redactNamedValue('x', undefined), undefined);
});

test('redactUrl drops sensitive query parameters, keeps the rest', () => {
	const out = redactUrl('https://app.test/api/save?token=abcd1234&user=42');
	assert.ok(!out.includes('abcd1234'));
	assert.ok(out.includes('user=42'));
	assert.ok(out.includes('/api/save'));
	// token-like value in a non-sensitive key is still masked by length
	const masked = redactUrl('https://x.test/path?ref=abcdefghijabcdefghijabcdefghijabcdefghij');
	assert.ok(masked.includes('«redacted»'));
	// relative / garbage strings pass through the text rules
	assert.ok(typeof redactUrl('not a url') === 'string');
});

test('redactAttributes caps and masks', () => {
	const out = redactAttributes({ 'data-secret': 'abc', 'aria-label': 'Close', 'class': 'btn btn-primary', 'id': 'x' });
	assert.equal(out['data-secret'], '«redacted»');
	assert.equal(out['aria-label'], 'Close');
	// > 24 entries truncated
	const many = {};
	for (let i = 0; i < 40; i++) many[`a${i}`] = 'v';
	assert.equal(Object.keys(redactAttributes(many)).length, 24);
});

test('redactNetworkRecord keeps method/status, drops headers and bodies', () => {
	const out = redactNetworkRecord({ url: 'https://api.test/v1/users?api_key=zzz', method: 'POST', status: 500, resourceType: 'xhr', headers: { authorization: 'Bearer x' }, postData: 'secret', ts: 1 });
	assert.equal(out.method, 'POST');
	assert.equal(out.status, 500);
	assert.equal(out.headers, undefined);
	assert.equal(out.postData, undefined);
	assert.ok(!out.url.includes('zzz'));
	assert.equal(redactNetworkRecord({}), undefined);
});
