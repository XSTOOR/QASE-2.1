import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeApiExpectation, validateApiResponses } from './apiValidation.js';

const record = (url, extra = {}) => ({ url, status: 200, contentType: 'application/json', ts: 1, ...extra });

test('#24357: normalizeApiExpectation validates the shape honestly', () => {
	assert.ok(normalizeApiExpectation(null, 0).invalid);
	assert.ok(normalizeApiExpectation({ url: 5 }, 0).invalid);
	assert.ok(normalizeApiExpectation({ url: 'https://x.test/api/a', expectedStatuses: [200, 'x'] }, 0).invalid);
	assert.ok(normalizeApiExpectation({ url: 'https://x.test/api/a', expectedStatuses: [] }, 0).invalid);
	assert.ok(normalizeApiExpectation({ url: 'https://x.test/api/a', expectedFields: { id: 'bigint' } }, 0).invalid);
	const ok = normalizeApiExpectation({ id: 'api-users', url: 'https://x.test/api/users', expectedStatuses: [200, 201], expectedContentType: 'application/json; charset=utf-8', expectedFields: { id: 'number', items: 'array' } }, 3);
	assert.equal(ok.id, 'api-users');
	assert.equal(ok.urlPath, '/api/users');
	assert.deepEqual(ok.expectedStatuses, [200, 201]);
	assert.equal(ok.expectedContentType, 'application/json');
	assert.equal(normalizeApiExpectation({ url: 'https://x.test/a' }, 0).id, 'api-1'); // default id by index
});

test('#24357: unconfigured endpoints are NEVER schema-validated', () => {
	const result = validateApiResponses([record('https://x.test/api/unconfigured')], []);
	assert.equal(result.configured, 0);
	assert.equal(result.findings.length, 0);
	assert.equal(result.results.length, 0);
});

test('#24357: matching expectation passes and reports checks', () => {
	const result = validateApiResponses(
		[record('https://x.test/api/users'), record('https://x.test/api/other')],
		[{ url: 'https://x.test/api/users', expectedStatuses: [200], expectedContentType: 'application/json' }]
	);
	assert.equal(result.passed, 1);
	assert.equal(result.observed, 1);
	assert.equal(result.failed, 0);
	assert.equal(result.results[0].checks.status.ok, true);
	assert.equal(result.results[0].checks.contentType.ok, true);
});

test('#24357: status outside the expected set produces an API Response Failure finding', () => {
	const result = validateApiResponses(
		[record('https://x.test/api/users', { status: 500 })],
		[{ url: 'https://x.test/api/users', expectedStatuses: [200, 204] }]
	);
	assert.equal(result.failed, 1);
	assert.equal(result.findings[0].kind, 'api-response-failure');
	assert.equal(result.findings[0].severity, 'high'); // 5xx → high, not critical
	assert.equal(result.findings[0].evidence.status, 500);
	assert.equal(result.findings[0].evidence.body, undefined);
});

test('#24357: wrong content type produces a finding with actual type evidence', () => {
	const result = validateApiResponses(
		[record('https://x.test/api/users', { contentType: 'text/html' })],
		[{ url: 'https://x.test/api/users', expectedContentType: 'application/json' }]
	);
	assert.equal(result.findings[0].evidence.contentType, 'text/html');
	assert.equal(result.findings[0].evidence.expected, 'application/json');
});

test('#24357: malformed JSON is a high-severity finding', () => {
	const result = validateApiResponses(
		[record('https://x.test/api/users', { jsonParse: false })],
		[{ url: 'https://x.test/api/users', expectedFields: { id: 'number' } }]
	);
	assert.equal(result.findings[0].severity, 'high');
	assert.match(result.findings[0].message, /Malformed JSON/);
});

test('#24357: field type mismatches produce one finding per field', () => {
	const result = validateApiResponses(
		[record('https://x.test/api/users', { jsonParse: true, parsedFields: { id: 'string', total: 'number', items: null } })],
		[{ url: 'https://x.test/api/users', expectedFields: { id: 'number', total: 'number', items: 'array' } }]
	);
	assert.equal(result.findings.length, 2); // id wrong type, items wrong type
	assert.ok(result.findings.some(f => f.evidence.field === 'id'));
	assert.ok(result.findings.some(f => f.evidence.field === 'items'));
	assert.equal(result.findings[0].evidence.body, undefined);
});

