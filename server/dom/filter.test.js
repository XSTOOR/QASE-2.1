/**
 * Unit tests for the QA inventory filter (Phase 3.2).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { filterInventory } from './filter.js';

const record = (over = {}) => ({
	elementId: 'e1', parentElementId: null, depth: 0, tagName: 'div',
	elementType: 'container', attributes: {}, text: '', rect: {},
	visibilityState: 'visible', interactionState: {}, ...over,
});

test('scripts, metadata and template contents are dropped', () => {
	const { inventory, reasons } = filterInventory([
		record({ tagName: 'script', elementType: 'generic' }),
		record({ tagName: 'style', elementType: 'generic' }),
		record({ tagName: 'meta', elementType: 'generic' }),
		record({ tagName: 'template', elementType: 'generic' }),
		record({ tagName: 'button', elementType: 'button', text: 'Go' }),
	]);
	assert.equal(inventory.length, 1);
	assert.equal(reasons.script, 4);
	assert.equal(inventory[0].tagName, 'button');
});

test('hidden interactive elements are KEPT in the inventory', () => {
	const { inventory } = filterInventory([
		record({ tagName: 'button', elementType: 'button', text: 'Hidden Go', visibilityState: 'hidden' }),
	]);
	assert.equal(inventory.length, 1, 'hidden interactive element must survive the filter');
});

test('generic containers are dropped, content and interactive kept, both counts reported', () => {
	const { inventory, fullTreeCount, inventoryCount, excluded, reasons } = filterInventory([
		record({ tagName: 'div', elementType: 'container' }),
		record({ tagName: 'p', elementType: 'text', text: 'hello' }),
		record({ tagName: 'button', elementType: 'button' }),
		record({ tagName: 'img', elementType: 'image', text: '' }),
		record({ tagName: 'span', elementType: 'generic' }),
	]);
	assert.equal(fullTreeCount, 5);
	assert.equal(inventoryCount, 3);
	assert.equal(excluded, 2);
	assert.equal(reasons.generic, 2);
	assert.ok(inventory.some(r => r.elementType === 'text'));
});

test('oversized text blocks are excluded with a reason, interactive elements are never dropped for size', () => {
	const big = 'x'.repeat(3000);
	const { inventory, reasons } = filterInventory([
		record({ tagName: 'p', elementType: 'text', text: big }),
		record({ tagName: 'button', elementType: 'button', text: big }),
	], { textCap: 2000 });
	assert.equal(reasons.oversized, 1);
	assert.equal(inventory.length, 1);
	assert.equal(inventory[0].elementType, 'button');
	assert.equal(inventory[0].text.length, 3000);
	// textCap is configurable
	const tighter = filterInventory([record({ tagName: 'p', elementType: 'text', text: 'x'.repeat(300) })], { textCap: 100 });
	assert.equal(tighter.reasons.oversized, 1);
});

test('inspector-internal qase nodes are excluded', () => {
	const { inventory, reasons } = filterInventory([
		record({ tagName: 'qase-cursor', elementType: 'generic' }),
		record({ tagName: 'div', elementType: 'container', attributes: { 'data-qase-ignore': '' } }),
		record({ tagName: 'button', elementType: 'button' }),
	]);
	assert.equal(inventory.length, 1);
	assert.equal(reasons.internal, 2);
});
