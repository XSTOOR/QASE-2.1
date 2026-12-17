'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyChanges, CLASSIFICATIONS } from './changeClassify.js';

function change(overrides = {}) {
	return {
		changeType: 'attribute-change',
		frameId: 'main',
		fingerprint: { primary: '#form', secondary: 'FORM||main', hash: 'abc', confidence: 'high' },
		matchConfidence: 'high',
		changedProperties: ['aria-pressed'],
		details: [{ attributeName: 'aria-pressed', previousValue: 'false', newValue: 'true' }],
		appliedRules: [],
		...overrides,
	};
}

test('click on the changed element classifies as expected with recorded evidence', () => {
	const result = classifyChanges([change()], { action: 'click #form', expected: 'the form collapses', testStep: 'step 3' });
	assert.equal(result.changes[0].classification, 'expected');
	assert.equal(result.changes[0].classificationRule.id, 'step-relevant-target-change');
	assert.ok(result.changes[0].classificationRule.reason);
});

test('removal in an unrelated region classifies as unexpected', () => {
	const removal = change({
		changeType: 'removed',
		fingerprint: { primary: '#unrelated-panel', secondary: 'DIV||main', hash: 'x', confidence: 'high' },
		previousValue: { attributes: { id: 'unrelated-panel' }, parentIndex: 0 },
		newValue: null,
	});
	const result = classifyChanges([removal], { action: 'click #submit-btn', testStep: 'step 4' });
	assert.equal(result.changes[0].classification, 'unexpected');
});

test('link href emptied classifies as unexpected (broken navigation shape)', () => {
	const hrefChange = change({
		changeType: 'attribute-change',
		fingerprint: { primary: 'A[href="/next"]', secondary: 'A||main', hash: 'y', confidence: 'low' },
		details: [{ attributeName: 'href', previousValue: '/next', newValue: '' }],
	});
	const result = classifyChanges([hrefChange], { action: 'click #next-link', testStep: 'step 5' });
	assert.equal(result.changes[0].classification, 'unexpected');
	assert.equal(result.changes[0].classificationRule.id, 'empty-href-navigation-change');
});

test('noise-shaped attribute deltas with applied rules classify as informational', () => {
	const sessionChange = change({
		fingerprint: { primary: null, secondary: 'DIV|s|main', hash: 'z', confidence: 'low' },
		appliedRules: ['random-id-value'],
		details: [{ attributeName: 'data-session', previousValue: 'aaaabbbbccccddddeeee', newValue: 'ffffgggghhhhiiiijjjj', appliedRules: ['random-id-value'] }],
	});
	const result = classifyChanges([sessionChange], { action: 'click #toggle', testStep: 'step 2' });
	assert.equal(result.changes[0].classification, 'informational');
});

test('no sufficient evidence → uncertain (the default, never a guess)', () => {
	const mysterious = change({
		changeType: 'text-change',
		fingerprint: { primary: null, secondary: 'SPAN|status|main', hash: 'z', confidence: 'low' },
		changedProperties: ['text'],
		previousValue: 'Ready',
		newValue: 'Processing',
		appliedRules: [],
	});
	const result = classifyChanges([mysterious], { action: null, testStep: 'checkpoint' });
	assert.equal(result.changes[0].classification, 'uncertain');
	assert.equal(result.changes[0].classificationRule.id, 'insufficient-evidence');
});

test('missing step context leaves everything uncertain (except noise rules)', () => {
	const plain = change({ appliedRules: [], fingerprint: { primary: null, secondary: 'DIV|x|main', hash: 'h', confidence: 'low' } });
	const noisy = change({ fingerprint: { primary: null, secondary: 'DIV|n|main', hash: 'n', confidence: 'low' }, details: [{ attributeName: 'data-session', previousValue: 'a', newValue: 'b', appliedRules: ['random-id-value'] }], appliedRules: ['random-id-value'] });
	const result = classifyChanges([plain, noisy], {});
	assert.equal(result.changes[0].classification, 'uncertain');
	assert.equal(result.changes[1].classification, 'informational');
});

test('navigation action with document-replacement shape classifies additions as expected', () => {
	const many = [];
	for (let i = 0; i < 12; i++) {
		many.push(change({ changeType: i < 6 ? 'removed' : 'added', fingerprint: { primary: `#n${i}`, secondary: `DIV|n${i}|main`, hash: `h${i}`, confidence: 'medium' }, previousValue: i < 6 ? { attributes: { id: `n${i}` } } : null, newValue: i >= 6 ? { attributes: { id: `n${i}` } } : null }));
	}
	const result = classifyChanges(many, { action: 'navigate /dashboard', testStep: 'step 1' });
	// All removals/additions in a replacement shape with a navigation action
	for (const classified of result.changes) {
		assert.equal(classified.classification, 'expected');
	}
});

test('one action producing many modified changes classifies per change', () => {
	const modified = [
		change({ fingerprint: { primary: '#form', secondary: 'FORM|f|main', hash: 'a', confidence: 'high' } }),
		change({ changeType: 'class-change', fingerprint: { primary: '#form-submit', secondary: 'BUTTON|s|main', hash: 'b', confidence: 'high' }, changedProperties: ['class'], details: [{ attributeName: 'class', previousValue: 'btn', newValue: 'btn active' }] }),
		change({ changeType: 'text-change', fingerprint: { primary: '#form-status', secondary: 'SPAN|t|main', hash: 'c', confidence: 'high' }, previousValue: '', newValue: 'Saved', changedProperties: ['text'] }),
	];
	const result = classifyChanges(modified, { action: 'click #form', expected: 'form shows saved status', testStep: 'step 6' });
	assert.equal(result.counts.expected, 3);
});

test('classification counts aggregate the four categories', () => {
	const result = classifyChanges([
		change(), // expected via click #form
		change({ changeType: 'removed', fingerprint: { primary: '#other', secondary: 'DIV|o|main', hash: 'd', confidence: 'low' }, previousValue: { attributes: { id: 'other' } }, newValue: null }),
		change({ fingerprint: { primary: null, secondary: 'DIV|n|main', hash: 'n', confidence: 'low' }, details: [{ attributeName: 'data-session', previousValue: 'a', newValue: 'b', appliedRules: ['random-id-value'] }], appliedRules: ['random-id-value'] }),
		change({ changeType: 'text-change', fingerprint: { primary: null, secondary: 'SPAN|s|main', hash: 'e', confidence: 'low' }, previousValue: 'a', newValue: 'b' }),
	], { action: 'click #form', testStep: 'x' });
	assert.equal(result.counts.expected, 1);
	assert.equal(result.counts.unexpected, 1);
	assert.equal(result.counts.informational, 1);
	assert.equal(result.counts.uncertain, 1);
	assert.equal(result.counts.expected + result.counts.unexpected + result.counts.informational + result.counts.uncertain, 4);
});

test('CLASSIFICATIONS exposes the four values', () => {
	assert.deepEqual([...CLASSIFICATIONS], ['expected', 'unexpected', 'informational', 'uncertain']);
});

test('classification never mutates the original change records', () => {
	const original = change();
	const frozen = Object.freeze({ ...original });
	classifyChanges([original], { action: 'click #form' });
	assert.deepEqual(Object.keys(original).sort(), Object.keys(frozen).sort());
});
