/**
 * Unit tests for identification diagnostics (Phase 3.3).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { identificationDiagnostics } from './diagnostics.js';

const record = (over = {}) => ({
	elementId: 'e1', tagName: 'button', elementType: 'button',
	attributes: {}, text: 'Go', accessibleName: 'Go', aria: {}, ...over,
});

test('duplicate ids are reported with every involved element id', () => {
	const observations = identificationDiagnostics([
		record({ elementId: 'a', attributes: { id: 'dupe' } }),
		record({ elementId: 'b', attributes: { id: 'dupe' } }),
		record({ elementId: 'c', attributes: { id: 'solo' } }),
	]);
	const dupes = observations.filter(o => o.kind === 'duplicate-id');
	assert.equal(dupes.length, 1);
	assert.deepEqual(dupes[0].elementIds, ['a', 'b']);
	assert.equal(dupes[0].severity, 'high');
});

test('empty ids and missing accessible names on interactive elements are reported', () => {
	const observations = identificationDiagnostics([
		record({ elementId: 'a', attributes: { id: '' } }),
		record({ elementId: 'b', accessibleName: '', text: '' }),
		record({ elementId: 'c', tagName: 'p', elementType: 'text', accessibleName: '' }),
	]);
	assert.ok(observations.some(o => o.kind === 'empty-id' && o.elementIds[0] === 'a'));
	const missing = observations.filter(o => o.kind === 'missing-accessible-name');
	assert.equal(missing.length, 1, 'interactive without name flagged, plain text not');
	assert.equal(missing[0].elementIds[0], 'b');
	assert.equal(missing[0].severity, 'medium');
});

test('ambiguous and invalid selectors from validation are reported with counts', () => {
	const observations = identificationDiagnostics([
		record({ elementId: 'a', cssSelector: '.btn' }),
		record({ elementId: 'b', cssSelector: '#gone' }),
	], new Map([['a', { css: 4 }], ['b', { css: 0 }]]));
	const ambiguous = observations.find(o => o.kind === 'ambiguous-selector');
	assert.equal(ambiguous.elementIds[0], 'a');
	assert.match(ambiguous.reason, /4 elements/);
	const invalid = observations.find(o => o.kind === 'invalid-selector');
	assert.equal(invalid.elementIds[0], 'b');
	assert.equal(invalid.severity, 'high');
});

test('generated classnames and generated data-attribute values are flagged unstable', () => {
	const observations = identificationDiagnostics([
		record({ elementId: 'a', attributes: { class: 'btn css-1q2w3e4r5' } }),
		record({ elementId: 'b', attributes: { 'data-v-a1b2c3d': 'f3c9d4e8a7' } }),
		record({ elementId: 'c', attributes: { class: 'btn' } }),
	]);
	const unstable = observations.filter(o => o.kind === 'unstable-selector-dependency');
	assert.ok(unstable.some(o => o.elementIds[0] === 'a'));
	assert.ok(unstable.some(o => o.elementIds[0] === 'b'));
	assert.ok(!unstable.some(o => o.elementIds[0] === 'c'));
	assert.equal(unstable[0].severity, 'low');
});

test('elements with no unique identifier and ambiguous selectors are not uniquely identifiable', () => {
	const observations = identificationDiagnostics([
		record({ elementId: 'a', attributes: {}, accessibleName: '', text: '' }),
		record({ elementId: 'b', attributes: { 'data-test': 'go' } }),
	], new Map([['a', { css: 3 }], ['b', { css: 1 }]]));
	const not = observations.find(o => o.kind === 'not-uniquely-identifiable');
	assert.ok(not, 'anonymous ambiguous element flagged');
	assert.equal(not.elementIds[0], 'a');
});

test('a healthy page yields no observations (passive, record-only)', () => {
	const observations = identificationDiagnostics([
		record({ elementId: 'a', attributes: { id: 'go' } }),
		record({ elementId: 'b', tagName: 'a', elementType: 'link', attributes: { id: 'l1' }, accessibleName: 'Docs' }),
	], new Map([['a', { css: 1 }], ['b', { css: 1 }]]));
	assert.deepEqual(observations, []);
});
