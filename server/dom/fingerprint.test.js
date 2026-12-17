'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';
import { elementFingerprint, fingerprintSnapshot } from './fingerprint.js';

/** Minimal element record helper (Phase 4.1 decoded shape). */
function element(overrides = {}) {
	return {
		nodeIndex: 0,
		frameId: 'main',
		backendNodeId: null,
		parentIndex: null,
		nodeName: 'BUTTON',
		nodeType: 1,
		attributes: { id: 'btn' },
		nodeValue: null,
		textValue: null,
		inputValue: null,
		inputChecked: null,
		bounds: null,
		styles: {},
		...overrides,
	};
}

function documentOf(elements, { frameId = 'main', documentURL = 'https://x.test/page' } = {}) {
	return { frameId, documentURL, title: 'T', elements };
}

test('primary fingerprint prefers a unique id with high confidence', () => {
	const fingerprint = elementFingerprint(element({ nodeIndex: 1, attributes: { id: 'submit' } }));
	assert.equal(fingerprint.primary, '#submit');
	assert.equal(fingerprint.confidence, 'high');
	assert.ok(fingerprint.hash.length === 32);
});

test('duplicate ids degrade the primary to structural (honest confidence)', () => {
	const elements = [
		element({ nodeIndex: 0, attributes: { id: 'dup' } }),
		element({ nodeIndex: 1, attributes: { id: 'dup' } }),
	];
	const snap = fingerprintSnapshot({ documents: [documentOf(elements)] });
	assert.equal(snap.documents[0].duplicateIds.size, 1);
	assert.ok(snap.documents[0].duplicateIds.has('dup'));
	// No element claims the #dup primary — the fingerprint fell back
	for (const el of snap.documents[0].elements) {
		assert.notEqual(el.fingerprint.primary, '#dup');
		assert.equal(el.fingerprint.confidence, 'low');
	}
});

test('data-testid and name produce medium-confidence primaries', () => {
	const byTestId = elementFingerprint(element({ attributes: { 'data-testid': 'login-btn' } }));
	assert.equal(byTestId.primary, 'BUTTON[data-testid="login-btn"]');
	assert.equal(byTestId.confidence, 'medium');
	const byName = elementFingerprint(element({ attributes: { name: 'email' } }));
	assert.equal(byName.primary, 'BUTTON[name="email"]');
});

test('generated class hashes never enter the fingerprint identity', () => {
	const fingerprint = elementFingerprint(element({ attributes: { id: 'css-1q2w3e4r5t' } }));
	// The id looks generated: identity excludes it, primary falls back
	assert.ok(fingerprint.primary === null || !fingerprint.primary.includes('css-1q2w3e4r5t'));
});

test('parent chain and sibling ordinal distinguish identical siblings', () => {
	const parent = element({ nodeIndex: 0, nodeName: 'UL', attributes: {} });
	const first = element({ nodeIndex: 1, parentIndex: 0, attributes: {} });
	const second = element({ nodeIndex: 2, parentIndex: 0, attributes: {} });
	const elements = [parent, first, second];
	const index = new Map(elements.map(el => [el.nodeIndex, el]));
	const fp1 = elementFingerprint(first, { elements, index, duplicateIds: new Set() });
	const fp2 = elementFingerprint(second, { elements, index, duplicateIds: new Set() });
	assert.notEqual(fp1.secondary, fp2.secondary);
	assert.match(fp1.secondary, /UL/);
	assert.match(fp1.secondary, /BUTTON\[0\/2\]/);
	assert.match(fp2.secondary, /BUTTON\[1\/2\]/);
});

test('parent chain is bounded and cycle-safe', () => {
	const a = element({ nodeIndex: 0, attributes: {} });
	const b = element({ nodeIndex: 1, parentIndex: 0, attributes: {} });
	a.parentIndex = 1; // cycle: a -> b -> a
	const elements = [a, b];
	const index = new Map(elements.map(el => [el.nodeIndex, el]));
	const fingerprint = elementFingerprint(a, { elements, index, duplicateIds: new Set() }, { maxParentDepth: 8 });
	// no infinite loop; chain bounded
	assert.ok(typeof fingerprint.secondary === 'string');
});

test('fingerprints ignore backendNodeId (temporary CDP node ids never identity)', () => {
	const one = elementFingerprint(element({ nodeIndex: 0, backendNodeId: 101 }));
	const two = elementFingerprint(element({ nodeIndex: 0, backendNodeId: 999 }));
	assert.equal(one.hash, two.hash);
	assert.equal(one.secondary, two.secondary);
});

test('frameId participates in the hash', () => {
	const one = elementFingerprint(element({ nodeIndex: 0 }), null, { frameId: 'main' });
	const two = elementFingerprint(element({ nodeIndex: 0 }), null, { frameId: 'iframe-1' });
	assert.notEqual(one.hash, two.hash);
});

test('text slice caps at 80 chars and collapses whitespace', () => {
	const long = 'a'.repeat(200);
	const fingerprint = elementFingerprint(element({ nodeIndex: 0, textValue: long }));
	assert.ok(fingerprint.secondary.includes('a'.repeat(80)));
	assert.ok(!fingerprint.secondary.includes('a'.repeat(81)));
});

test('fingerprintSnapshot bulk-annotates every element of every document', () => {
	const snap = fingerprintSnapshot({ documents: [
		documentOf([element({ nodeIndex: 0, attributes: { id: 'a' } })]),
		documentOf([element({ nodeIndex: 0, attributes: { id: 'b' } })], { frameId: 'iframe-1' }),
	] });
	assert.equal(snap.documents.length, 2);
	for (const doc of snap.documents) {
		for (const el of doc.elements) {
			assert.ok(el.fingerprint);
			assert.ok(el.fingerprint.hash);
			assert.ok(Object.isFrozen(el));
		}
		assert.ok(Object.isFrozen(doc.elements));
	}
});
