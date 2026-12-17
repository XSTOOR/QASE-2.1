/**
 * Unit tests for DOM element classification (Phase 3.2).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyElement, ELEMENT_TYPES } from './classify.js';

test('tags map to the Requirement-2 taxonomy', () => {
	const cases = [
		[{ tagName: 'a' }, 'link'],
		[{ tagName: 'button' }, 'button'],
		[{ tagName: 'input', attributes: {} }, 'input'],
		[{ tagName: 'input', attributes: { type: 'checkbox' } }, 'checkbox'],
		[{ tagName: 'input', attributes: { type: 'radio' } }, 'radio'],
		[{ tagName: 'input', attributes: { type: 'password' } }, 'input'],
		[{ tagName: 'select' }, 'select'],
		[{ tagName: 'option' }, 'option'],
		[{ tagName: 'form' }, 'form'],
		[{ tagName: 'table' }, 'table'],
		[{ tagName: 'th' }, 'table-cell'],
		[{ tagName: 'img' }, 'image'],
		[{ tagName: 'textarea' }, 'textarea'],
		[{ tagName: 'ul' }, 'list'],
		[{ tagName: 'li' }, 'listitem'],
		[{ tagName: 'dialog' }, 'dialog'],
		[{ tagName: 'video' }, 'media'],
		[{ tagName: 'iframe' }, 'iframe'],
		[{ tagName: 'h2' }, 'heading'],
		[{ tagName: 'p' }, 'text'],
	];
	for (const [input, expected] of cases) assert.equal(classifyElement(input), expected, JSON.stringify(input));
});

test('ARIA role overrides the tag mapping (author intent wins)', () => {
	assert.equal(classifyElement({ tagName: 'div', role: 'button' }), 'button');
	assert.equal(classifyElement({ tagName: 'div', role: 'link' }), 'link');
	assert.equal(classifyElement({ tagName: 'div', role: 'checkbox' }), 'checkbox');
	assert.equal(classifyElement({ tagName: 'div', role: 'dialog' }), 'dialog');
	assert.equal(classifyElement({ tagName: 'div', role: 'tab' }), 'tab');
	assert.equal(classifyElement({ tagName: 'span', role: 'menu' }), 'menu');
	assert.equal(classifyElement({ tagName: 'span', role: 'menuitem' }), 'menuitem');
	assert.equal(classifyElement({ tagName: 'div', role: 'option' }), 'option');
});

test('menu and tab structures classify through tags and roles', () => {
	assert.equal(classifyElement({ tagName: 'menu' }), 'menu');
	assert.equal(classifyElement({ tagName: 'ul', role: 'menubar' }), 'menu');
	assert.equal(classifyElement({ tagName: 'div', role: 'tablist' }), 'menu');
	assert.equal(classifyElement({ tagName: 'div', role: 'tabpanel' }), 'tabpanel');
});

test('unknown tag with interactive semantics classifies as custom-interactive', () => {
	assert.equal(classifyElement({ tagName: 'my-widget', role: 'button' }), 'button', 'explicit role wins even for unknown tags');
	assert.equal(classifyElement({ tagName: 'x-toggle', attributes: { tabindex: '0' } }), 'custom-interactive');
	assert.equal(classifyElement({ tagName: 'x-item', role: 'menuitem' }), 'menuitem', 'explicit menuitem role wins');
	assert.equal(classifyElement({ tagName: 'x-dock', role: 'menuitem' }), 'menuitem');
	assert.equal(classifyElement({ tagName: 'my-thing' }), 'generic');
	assert.equal(classifyElement({ tagName: 'x-static' }), 'generic');
});

test('known custom framework tags fall to generic when not interactive', () => {
	assert.equal(classifyElement({ tagName: 'div' }), 'container');
	assert.equal(classifyElement({ tagName: 'span', role: 'none' }), 'generic');
	assert.equal(classifyElement({ tagName: 'span', role: 'presentation' }), 'generic');
});

test('the full taxonomy is exposed and frozen', () => {
	assert.ok(Object.isFrozen(ELEMENT_TYPES));
	for (const type of ['button', 'link', 'input', 'form', 'select', 'checkbox', 'radio', 'table', 'image', 'menu', 'tab', 'dialog', 'custom-interactive', 'textarea', 'iframe']) {
		assert.ok(ELEMENT_TYPES.includes(type), `taxonomy missing ${type}`);
	}
});
