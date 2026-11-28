import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateScenarios } from './scenarios.js';
import { buildInteractiveInventory } from './inventory.js';

function element(overrides = {}) {
	return {
		elementId: 'e1', tagName: 'button', elementType: 'button', role: null, accessibleName: 'Go',
		cssSelector: '#go', xpathSelector: null, parentElementId: null, childElementIds: [],
		pageUrl: 'https://x.test/', frameId: 'main', shadowHostSelector: null,
		visibilityState: 'visible', inViewport: 'in-viewport', covered: null,
		enabled: true, disabled: false, readonly: false, required: false, checkedOrSelected: null,
		confidence: 'high', value: null, attributes: {}, text: 'Go', inputType: null,
		...overrides,
	};
}

test('buttons get click, enable-disable and focus scenarios — nothing else', () => {
	const scenarios = generateScenarios([element()]);
	const interactions = scenarios.map(s => s.interactionType).sort();
	assert.deepEqual(interactions, ['click', 'enable-disable', 'focus']);
});

test('links get destination-and-navigation with a dom-derived expectation', () => {
	const [scenario] = generateScenarios([element({ tagName: 'a', elementType: 'link', attributes: { href: '/x' } })]);
	assert.equal(scenario.interactionType, 'click');
	assert.equal(scenario.expectedSource, 'dom-derived');
	assert.equal(scenario.expected.kind, 'navigation');
});

test('unknown-action expectations are requiresValidation, never invented', () => {
	const scenarios = generateScenarios([element({ tagName: 'a', elementType: 'link-button' })]);
	assert.equal(scenarios[0].requiresValidation, true);
	assert.equal(scenarios[0].expected, null);
	assert.equal(scenarios[0].expectedSource, 'observation');
});

test('text inputs get acceptance + rejection + readonly scenarios', () => {
	const interactions = generateScenarios([element({ tagName: 'input', elementType: 'text-input', inputType: 'text' })])
		.map(s => s.interactionType).sort();
	assert.deepEqual(interactions, ['readonly-disabled', 'type', 'type-invalid']);
});

test('checkbox gets check-uncheck; radio gets group selection; select gets selection', () => {
	assert.equal(generateScenarios([element({ tagName: 'input', elementType: 'checkbox' })])[0].interactionType, 'check-uncheck');
	assert.equal(generateScenarios([element({ tagName: 'input', elementType: 'radio' })])[0].interactionType, 'radio-group');
	assert.ok(generateScenarios([element({ tagName: 'select', elementType: 'select' })]).map(s => s.interactionType).includes('select'));
});

test('forms get validation scenarios; tabs get content-switch', () => {
	assert.equal(generateScenarios([element({ tagName: 'form', elementType: 'form' })])[0].interactionType, 'validation');
	assert.equal(generateScenarios([element({ elementType: 'tab' })])[0].interactionType, 'content-switch');
});

test('disabled typing controls keep only the readonly-disabled state scenario', () => {
	const interactions = generateScenarios([element({ tagName: 'input', elementType: 'text-input', disabled: true, enabled: false })])
		.map(s => s.interactionType);
	assert.deepEqual(interactions, ['readonly-disabled']);
	// A disabled BUTTON still gets its click no-response test.
	const buttonInteractions = generateScenarios([element({ disabled: true, enabled: false })])
		.map(s => s.interactionType).sort();
	assert.deepEqual(buttonInteractions, ['click', 'enable-disable', 'focus']);
});

test('readonly controls keep only the readonly-disabled state scenario', () => {
	const interactions = generateScenarios([element({ tagName: 'input', elementType: 'text-input', readonly: true })])
		.map(s => s.interactionType);
	assert.deepEqual(interactions, ['readonly-disabled']);
});

test('scenario ids are unique and elements are never duplicated', () => {
	const scenarios = generateScenarios([element({ elementId: 'e1' }), element({ elementId: 'e2' })]);
	const ids = new Set(scenarios.map(s => s.scenarioId));
	assert.equal(ids.size, scenarios.length);
});

test('an untemplated type gets an honest inventory-only scenario, not silence', () => {
	const [scenario] = generateScenarios([element({ elementType: 'gadget' })]);
	assert.equal(scenario.interactionType, 'inventory-only');
	assert.match(scenario.applicability, /No interaction template/);
});

test('missing inventory is refused', () => {
	assert.throws(() => generateScenarios(null), { code: 'FUNCTIONAL_NO_INVENTORY' });
});

test('generateScenarios works off the real inventory builder output', () => {
	const inspection = { elements: [
		{ elementId: 'e1', tagName: 'button', elementType: 'button', attributes: { id: 'go' }, interactionState: { visible: true, enabled: true }, selectorReliability: { score: 'high' } },
		{ elementId: 'e2', tagName: 'div', elementType: 'container', attributes: { onclick: 'x()' }, interactionState: { visible: true, enabled: true }, selectorReliability: { score: 'high' } },
	] };
	const { inventory } = buildInteractiveInventory(inspection);
	const scenarios = generateScenarios(inventory);
	// Only the button produced scenarios; the onclick div produced none.
	assert.ok(scenarios.every(s => s.elementId === 'e1'));
	assert.ok(scenarios.length >= 3);
});
