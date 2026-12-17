import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sanitizeA11yHtml, sanitizeEvidenceText } from './htmlSanitize.js';

test('sanitizeA11yHtml strips input values but keeps the element and ARIA attributes', () => {
	const out = sanitizeA11yHtml('<input type="text" value="jane@corp.test" aria-label="Email" placeholder="Email">');
	assert.ok(out.includes('aria-label="Email"'), 'aria-label must survive');
	assert.ok(!out.includes('jane@corp.test'), 'typed value must never survive');
	assert.ok(out.toLowerCase().startsWith('<input'));
});

test('sanitizeA11yHtml empties textarea/select/option inner content', () => {
	const out = sanitizeA11yHtml('<textarea rows="2" aria-label="Notes">secret note 123</textarea><option value="x">Visa 4242</option>');
	assert.ok(!out.includes('secret note'));
	assert.ok(!out.includes('Visa 4242'));
});

test('sanitizeA11yHtml masks href/src/action values', () => {
	const out = sanitizeA11yHtml('<a href="https://bank.test/account?token=abcdefghijk">Statement</a>');
	assert.ok(!out.includes('bank.test'), 'href value must be masked');
	assert.ok(out.includes('[redacted]'));
	assert.ok(out.includes('Statement'));
});

test('sanitizeA11yHtml masks emails and phone-like numbers in text', () => {
	const out = sanitizeA11yHtml('<p>Contact jane.doe@example.com or +1 (555) 123-4567 for help.</p>');
	assert.ok(!out.includes('jane.doe@example.com'));
	assert.ok(!out.includes('555) 123-4567'));
	assert.ok(out.includes('Contact'));
});

test('sanitizeA11yHtml masks token-like attribute values and secret key patterns', () => {
	const out = sanitizeA11yHtml('<div data-token="e19c4803a5e3d9d3a0f5d7d1c0d1e2f3a">x</div> <span>api_key: "kV3x9qZ0mN4pR7tU"</span>');
	assert.ok(!out.includes('e19c4803a5e3d9d3'));
	assert.ok(!out.includes('kV3x9qZ0mN4pR7tU'));
});

test('sanitizeA11yHtml caps snippets at 500 chars with a truncation marker', () => {
	const big = `<p>${'lorem ipsum '.repeat(100)}</p>`;
	const out = sanitizeA11yHtml(big);
	assert.ok(out.length <= 500 + '[truncated]'.length + 1);
	assert.ok(out.includes('[truncated]'));
});

test('sanitizeA11yHtml leaves ordinary semantic snippets intact', () => {
	const out = sanitizeA11yHtml('<button aria-label="Close" type="button">X</button>');
	assert.equal(out, '<button aria-label="Close" type="button">X</button>');
});

test('sanitizeEvidenceText masks emails, tokens and long opaque ids, and clips length', () => {
	const out = sanitizeEvidenceText('user@example.com session=abc123def456ghi789jkl012 0123456789012345678901234567890123 plain text', 300);
	assert.ok(!out.includes('user@example.com'));
	assert.ok(!out.includes('abc123def456'));
	assert.ok(!out.includes('0123456789012345678901234567890123'));
	assert.ok(out.includes('plain text'));

	const clipped = sanitizeEvidenceText('a'.repeat(600), 200);
	assert.ok(clipped.length <= 200 + '[truncated]'.length + 1);
	assert.ok(clipped.includes('[truncated]'));
});

test('sanitizeEvidenceText passes through ordinary accessibility evidence', () => {
	assert.equal(sanitizeEvidenceText('Focus moved to button "Submit"', 100), 'Focus moved to button "Submit"');
});

test('sanitizeEvidenceText masks phone numbers (regression: reviewer WARN, keyboard evidence)', () => {
	// The exact shape the reviewer saw survive: '(555-123-4567)'.
	assert.ok(!sanitizeEvidenceText('Call support at (555-123-4567) now').includes('555-123-4567'));
	assert.ok(sanitizeEvidenceText('Call support at (555-123-4567) now').includes('[redacted]'));
	assert.ok(!sanitizeEvidenceText('tel: +1 415 555 0100').includes('415 555 0100'));
	// Order/version-like numbers are NOT phones and must survive.
	assert.ok(sanitizeEvidenceText('order 2024-11-06 rev 3').includes('2024-11-06'));
});
