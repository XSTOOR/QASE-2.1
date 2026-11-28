import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectAccessibilityTree, findDomElementsMissingFromAxTree } from './a11yTree.js';

/** Fake CDP manager: only sendCommand matters here. */
function fakeCdp({ supported = true, nodes, error } = {}) {
  return {
    // Real Phase 2 contract: supported() returns a falsy capability object
    // (or null) when CDP is unavailable, and never throws.
    supported: () => supported ? { supported: true } : null,
    sendCommand: async () => error ? Promise.reject(new Error(error)) : { nodes }
  };
}

const CDP_TREE = [
  { nodeId: '1', role: { type: 'role', value: 'RootWebArea' }, name: { type: 'computedString', value: 'Home' }, properties: [{ name: 'focusable', value: { type: 'boolean', value: true } }], childIds: ['2', '3'] },
  { nodeId: '2', role: { type: 'role', value: 'button' }, name: { type: 'computedString', value: 'Save', sources: [{ type: 'attribute', attribute: 'aria-label' }] }, backendDOMNodeId: 101 },
  { nodeId: '3', role: { type: 'internalRole', value: 'InlineTextBox' }, name: { type: 'computedString', value: 'hello@example.com' }, ignored: true, ignoredReasons: [{ value: { description: 'uninteresting' } }] }
];

test('CDP + ariaSnapshot happy path: roles, names, states, hierarchy, DOM refs, sanitization', async () => {
  const page = { ariaSnapshot: async () => '- button "Save"\n- textbox' };
  const result = await inspectAccessibilityTree(page, fakeCdp({ nodes: CDP_TREE }));
  assert.equal(result.statuses.cdpAxTree, 'completed');
  assert.equal(result.statuses.ariaSnapshot, 'completed');
  assert.deepEqual(result.sources.sort(), ['cdp', 'playwright']);
  const button = result.nodes.find(n => n.role === 'button');
  assert.equal(button.name, 'Save');
  assert.deepEqual(button.nameSources, ['aria-label']);
  assert.equal(button.backendDOMNodeId, 101);
  const root = result.nodes.find(n => n.role === 'RootWebArea');
  assert.equal(root.name, 'Home');
  assert.equal(root.states.focusable, true);
  assert.deepEqual(root.childIds, ['2', '3']);
  const buttonNode = result.nodes.find(n => n.nodeId === '2');
  assert.equal(buttonNode.parentId, '1');
  // ignored nodes included with reason; email in ignored text node sanitized
  const ignored = result.nodes.find(n => n.nodeId === '3');
  assert.equal(ignored.ignored, true);
  assert.equal(ignored.name.includes('example.com'), false);
});

test('non-Chromium CDP: unsupported status, ariaSnapshot still works, run continues', async () => {
  const page = { ariaSnapshot: async () => '- button "Save"' };
  const result = await inspectAccessibilityTree(page, fakeCdp({ supported: false }));
  assert.equal(result.statuses.cdpAxTree, 'unsupported');
  assert.equal(result.statuses.ariaSnapshot, 'completed');
  assert.equal(result.nodes.length, 0);
  assert.ok(result.issues.length >= 1);
  assert.ok(result.issues[0].reason.length > 5);
});

test('CDP command failure: failed status with reason, snapshot path continues', async () => {
  const page = { ariaSnapshot: async () => '- link "About"' };
  const result = await inspectAccessibilityTree(page, fakeCdp({ error: 'session closed' }));
  assert.equal(result.statuses.cdpAxTree, 'failed');
  assert.equal(result.statuses.ariaSnapshot, 'completed');
  assert.ok(result.issues[0].reason.includes('session closed'));
});

test('ariaSnapshot failure is honest, CDP still works', async () => {
  const page = { ariaSnapshot: async () => { throw new Error('navigation during snapshot'); } };
  const result = await inspectAccessibilityTree(page, fakeCdp({ nodes: CDP_TREE }));
  assert.equal(result.statuses.ariaSnapshot, 'failed');
  assert.equal(result.statuses.cdpAxTree, 'completed');
  assert.equal(result.ariaSnapshot, '');
});

test('no CDP manager at all: ariaSnapshot-only mode', async () => {
  const page = { ariaSnapshot: async () => '- heading "Title"\n- button "Go"' };
  const result = await inspectAccessibilityTree(page, null);
  assert.equal(result.statuses.cdpAxTree, 'not-requested');
  assert.equal(result.statuses.ariaSnapshot, 'completed');
  assert.deepEqual(result.sources, ['playwright']);
});

test('snapshot pseudo-nodes parse roles and names with hierarchy', async () => {
  const page = { ariaSnapshot: async () => '- heading "Title"\n- button "Go"' };
  const result = await inspectAccessibilityTree(page, null);
  assert.ok(result.snapshotNodes.length >= 2);
  const go = result.snapshotNodes.find(n => n.name === 'Go');
  assert.equal(go.role, 'button');
});

test('findDomElementsMissingFromAxTree flags interactive DOM elements absent from AX tree', () => {
  const axNodes = [{ backendDOMNodeId: 101, role: 'button', name: 'Save' }];
  const domRecords = [
    { elementId: 'd1', tagName: 'BUTTON', attributes: {}, cssSelector: '#save', backendDOMNodeId: 101, visibilityState: 'visible' },
    { elementId: 'd2', tagName: 'BUTTON', attributes: {}, cssSelector: 'x', backendDOMNodeId: 102, visibilityState: 'visible' },
    { elementId: 'd3', tagName: 'DIV', attributes: {}, backendDOMNodeId: 103, visibilityState: 'visible' },
    { elementId: 'd4', tagName: 'BUTTON', attributes: { hidden: '' }, backendDOMNodeId: 104, visibilityState: 'hidden' },
    { elementId: 'd5', tagName: 'A', attributes: { role: 'link' }, backendDOMNodeId: 105, visibilityState: 'visible' }
  ];
  const missing = findDomElementsMissingFromAxTree(axNodes, domRecords);
  assert.equal(missing.length, 2, JSON.stringify(missing));
  assert.ok(missing.find(m => m.domElementId === 'd2'));
  assert.ok(missing.find(m => m.domElementId === 'd5'));
  assert.ok(missing.every(m => m.reason.length > 10));
});

test('findDomElementsMissingFromAxTree without join data is empty (no speculation)', () => {
  assert.deepEqual(findDomElementsMissingFromAxTree([{ role: 'button' }], [{ elementId: 'x', tagName: 'BUTTON', visibilityState: 'visible' }]), []);
});
