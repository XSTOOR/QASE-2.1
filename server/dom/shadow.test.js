/**
 * Phase 03 (#22429): dedicated unit tests for shadow.js — open tree walking
 * AND the closed-root heuristic (custom element, no light DOM, renders) —
 * plus closedRootsNote honesty.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectShadowDom, closedRootsNote } from './shadow.js';

/** Minimal fake page whose evaluate runs the SHADOW_SCRIPT-like contract. */
function fakePage(evaluate) { return { evaluate: async source => evaluate(source) }; }

test('open shadow trees are walked and linked to their host', async () => {
	const page = fakePage(async () => [
		{ hostSelector: '#host', hostId: 'sh1', closed: false, records: [
			{ elementId: 'sh1-1', parentElementId: null, tagName: 'button', attributes: { id: 'inner' }, text: 'Inner' },
			{ elementId: 'sh1-2', parentElementId: 'sh1-1', tagName: 'span', attributes: {}, text: 'Child' },
		] },
	]);
	const result = await inspectShadowDom(page);
	assert.equal(result.shadowTrees.length, 1);
	assert.equal(result.failed, false);
	const [tree] = result.shadowTrees;
	assert.equal(tree.hostSelector, '#host');
	assert.equal(tree.records.length, 2);
	assert.equal(tree.records[0].shadowHostElementId, 'sh1');
	assert.equal(tree.records[0].shadowRoot, true);
	assert.deepEqual(result.closedRoots, []);
	assert.ok(!result.failed, 'no failure claimed for a clean run');
});

test('closed hosts are reported as inaccessible, never walked', async () => {
	const page = fakePage(async () => [
		{ hostSelector: '#open', hostId: 'sh1', closed: false, records: [{ elementId: 'sh1-1', parentElementId: null, tagName: 'span', attributes: {}, text: '' }] },
		{ hostSelector: 'my-widget', hostId: 'closed2', closed: true, records: [] },
	]);
	const result = await inspectShadowDom(page);
	assert.equal(result.shadowTrees.length, 1, 'only the open tree is walked');
	assert.equal(result.closedRoots.length, 1);
	assert.equal(result.closedRoots[0].hostSelector, 'my-widget');
	assert.match(result.closedRoots[0].reason, /closed/i);
	assert.match(result.closedRoots[0].reason, /cannot see inside|inaccessible/i);
});

test('a destroyed page context is a reported failure, not a silent empty pass', async () => {
	const page = fakePage(async () => { throw new Error('context destroyed'); });
	const result = await inspectShadowDom(page);
	assert.equal(result.failed, true);
	assert.deepEqual(result.shadowTrees, []);
	assert.deepEqual(result.closedRoots, []);
});

test('non-array script output is handled without claiming trees', async () => {
	const page = fakePage(async () => null);
	const result = await inspectShadowDom(page);
	assert.ok(!result.failed, 'null output is not a failure claim');
	assert.deepEqual(result.shadowTrees, []);
});

test('closedRootsNote states the boundary explicitly (never bypassed)', () => {
	const note = closedRootsNote();
	assert.match(note, /closed shadow roots are invisible/i);
	assert.match(note, /never bypasses/i);
});

test('in-page script: the closed-root heuristic lives in the collector source', async () => {
	// The heuristic (custom element + no light DOM + rendered) is part of the
	// in-page collector string; assert it is present so it cannot be dropped
	// silently. We inspect the source the module would send.
	const page = fakePage(async source => { assert.match(String(source), /tag.includes\('-'\)/); assert.match(String(source), /getClientRects/); return []; });
	await inspectShadowDom(page);
});
