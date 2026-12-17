/**
 * Unit tests for frames + shadow + settle logic (Phase 3.4) with stubs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { enumerateFrames } from './frames.js';
import { settleDom, inspectAfterSettle } from './settle.js';

function stubPage({ frames = [], url = 'http://site.test/', records = [] } = {}) {
	return {
		url: () => url,
		frames: () => frames,
		evaluate: async () => records,
	};
}

test('iframes map to Playwright frames when the src loads; unreachable ones are skipped with a reason', async () => {
	const frame = { id: 'f1', url: () => 'http://site.test/embed', evaluate: async () => [] };
	const records = [
		{ elementId: 'e1', parentElementId: null, tagName: 'iframe', elementFrameRecord: true, attributes: { src: 'http://site.test/embed' }, src: 'http://site.test/embed' },
		{ elementId: 'e2', parentElementId: null, tagName: 'iframe', attributes: { src: 'http://other.test/x' }, src: 'http://other.test/x' },
		{ elementId: 'e3', parentElementId: null, tagName: 'iframe', attributes: {}, src: undefined },
	];
	const page = stubPage({ frames: [frame], url: 'http://site.test/' });
	const result = await enumerateFrames(page, { extract: async () => ({ records }) });
	assert.equal(result.iframes.length, 1);
	assert.equal(result.iframes[0].frameId, 'f1');
	assert.equal(result.skipped.length, 2);
	assert.match(result.skipped[0].reason, /cross-origin|did not load/);
	assert.match(result.skipped[1].reason, /no reachable frame/);
});

test('settleDom resolves bounded even when evaluate fails (navigation)', async () => {
	const page = { evaluate: async () => { throw new Error('destroyed'); } };
	const result = await settleDom(page, { quietMs: 50 });
	assert.equal(result.settled, false);
	assert.match(result.reason, /could not run/);
});

test('settleDom quiet window bounds the wait (no fixed long sleeps)', async () => {
	const started = Date.now();
	const page = { evaluate: async source => { assert.ok(source.startsWith('(quietMs =>')); return { settled: true, mutations: 3, quietMs: 50 }; } };
	const result = await settleDom(page, { quietMs: 50 });
	assert.equal(result.settled, true);
	assert.equal(result.mutations, 3);
	assert.ok(Date.now() - started < 5000, 'bounded');
});

test('inspectAfterSettle re-inspects once when the DOM churns, never loops', async () => {
	let extractorCalls = 0;
	const extractor = async (page, options) => {
		extractorCalls++;
		return { records: extractorCalls === 1 ? [{ elementId: 'e1', parentElementId: null, tagName: 'div', attributes: {}, text: 'x' }] : [{ elementId: 'e1', parentElementId: null, tagName: 'div', attributes: {}, text: 'x' }, { elementId: 'e2', parentElementId: 'e1', tagName: 'button', attributes: {}, text: 'Go' }] };
	};
	const settleResults = [
		{ settled: false, mutations: 12, waitedMs: 100 }, // churn before first pass
		{ settled: true, mutations: 0, waitedMs: 100 },
	];
	let settleIndex = 0;
	const page = { evaluate: async () => settleResults[Math.min(settleIndex++, settleResults.length - 1)] };
	const { records, dynamic } = await inspectAfterSettle(page, { quietMs: 20, extractor });
	assert.equal(extractorCalls, 2, 'exactly one bounded re-inspection');
	assert.equal(dynamic.reinspected, true);
	assert.equal(records.length, 2);
	assert.equal(dynamic.finalCount, 2);
	assert.match(dynamic.settleReason, /kept changing/);
});

test('inspectAfterSettle does not re-inspect a settled stable page', async () => {
	let extractorCalls = 0;
	const extractor = async () => { extractorCalls++; return { records: [{ elementId: 'e1', parentElementId: null, tagName: 'div', attributes: {}, text: 'x' }] }; };
	const page = { evaluate: async () => ({ settled: true, mutations: 0, quietMs: 20 }) };
	const { dynamic } = await inspectAfterSettle(page, { quietMs: 20, extractor });
	assert.equal(extractorCalls, 1);
	assert.equal(dynamic.reinspected, false);
	assert.equal(dynamic.settled, true);
});