test('#24357: field validation skipped honestly when body metadata absent', () => {
	const result = validateApiResponses(
		[record('https://x.test/api/users')], // no jsonParse/parsedFields
		[{ url: 'https://x.test/api/users', expectedFields: { id: 'number' } }]
	);
	assert.equal(result.passed, 1); // metadata-only checks passed
	assert.equal(result.findings.length, 0);
	assert.equal(result.results[0].checks.fields.note, 'Field validation skipped — response body not captured (metadata-only validation).');
});

test('#24357: unobserved expectation is honest, not a failure', () => {
	const result = validateApiResponses(
		[record('https://x.test/api/other')],
		[{ url: 'https://x.test/api/users', expectedStatuses: [200] }]
	);
	assert.equal(result.results[0].status, 'not-observed');
	assert.equal(result.findings.length, 0);
	assert.match(result.results[0].note, /No matching request/);
});

test('#24357: query strings never break path matching (masked records)', () => {
	const result = validateApiResponses(
		[record('https://x.test/api/users?token=[masked]')],
		[{ url: 'https://x.test/api/users', expectedStatuses: [200] }]
	);
	assert.equal(result.observed, 1);
	assert.equal(result.passed, 1);
});

// ── #24929: inspectResponseMetadata sizes() parity ──────────────────────────
import { inspectResponseMetadata } from './apiValidation.js';

/** A fake Playwright Response with controllable headers/body/sizes. */
function fakeResponse({ headers = {}, body = '', sizesBody = null, sizesThrows = false } = {}) {
	const bodyBuf = Buffer.from(body, 'utf8');
	return {
		headers: () => headers,
		status: () => 200,
		body: async () => bodyBuf,
		request: () => ({
			sizes: async () => {
				if (sizesThrows) throw new Error('sizes unavailable');
				return { responseBodySize: sizesBody };
			},
		}),
	};
}

test('#24929: sizes() verified bodies carry verifiedVia=sizes (CDP parity)', async () => {
	const body = '{"id":1}';
	const out = await inspectResponseMetadata(fakeResponse({
		headers: { 'content-type': 'application/json', 'content-length': String(body.length) },
		body,
		sizesBody: body.length,
	}));
	assert.equal(out.jsonParse, true);
	assert.deepEqual(out.parsedFields, { id: 'number' });
	assert.equal(out.verifiedVia, 'sizes', 'authoritative CDP size check');
});

test('#24929: sizes() mismatch → honest gap (no field extraction)', async () => {
	const body = '{"id":1}';
	const out = await inspectResponseMetadata(fakeResponse({
		headers: { 'content-type': 'application/json', 'content-length': String(body.length) },
		body,
		sizesBody: 999, // header lies about the real size
	}));
	assert.equal(out.jsonParse, undefined, 'body never parsed on a size mismatch');
	assert.equal(out.parsedFields, undefined);
	assert.equal(out.verifiedVia, undefined);
});

test('#24929: sizes() unavailable → body-length fallback still works', async () => {
	const body = '{"id":1}';
	const out = await inspectResponseMetadata(fakeResponse({
		headers: { 'content-type': 'application/json', 'content-length': String(body.length) },
		body,
		sizesThrows: true,
	}));
	assert.equal(out.jsonParse, true);
	assert.equal(out.verifiedVia, 'body-length', 'fallback when sizes() fails');
});

test('#24929: non-JSON / oversized / compressed still refused before any body read', async () => {
	const nonJson = await inspectResponseMetadata(fakeResponse({
		headers: { 'content-type': 'text/html' },
		body: '<html></html>',
	}));
	assert.equal(nonJson.jsonParse, undefined);
	const compressed = await inspectResponseMetadata(fakeResponse({
		headers: { 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': '10' },
		body: 'x',
	}));
	assert.equal(compressed.jsonParse, undefined);
	const oversized = await inspectResponseMetadata(fakeResponse({
		headers: { 'content-type': 'application/json', 'content-length': '999999' },
		body: '{}',
	}));
	assert.equal(oversized.jsonParse, undefined);
});
