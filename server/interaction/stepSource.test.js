/**
 * Unified interaction engine — step-source converter tests (#25103 Phase 2).
 * Run: node --test server/interaction/stepSource.test.js
 */
'use strict';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stepsFromInventory, verbsForElement, MUTATING_VERBS } from './stepSource.js';

function descriptor(overrides = {}) {
	return {
		elementId: 'el-1',
		tagName: 'button',
		elementType: 'button',
		accessibleName: 'Save',
		cssSelector: '#save',
		xpathSelector: null,
		frameId: 'main',
		pageUrl: 'https://x.test/',
		visibilityState: 'visible',
		enabled: true,
		disabled: false,
		readonly: false,
		attributes: {},
		text: 'Save',
		options: null,
		...overrides
	};
}

test('button → click + hover steps with locator and label', () => {
	const steps = stepsFromInventory([descriptor()]);
	assert.equal(steps.length, 2);
	assert.deepEqual(steps.map(s => s.verb), ['click', 'hover']);
	assert.equal(steps[0].locator, '#save');
	assert.equal(steps[0].label, 'Save');
	assert.equal(steps[0].frame, 'main');
	assert.equal(steps[0].element.elementId, 'el-1');
});

test('text-input → fill + type with synthetic value honoring maxlength', () => {
	const steps = stepsFromInventory([descriptor({
		tagName: 'input',
		elementType: 'text-input',
		cssSelector: '#name',
		attributes: { maxlength: '10' }
	})]);
	assert.deepEqual(steps.map(s => s.verb), ['fill', 'type']);
	assert.ok(steps[0].input.length <= 10);
	assert.ok(steps[0].input.startsWith('interactio')); // 'interaction-test-value'.slice(0, 10)
	assert.equal(steps[1].input, 'a');
});

test('fill step is dropped when pattern cannot be satisfied (no guessed value)', () => {
	const steps = stepsFromInventory([descriptor({
		tagName: 'input',
		elementType: 'text-input',
		cssSelector: '#zip',
		attributes: { pattern: '^[0-9]{5}$' }
	})]);
	assert.deepEqual(steps.map(s => s.verb), ['type']);
});

test('select uses a REAL option value; no options → select dropped honestly', () => {
	const withOptions = stepsFromInventory([descriptor({
		tagName: 'select', elementType: 'select', cssSelector: '#sel', options: ['alpha', 'beta']
	})]);
	assert.equal(withOptions.find(s => s.verb === 'select').input, 'alpha');
	const withoutOptions = stepsFromInventory([descriptor({
		tagName: 'select', elementType: 'select', cssSelector: '#sel', options: null
	})]);
	assert.equal(withoutOptions.find(s => s.verb === 'select'), undefined);
});

test('read mode keeps only non-mutating verbs (sqa/founder constraint)', () => {
	const input = descriptor({
		tagName: 'input', elementType: 'text-input', cssSelector: '#name', attributes: {}
	});
	const readOnly = stepsFromInventory([input], { readOnly: true });
	assert.deepEqual(readOnly.map(s => s.verb), []);
	const button = stepsFromInventory([descriptor()], { readOnly: true });
	assert.deepEqual(button.map(s => s.verb), ['click', 'hover']); // click of a plain button is non-mutating per READ verb policy
	for (const step of readOnly) assert.ok(!MUTATING_VERBS.has(step.verb));
});

test('disabled/hidden/locator-less elements are excluded honestly', () => {
	assert.equal(stepsFromInventory([descriptor({ disabled: true, enabled: false })]).length, 0);
	assert.equal(stepsFromInventory([descriptor({ visibilityState: 'hidden' })]).length, 0);
	assert.equal(stepsFromInventory([descriptor({ cssSelector: null, xpathSelector: null, shadowHostSelector: null })]).length, 0);
});

test('maxSteps budget truncates the step list', () => {
	const descriptors = range(30).map(i => descriptor({ elementId: `el-${i}`, cssSelector: `#el${i}` }));
	const steps = stepsFromInventory(descriptors, { maxSteps: 5 });
	assert.equal(steps.length, 5);
});

function range(n) { return Array.from({ length: n }, (_, i) => i); }

test('verbsForElement: password/file inputs are focus-only (never typed into)', () => {
	assert.deepEqual(verbsForElement(descriptor({ elementType: 'password-input' })), ['focus']);
	assert.deepEqual(verbsForElement(descriptor({ elementType: 'file-input' })), ['focus']);
});
