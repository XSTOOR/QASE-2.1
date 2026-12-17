import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildInteractiveInventory, functionalType, defaultDescriptorFor, actionableCount } from './inventory.js';

/** Minimal Phase 3-shaped record helper. */
function record(overrides = {}) {
	return {
		elementId: 'e1',
		parentElementId: null,
		tagName: 'div',
		elementType: 'container',
		attributes: {},
		text: '',
		cssSelector: 'div',
		xpathSelector: '//div',
		rect: { x: 0, y: 0, width: 10, height: 10 },
		visibilityState: 'visible',
		interactionState: { visible: true, enabled: true, readonly: false, required: false },
		selectorReliability: { score: 'high', strategy: 'id' },
		inspectionStatus: 'completed',
		timestamp: new Date().toISOString(),
		_accessibleName: '',
		...overrides,
	};
}

test('a div with onclick and no semantics is NOT interactive', () => {
	const { inventory, excluded } = buildInteractiveInventory({ elements: [record({ attributes: { onclick: 'doThing()' } })] });
	assert.equal(inventory.length, 0);
	assert.equal(excluded.length, 1);
	assert.match(excluded[0].reason, /not-interactive/);
});

test('an aria-role button div IS interactive', () => {
	const { inventory } = buildInteractiveInventory({ elements: [record({ attributes: { role: 'button' } })] });
	assert.equal(inventory.length, 1);
	assert.equal(inventory[0].elementType, 'button');
});

test('native controls classify by tag and input type', () => {
	const { inventory } = buildInteractiveInventory({ elements: [
		record({ elementId: 'e2', tagName: 'button', elementType: 'button' }),
		record({ elementId: 'e3', tagName: 'a', elementType: 'link', attributes: { href: '/home' } }),
		record({ elementId: 'e4', tagName: 'input', elementType: 'input', attributes: { type: 'text' } }),
		record({ elementId: 'e5', tagName: 'input', elementType: 'checkbox', attributes: { type: 'checkbox' } }),
		record({ elementId: 'e6', tagName: 'input', elementType: 'radio', attributes: { type: 'radio' } }),
		record({ elementId: 'e7', tagName: 'select', elementType: 'select' }),
		record({ elementId: 'e8', tagName: 'textarea', elementType: 'textarea' }),
		record({ elementId: 'e9', tagName: 'form', elementType: 'form' }),
	] });
	const types = inventory.map(entry => entry.elementType);
	assert.deepEqual(types.sort(), ['button', 'checkbox', 'form', 'link', 'radio', 'select', 'text-input', 'textarea']);
});

test('a bare a without href is a link-button, never automatically broken', () => {
	assert.equal(functionalType({ tagName: 'a' }), 'link-button');
	assert.equal(functionalType({ tagName: 'a', attributes: { href: '#menu' } }), 'link');
});

test('password inputs are interactive but their values never enter the inventory', () => {
	const { inventory } = buildInteractiveInventory({ elements: [record({
		tagName: 'input', elementType: 'input', attributes: { type: 'password', name: 'pw' }, value: 'sekret',
	})] });
	assert.equal(inventory.length, 1);
	assert.equal(inventory[0].elementType, 'password-input');
	assert.equal(inventory[0].value, null);
});

test('hidden inputs are never inventory', () => {
	assert.equal(functionalType({ tagName: 'input', attributes: { type: 'hidden' } }), null);
});

test('tab and dialog roles map to interaction types', () => {
	assert.equal(functionalType({ tagName: 'div', role: 'tab' }), 'tab');
	assert.equal(functionalType({ tagName: 'div', role: 'dialog' }), 'dialog-control');
	assert.equal(functionalType({ tagName: 'div', role: 'menuitem' }), 'menu-item');
});

test('descriptor carries the full Requirement-1 field list', () => {
	const [descriptor] = buildInteractiveInventory({ elements: [record({
		tagName: 'button', elementType: 'button', attributes: { id: 'go' }, _accessibleName: 'Go',
		parentElementId: 'e0', childElementIds: ['e9'], pageUrl: 'https://x.test/page', frameId: 'f1',
	})] }).inventory;
	for (const field of [
		'elementId', 'tagName', 'elementType', 'role', 'accessibleName', 'cssSelector', 'xpathSelector',
		'parentElementId', 'childElementIds', 'pageUrl', 'frameId', 'visibilityState', 'enabled',
		'readonly', 'required', 'checkedOrSelected', 'confidence',
	]) {
		assert.ok(field in descriptor, `descriptor missing ${field}`);
	}
	assert.equal(descriptor.accessibleName, 'Go');
});

test('disabled controls still appear in inventory (state testing is the point)', () => {
	const { inventory } = buildInteractiveInventory({ elements: [record({
		tagName: 'button', elementType: 'button', interactionState: { visible: true, enabled: false, disabled: true },
	})] });
	assert.equal(inventory.length, 1);
	assert.equal(inventory[0].disabled, true);
	assert.equal(inventory[0].enabled, false);
});

test('selector reliability drives identification confidence', () => {
	const { inventory } = buildInteractiveInventory({ elements: [
		record({ elementId: 'hi', tagName: 'button', selectorReliability: { score: 'high' } }),
		record({ elementId: 'mid', tagName: 'button', selectorReliability: { score: 'medium' } }),
		record({ elementId: 'lo', tagName: 'button', selectorReliability: { score: 'low', reason: 'ambiguous' } }),
		record({ elementId: 'bad', tagName: 'button', selectorReliability: { score: 'low', reason: 'invalid' } }),
	] });
	const byId = Object.fromEntries(inventory.map(e => [e.elementId, e.confidence]));
	assert.equal(byId.hi, 'high');
	assert.equal(byId.mid, 'medium');
	assert.equal(byId.lo, 'medium');
	assert.equal(byId.bad, 'low');
});

test('actionableCount counts locatable elements', () => {
	const { inventory } = buildInteractiveInventory({ elements: [
		record({ elementId: 'a', tagName: 'button', cssSelector: '#a' }),
		record({ elementId: 'b', tagName: 'button', cssSelector: '', xpathSelector: '' }),
	] });
	assert.equal(actionableCount(inventory), 1);
});

test('missing inspection payload is refused honestly', () => {
	assert.throws(() => buildInteractiveInventory(null), { code: 'FUNCTIONAL_NO_INSPECTION' });
});
