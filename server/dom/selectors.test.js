/**
 * Unit tests for selector generation, validation and reliability (Phase 3.3).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { selectorContext, buildCssSelector, buildXPath, selectorReliability, validateSelectors } from './selectors.js';

const record = (over = {}) => ({
	elementId: 'e1', tagName: 'button', elementType: 'button',
	attributes: {}, text: 'Go', aria: {}, cssSelector: undefined, ...over,
});
const ctx = { duplicateIds: new Set(), siblingCounts: new Map() };

test('unique id is preferred for CSS and XPath', () => {
	const element = record({ attributes: { id: 'submit' } });
	assert.deepEqual(buildCssSelector(element, ctx), { selector: '#submit', strategy: 'id' });
	assert.deepEqual(buildXPath(element, ctx), { selector: '//*[@id="submit"]', strategy: 'id' });
});

test('duplicate ids are never used as the id strategy', () => {
	const dup = { duplicateIds: new Set(['submit']), siblingCounts: new Map() };
	const element = record({ attributes: { id: 'submit' } });
	const css = buildCssSelector(element, dup);
	assert.notEqual(css.strategy, 'id');
	assert.ok(css.selector.includes('nth-of-type') || css.selector !== '#submit');
});

test('test attributes then aria-label then name are the stable strategies', () => {
	assert.deepEqual(buildCssSelector(record({ text: '', attributes: { 'data-test': 'go' } }), ctx).strategy, 'test-attribute');
	assert.deepEqual(buildCssSelector(record({ text: '', attributes: { 'data-testid': 'go' } }), ctx).strategy, 'test-attribute');
	const aria = buildCssSelector(record({ text: '', aria: { label: 'Go now' } }), ctx);
	assert.deepEqual(aria, { selector: 'button[aria-label="Go now"]', strategy: 'aria-label' });
	const named = buildCssSelector(record({ tagName: 'input', elementType: 'input', attributes: { name: 'email' }, text: '' }), ctx);
	assert.deepEqual(named, { selector: 'input[name="email"]', strategy: 'name' });
});

test('short text works for links/buttons; quotes and long text do not', () => {
	const text = buildCssSelector(record({ tagName: 'a', attributes: { href: '#x' }, text: 'Docs' }), ctx);
	// CSS has no text-matching selector that querySelectorAll can parse; text
	// candidates use a positional CSS path (queryable) and XPath carries the
	// text match. Playwright's :has-text is actor-only, never stored.
	assert.equal(text.strategy, 'path');
	assert.equal(text.textMatch, 'Docs');
	assert.ok(!text.selector.includes(':has-text'), 'stored CSS stays document-queryable');
	assert.equal(buildXPath(record({ tagName: 'a', text: 'Docs' }), ctx).selector, '//a[normalize-space(text())="Docs"]');
	assert.equal(buildCssSelector(record({ text: 'x'.repeat(60) }), ctx).strategy, 'path');
	assert.equal(buildCssSelector(record({ tagName: 'button', text: `we"ird` }), ctx).strategy, 'path');
});

test('positional fallback: nth-of-type path with classes, generated classes excluded', () => {
	const element = record({
		text: '',
		attributes: { class: 'btn css-1q2w3e' },
		parent: { elementId: 'p0', tagName: 'div', attributes: {}, parent: null },
	});
	const context = { duplicateIds: new Set(), siblingCounts: new Map([['e1', { sameTag: 2, index: 1 }]]) };
	const css = buildCssSelector(element, context);
	assert.equal(css.strategy, 'path');
	assert.ok(css.selector.includes('.btn'), 'stable class kept');
	assert.ok(!css.selector.includes('css-1q2w3e'), 'generated class excluded');
	assert.ok(css.selector.includes(':nth-of-type(2)'), 'positional disambiguation');
});

test('scopes buttons by their captured parent and sibling order across the full tree', () => {
	const form = record({ elementId: 'p', tagName: 'form', attributes: { id: 'settings' } });
	const a = record({ elementId: 'a', parentElementId: 'p' });
	const b = record({ elementId: 'b', parentElementId: 'p' });
	const other = record({ elementId: 'c', parentElementId: 'dialog' });
	const context = selectorContext([form, a, b, other]);
	assert.equal(buildCssSelector(a, context).selector, '#settings > button:nth-of-type(1)');
	assert.equal(buildCssSelector(b, context).selector, '#settings > button:nth-of-type(2)');
});

test('XPath adds value only over positional CSS: role+name and text strategies, null otherwise', () => {
	const role = buildXPath(record({ tagName: 'div', elementType: 'button', attributes: {}, aria: { role: 'button', label: 'Go' } }), ctx);
	assert.equal(role.strategy, 'role-name');
	const text = buildXPath(record({ tagName: 'button', attributes: {}, text: 'Go' }), ctx);
	assert.equal(text.strategy, 'text');
	// id strategy covered by CSS; a container without semantics gets null XPath.
	assert.equal(buildXPath(record({ tagName: 'div', attributes: {}, text: '' }), ctx), null);
});

test('validation counts css and xpath selectors in one evaluate; failures stay unvalidated', async () => {
	const calls = [];
	const page = { evaluate: async source => { calls.push(source); return { css: [1, 2], xpath: [1] }; } };
	const records = [
		record({ elementId: 'a', cssSelector: '#a', xpathSelector: '//*[@id="a"]' }),
		record({ elementId: 'b', cssSelector: 'div > p' }),
	];
	const validation = await validateSelectors(page, records);
	assert.deepEqual(validation.get('a'), { css: 1, xpath: 1 });
	assert.deepEqual(validation.get('b'), { css: 2 });
	// The selector lists were serialized into the page call.
	assert.ok(calls[0].includes('#a') && calls[0].includes('div > p'));
	// Evaluation failure → unvalidated map entries omitted.
	const dead = { evaluate: async () => { throw new Error('destroyed'); } };
	const none = await validateSelectors(dead, records);
	assert.equal(none.size, 0);
});

test('reliability: high for stable strategies, medium positional, low ambiguous/invalid, unknown unvalidated', () => {
	const stable = selectorReliability({ elementId: 'x' }, { css: 1 }, 'id');
	assert.deepEqual(stable, { score: 'high', reason: 'stable strategy, unique', uniqueMatch: true, matchCount: 1 });
	const positional = selectorReliability({ elementId: 'x' }, { css: 1 }, 'path');
	assert.equal(positional.score, 'medium');
	const ambiguous = selectorReliability({ elementId: 'x' }, { css: 3 }, 'id');
	assert.deepEqual(ambiguous, { score: 'low', reason: 'ambiguous', uniqueMatch: false, matchCount: 3 });
	const invalid = selectorReliability({ elementId: 'x' }, { css: 0 }, 'id');
	assert.deepEqual(invalid, { score: 'low', reason: 'invalid', uniqueMatch: false, matchCount: 0 });
	const unknown = selectorReliability({ elementId: 'x' }, {}, 'id');
	assert.deepEqual(unknown, { score: 'unknown', reason: 'unvalidated', uniqueMatch: null });
});
