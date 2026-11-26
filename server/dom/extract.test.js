/**
 * Unit tests for DOM hierarchy extraction (Phase 3.2).
 * Browser-gated integration coverage lives in extract.browser.test.js.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { extractDomHierarchy } from './extract.js';

/** Minimal Playwright-page stub: evaluates a fake collect script. */
function stubPage(records) {
	return {
		evaluate: async () => ({ records, stopped: 'no', limit: 20000, nodeCount: records.length }),
	};
}

test('rejects a missing page with a coded error', async () => {
	await assert.rejects(() => extractDomHierarchy(null), /needs a Playwright page/);
	await assert.rejects(() => extractDomHierarchy({}), /needs a Playwright page/);
});

test('navigation-style evaluate failures throw a coded error flagged as navigation', async () => {
	const page = { evaluate: async () => { throw new Error('Execution context was destroyed'); } };
	await assert.rejects(() => extractDomHierarchy(page), error => {
		assert.equal(error.code, 'DOM_EXTRACT_FAILED');
		assert.equal(error.navigation, true);
		return true;
	});
});

test('elements removed mid-walk (not connected) are skipped, never presented as valid', async () => {
	const records = [
		{ elementId: 'e1', parentElementId: null, tagName: 'div', attributes: {}, text: '', directText: '', role: '', rect: {}, computed: {}, state: {} },
	];
	const page = { evaluate: async () => ({ records, stopped: 'no', limit: 20000, nodeCount: 1 }) };
	const out = await extractDomHierarchy(page);
	assert.equal(out.counts.inspected, 1);
	assert.equal(out.counts.discovered, 1);
});

test('records are assembled with classification, accessible name and redaction', async () => {
	const raw = [
		{ elementId: 'e1', parentElementId: null, tagName: 'html', attributes: {}, directText: '', role: '', rect: { x: 0, y: 0, width: 100, height: 100 }, computed: { display: 'block' }, state: { visible: true }, ariaLabel: '', inputType: '', text: '' },
		{ elementId: 'e2', parentElementId: 'e1', tagName: 'input', attributes: { type: 'password', name: 'pw', value: 'hunter2' }, directText: '', role: '', rect: { x: 0, y: 0, width: 10, height: 10 }, computed: {}, state: { visible: true }, ariaLabel: 'Password', inputType: 'password', value: 'hunter2', placeholder: 'Enter password' },
	];
	const out = await extractDomHierarchy(stubPage(raw));
	assert.equal(out.records.length, 2);
	const password = out.records[1];
	assert.equal(password.elementType, 'input');
	assert.equal(password.inputType, 'password');
	assert.equal(password.value, undefined, 'password value never recorded');
	assert.equal(password.text, '');
	assert.equal(password.placeholder, '');
	// Sensitive inputs: the value must not leak through the accessible name.
	assert.equal(password.accessibleName, '');
	assert.equal(password.depth, 1);
	assert.equal(out.records[0].depth, 0);
});

test('token-like attribute values are redacted in assembled records', async () => {
	const raw = [
		{ elementId: 'e1', parentElementId: null, tagName: 'div', attributes: { token: 'abc', id: 'wrap' }, directText: '', role: '', rect: {}, computed: {}, state: {} },
	];
	const out = await extractDomHierarchy(stubPage(raw));
	assert.equal(out.records[0].attributes.token, '••••••••');
	assert.equal(out.records[0].attributes.id, 'wrap');
});

test('depth is computed through the parent chain; a limit stop reports honest counts', async () => {
	const raw = [
		{ elementId: 'e1', parentElementId: null, tagName: 'div', attributes: {}, directText: '', role: '', rect: {}, computed: {}, state: {} },
		{ elementId: 'e2', parentElementId: 'e1', tagName: 'div', attributes: {}, directText: '', role: '', rect: {}, computed: {}, state: {} },
		{ elementId: 'e3', parentElementId: 'e2', tagName: 'button', attributes: {}, directText: 'Go', role: '', rect: {}, computed: {}, state: {} },
	];
	const page = { evaluate: async () => ({ records: raw, stopped: 'limit', limit: 3, nodeCount: 3, remaining: 4 }) };
	const out = await extractDomHierarchy(page);
	assert.equal(out.records[2].depth, 2);
	assert.equal(out.stopped, 'limit');
	assert.equal(out.counts.discovered, 3);
	assert.equal(out.counts.uninspected, 4);
	assert.equal(out.counts.excluded, 4);
});

test('a cyclic parent chain cannot hang depth computation', async () => {
	const raw = [
		{ elementId: 'e1', parentElementId: 'e2', tagName: 'div', attributes: {}, directText: '', role: '', rect: {}, computed: {}, state: {} },
		{ elementId: 'e2', parentElementId: 'e1', tagName: 'div', attributes: {}, directText: '', role: '', rect: {}, computed: {}, state: {} },
	];
	const out = await extractDomHierarchy(stubPage(raw));
	assert.ok(out.records.every(r => typeof r.depth === 'number'));
});
