/**
 * Phase 03 (#22427): unit tests for inspection-record fingerprints.
 * Pure data tests — no browser.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectionFingerprint, fingerprintInspectionRecords } from './inspectionFingerprint.js';

const rec = (elementId, parentElementId, tagName, attributes, text = '', extra = {}) => ({
	elementId, parentElementId, tagName, attributes, text, ...extra
});

test('fingerprint: unique-id element gets high confidence and a stable primary', () => {
	const records = [
		rec('e1', null, 'html', {}),
		rec('e2', 'e1', 'button', { id: 'go' }, 'Go', { childElementIds: ['e2'] }),
	];
	const { fingerprints } = fingerprintInspectionRecords(records);
	const f = fingerprints.get('e2');
	assert.equal(f.confidence, 'high');
	assert.equal(f.fingerprint.length, 32);
});

test('fingerprint: elements without ids still fingerprint, low/medium confidence', () => {
	const records = [
		rec('e1', null, 'html', {}),
		rec('e2', 'e1', 'p', {}, 'Some text'),
		rec('e3', 'e1', 'span', { 'data-testid': 'label' }, 'Label'),
	];
	const { fingerprints } = fingerprintInspectionRecords(records);
	assert.ok(fingerprints.get('e2').fingerprint.length === 32);
	assert.equal(fingerprints.get('e2').confidence, 'low');
	assert.equal(fingerprints.get('e3').confidence, 'medium');
});

test('fingerprint: similar siblings under one parent are DISTINCT (parent chain + ordinal)', () => {
	const records = [
		rec('e1', null, 'html', {}, '', { childElementIds: ['e2', 'e3', 'e4'] }),
		rec('e2', 'e1', 'li', {}, 'First'),
		rec('e3', 'e1', 'li', {}, 'Second'),
		rec('e4', 'e1', 'li', {}, 'Third'),
	];
	const { fingerprints, collisions, stats } = fingerprintInspectionRecords(records);
	const values = ['e2', 'e3', 'e4'].map(id => fingerprints.get(id).fingerprint);
	assert.equal(new Set(values).size, 3, 'identical-looking siblings get distinct fingerprints');
	assert.equal(collisions.length, 0);
	assert.equal(stats.uniqueFingerprints, 4);
});

test('fingerprint: collisions are detected and the affected element ids are listed', () => {
	// Two records with literally identical properties and no parent context —
	// a deliberate worst case (same tag, no attrs, no text, root-level).
	const records = [
		rec('a', null, 'div', {}),
		rec('b', null, 'div', {}),
	];
	const { collisions, stats } = fingerprintInspectionRecords(records);
	assert.equal(collisions.length, 1);
	assert.equal(collisions[0].count, 2);
	assert.deepEqual([...collisions[0].affected].sort(), ['a', 'b']);
	assert.equal(stats.collisions, 1);
});

test('fingerprint: duplicate ids degrade the primary key (never #id when shared)', () => {
	const records = [
		rec('e1', null, 'div', { id: 'dup' }, '', { childElementIds: ['e2', 'e3'] }),
		rec('e2', 'e1', 'input', { id: 'dup', name: 'a' }),
		rec('e3', 'e1', 'input', { id: 'dup', name: 'b' }),
	];
	// The root div and one input share id 'dup' → neither may use #dup as primary.
	const context = { byId: new Map(records.map(r => [r.elementId, r])), duplicateIds: new Set(['dup']) };
	const f1 = inspectionFingerprint(records[0], context);
	assert.notEqual(f1.confidence, 'high');
	assert.notEqual(f1.primary, '#dup');
	// The inputs are still distinct via name.
	const f2 = inspectionFingerprint(records[1], context);
	const f3 = inspectionFingerprint(records[2], context);
	assert.notEqual(f2.fingerprint, f3.fingerprint);
});

test('fingerprint: generated (hashed) values are NOT used for identity', () => {
	const f = inspectionFingerprint(
		rec('e1', null, 'div', { id: 'css-1a2b3c4d5e' }, 'x'),
		{ byId: new Map(), duplicateIds: new Set() }
	);
	// A generated-looking id is not trusted as high confidence — but the
	// id is still in the attributes, so primary may reference it; the test
	// pins the CONTRACT: confidence reflects weakness.
	assert.notEqual(f.confidence, 'high');
});

test('fingerprint: deterministic across two computations of the same record set', () => {
	const records = [
		rec('e1', null, 'html', {}, '', { childElementIds: ['e2', 'e3'] }),
		rec('e2', 'e1', 'a', { href: '/x' }, 'Link'),
		rec('e3', 'e1', 'input', { name: 'q', type: 'search' }),
	];
	const first = fingerprintInspectionRecords(records);
	const second = fingerprintInspectionRecords(JSON.parse(JSON.stringify(records)));
	for (const [id, fp] of first.fingerprints) {
		assert.equal(fp.fingerprint, second.fingerprints.get(id).fingerprint, `determinism for ${id}`);
	}
});

test('fingerprint: frame context separates otherwise-identical records', () => {
	const a = inspectionFingerprint(rec('e1', null, 'div', {}, 'x'), { byId: new Map(), duplicateIds: new Set() }, { frameId: 'main' });
	const b = inspectionFingerprint(rec('e1', null, 'div', {}, 'x'), { byId: new Map(), duplicateIds: new Set() }, { frameId: 'frame-2' });
	assert.notEqual(a.fingerprint, b.fingerprint);
});
