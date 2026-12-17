import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildDomJoinIndex, joinAxNodeToDom, elementMappingFor, domElementFingerprint } from './elementMap.js';

function domRecord(overrides = {}) {
	return {
		elementId: 'el-1', tagName: 'BUTTON', backendDOMNodeId: 42,
		attributes: { 'aria-label': 'Save', role: '' },
		text: 'Save', frameId: 'main', parentElementId: 'el-0',
		rect: { x: 1, y: 2, width: 30, height: 12 },
		cssSelector: 'button:nth-of-type(1)', xpathSelector: '(//button)[1]',
		...overrides
	};
}

test('buildDomJoinIndex indexes by backendDOMNodeId and role+name', () => {
	const index = buildDomJoinIndex([domRecord()]);
	assert.equal(index.byBackendId.get(42).elementId, 'el-1');
	// no explicit role attribute → no role+name index entry (heuristic needs both)
	assert.equal(index.byRoleName.size, 0);
	const indexed = buildDomJoinIndex([domRecord({ backendDOMNodeId: 42, attributes: { role: 'button', 'aria-label': 'Save' } })]);
	assert.ok(indexed.byRoleName.has('button|save'));
});

test('joinAxNodeToDom: exact join via backendDOMNodeId', () => {
	const index = buildDomJoinIndex([domRecord()]);
	const join = joinAxNodeToDom({ role: 'button', name: 'Save', backendDOMNodeId: 42 }, index);
	assert.equal(join.domRecord.elementId, 'el-1');
	assert.equal(join.confidence, 'exact');
	assert.equal(join.limitation, undefined);
});

test('joinAxNodeToDom: heuristic join requires a unique role+name match with no backend-id index', () => {
	// When backendDOMNodeId joining is possible at all, an unmatched backend id
	// is an honest limitation — heuristic rescue is only for engines without ids.
	const index = buildDomJoinIndex([domRecord({ backendDOMNodeId: 42, attributes: { role: 'button' }, text: 'Save' })]);
	const join = joinAxNodeToDom({ role: 'button', name: 'Save', backendDOMNodeId: 999 }, index);
	assert.equal(join.domRecord, null);
	assert.ok(join.limitation.includes('no matching DOM record'));

	// No backend ids anywhere → unique role+name match joins heuristically.
	const idless = buildDomJoinIndex([domRecord({ backendDOMNodeId: null, attributes: { role: 'button' }, text: 'Save' })]);
	const heuristic = joinAxNodeToDom({ role: 'button', name: 'Save' }, idless);
	assert.equal(heuristic.domRecord.elementId, 'el-1');
	assert.equal(heuristic.confidence, 'heuristic');
});

test('joinAxNodeToDom: ambiguous role+name candidates get an honest limitation', () => {
	const index = buildDomJoinIndex([
		domRecord({ elementId: 'el-a', backendDOMNodeId: null, attributes: { role: 'button' } }),
		domRecord({ elementId: 'el-b', backendDOMNodeId: null, attributes: { role: 'button' } })
	]);
	const join = joinAxNodeToDom({ role: 'button', name: 'Save' }, index);
	assert.equal(join.confidence, 'heuristic');
	assert.ok(join.limitation.includes('Matched 2'));
});

test('joinAxNodeToDom: no join → limitation recorded, never a fabricated selector', () => {
	const index = buildDomJoinIndex([domRecord()]);
	const join = joinAxNodeToDom({ role: 'combobox', name: 'Country' }, index);
	assert.equal(join.domRecord, null);
	assert.ok(join.limitation.length > 20);
});

test('joinAxNodeToDom with no DOM inspection data at all', () => {
	const join = joinAxNodeToDom({ role: 'button', name: 'X' }, null);
	assert.equal(join.domRecord, null);
	assert.ok(join.limitation.includes('No DOM inspection data'));
});

test('elementMappingFor builds a full Requirement-13 payload from a mapped record', () => {
	const index = buildDomJoinIndex([domRecord()]);
	const mapping = elementMappingFor({ axNode: { role: 'button', name: 'Save', backendDOMNodeId: 42, frameId: 'main' }, joinIndex: index, pageUrl: 'https://example.test/page', stepId: 'step-3', ruleId: 'names.button_unnamed' });

	assert.equal(mapping.mappingStatus, 'mapped');
	assert.equal(mapping.confidence, 'exact');
	assert.equal(mapping.element.tag, 'button');
	assert.equal(mapping.element.elementId, 'el-1');
	assert.equal(mapping.element.frameRef, 'main');
	assert.equal(mapping.element.parentElementId, 'el-0');
	assert.ok(typeof mapping.element.cssSelector === 'string' && mapping.element.cssSelector.length > 0);
	assert.ok(typeof mapping.element.xpathSelector === 'string');
	assert.deepEqual(mapping.element.aria, { 'aria-label': 'Save' });
	assert.equal(mapping.pageUrl, 'https://example.test/page');
	assert.equal(mapping.stepId, 'step-3');
	assert.equal(mapping.ruleId, 'names.button_unnamed');
});

test('elementMappingFor unmapped: limitation present, element null, no invented selector', () => {
	const index = buildDomJoinIndex([domRecord()]);
	const mapping = elementMappingFor({ axNode: { role: 'combobox', name: 'Country' }, joinIndex: index, pageUrl: 'u', ruleId: 'aria.invalid_value' });
	assert.equal(mapping.mappingStatus, 'unmapped');
	assert.equal(mapping.element, null);
	assert.ok(mapping.limitation.length > 20);
	assert.equal(mapping.frameRef, 'main');
});

test('domElementFingerprint is stable for the same element and differs across elements', () => {
	const index = buildDomJoinIndex([domRecord(), domRecord({ elementId: 'el-2', cssSelector: 'button:nth-of-type(2)', xpathSelector: '(//button)[2]', backendDOMNodeId: 43, rect: { x: 1, y: 40, width: 30, height: 12 } })]);
	const m1 = elementMappingFor({ axNode: { role: 'button', name: 'Save', backendDOMNodeId: 42 }, joinIndex: index });
	const m2 = elementMappingFor({ axNode: { role: 'button', name: 'Save', backendDOMNodeId: 43 }, joinIndex: index });
	const m3 = elementMappingFor({ axNode: { role: 'combobox', name: 'Country' }, joinIndex: index });

	assert.equal(domElementFingerprint(m1), domElementFingerprint(m1)); // stable
	assert.notEqual(domElementFingerprint(m1), domElementFingerprint(m2)); // different element
	assert.equal(domElementFingerprint(m3), 'unmapped');
});
