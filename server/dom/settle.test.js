/**
 * Phase 03 (#22429): dedicated unit tests for settle.js — bounded quiet
 * window, churn honesty, single bounded re-inspection, dead-context
 * reporting, and the no-fixed-delays contract.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { settleDom, inspectAfterSettle, settleComponent, waitForReadiness } from './settle.js';

function fakePage(scriptHandler) { return { evaluate: async source => scriptHandler(source) }; }

test('settleDom returns the in-page result with waited time', async () => {
	const page = fakePage(async source => {
		assert.match(String(source), /MutationObserver/, 'uses a quiet window, not a fixed sleep');
		return { mutations: 0, quietMs: 50, settled: true };
	});
	const result = await settleDom(page, { quietMs: 50 });
	assert.deepEqual([result.settled, result.mutations, result.quietMs], [true, 0, 50]);
	assert.ok(Number.isFinite(result.waitedMs));
});

test('settleDom reports churn honestly when the DOM never quiets', async () => {
	const page = fakePage(async () => ({ mutations: 40, quietMs: 50, settled: false }));
	const result = await settleDom(page, { quietMs: 50 });
	assert.equal(result.settled, false);
	assert.equal(result.mutations, 40);
});

test('settleDom reports a destroyed context instead of pretending', async () => {
	const page = fakePage(async () => { throw new Error('Execution context was destroyed'); });
	const result = await settleDom(page, { quietMs: 50 });
	assert.equal(result.settled, false);
	assert.equal(result.mutations, -1);
	assert.match(result.reason, /settle probe could not run/i);
});

test('inspectAfterSettle: stable page runs the extractor once, no re-inspection', async () => {
	let extractorRuns = 0;
	const page = fakePage(async source => {
		if (String(source).startsWith('(quietMs')) return { mutations: 0, quietMs: 10, settled: true };
		return null;
	});
	const extractor = async () => { extractorRuns++; return { records: [{ elementId: 'e1' }], counts: { discovered: 1, inspected: 1 }, stopped: 'no' }; };
	const out = await inspectAfterSettle(page, { quietMs: 10, extractor });
	assert.equal(extractorRuns, 1);
	assert.equal(out.dynamic.reinspected, false, 'no re-inspection on a settled page');
	assert.equal(out.dynamic.settled, true);
	assert.equal(out.dynamic.firstCount, 1);
});

test('inspectAfterSettle: growth triggers exactly ONE bounded re-inspection, never a loop', async () => {
	let extractorRuns = 0;
	const sizes = [10, 25, 30]; // extractor would keep growing — only 2 calls allowed
	const page = fakePage(async source => ({ mutations: 5, quietMs: 10, settled: false }));
	const extractor = async () => {
		extractorRuns++;
		const records = Array.from({ length: sizes[Math.min(extractorRuns - 1, sizes.length - 1)] }, (_, i) => ({ elementId: 'e' + i }));
		return { records, counts: { discovered: records.length, inspected: records.length }, stopped: 'no' };
	};
	const out = await inspectAfterSettle(page, { quietMs: 10, extractor });
	assert.equal(extractorRuns, 2, 'bounded to a single re-inspection');
	assert.equal(out.dynamic.reinspected, true, 'the re-inspection actually ran');
	assert.equal(out.records.length, 25, 'second pass wins');
	assert.equal(out.dynamic.settled, false, 'churn is still honestly reported');
	assert.match(out.dynamic.settleReason, /kept changing/i);
});

test('inspectAfterSettle: a failing extractor on re-inspection keeps the first pass', async () => {
	let extractorRuns = 0;
	const page = fakePage(async source => ({ mutations: 1, quietMs: 10, settled: false }));
	const extractor = async () => {
		extractorRuns++;
		if (extractorRuns === 1) return { records: [{ elementId: 'e1' }], counts: { discovered: 1, inspected: 1 }, stopped: 'no' };
		throw new Error('extractor died on the second pass');
	};
	const out = await inspectAfterSettle(page, { quietMs: 10, extractor });
	assert.equal(out.records.length, 1, 'first pass preserved');
	assert.equal(out.dynamic.reinspected, false, 're-inspection failure is not a claim of re-inspection');
});

test('the settle script carries a hard ceiling — no indefinite waits', async () => {
	const page = fakePage(async source => {
		const script = String(source);
		assert.match(script, /ceiling/i);
		assert.match(script, /20 quiet windows/, 'bounded to 20 quiet windows');
		return { mutations: 0, quietMs: 10, settled: true };
	});
	await settleDom(page, { quietMs: 10 });
});

// ---- Phase 09 D (#22753): settleComponent + waitForReadiness ----

test('settleComponent scopes the quiet contract to one selector', async () => {
	const page = fakePage(async source => {
		const script = String(source);
		assert.match(script, /querySelector\(rootSelector\)/, 'roots at the scope root');
		assert.match(script, /aria-hidden/, 'infinite-animation noise excluded from the contract');
		const args = JSON.parse(script.match(/\}\)\((\[.*)\)$/s)?.[1] ?? '[]');
		assert.equal(args[0], '#panel');
		assert.equal(args[1], 'html');
		return { settled: true, mutations: 2, found: true };
	});
	const result = await settleComponent(page, '#panel', { quietMs: 60 });
	assert.equal(result.settled, true);
	assert.equal(result.mutations, 2);
	assert.equal(result.selector, '#panel');
	assert.ok(Number.isFinite(result.waitedMs));
});

test('settleComponent reports a missing element honestly', async () => {
	const page = fakePage(async () => ({ settled: false, mutations: 0, found: false, reason: 'The scoped element was not found at probe start.' }));
	const result = await settleComponent(page, '#gone', { quietMs: 60 });
	assert.equal(result.found, false);
	assert.equal(result.settled, false);
	assert.match(result.reason, /not found/i);
});

test('settleComponent reports a destroyed context instead of pretending', async () => {
	const page = fakePage(async () => { throw new Error('Execution context was destroyed'); });
	const result = await settleComponent(page, '#x', { quietMs: 60 });
	assert.equal(result.settled, false);
	assert.equal(result.mutations, -1);
	assert.match(result.reason, /could not run/i);
});

test('waitForReadiness: empty selector list is trivially ready', async () => {
	const result = await waitForReadiness(fakePage(async () => { throw new Error('must not evaluate'); }), [], { quietMs: 20 });
	assert.equal(result.ready, true);
	assert.deepEqual(result.missingSelectors, []);
});

test('waitForReadiness resolves when every selector matches and quiets', async () => {
	const page = fakePage(async source => {
		const args = JSON.parse(String(source).match(/\}\)\((\[.*)\)$/s)?.[1] ?? '[]');
		assert.deepEqual(args[0], ['#a', '#b']);
		return { ready: true, mutations: 0, missingSelectors: [] };
	});
	const result = await waitForReadiness(page, ['#a', '#b'], { quietMs: 20 });
	assert.equal(result.ready, true);
	assert.deepEqual(result.missingSelectors, []);
});

test('waitForReadiness reports which selectors never matched (honest)', async () => {
	const page = fakePage(async () => ({ ready: false, mutations: 0, missingSelectors: ['#b'] }));
	const result = await waitForReadiness(page, ['#a', '#b'], { quietMs: 20, maxWaitMs: 50 });
	assert.equal(result.ready, false);
	assert.deepEqual(result.missingSelectors, ['#b']);
});

test('waitForReadiness caps the selector list at 20', async () => {
	const page = fakePage(async source => {
		const args = JSON.parse(String(source).match(/\}\)\((\[.*)\)$/s)?.[1] ?? '[]');
		assert.equal(args[0].length, 20, 'selector list capped');
		return { ready: true, mutations: 0, missingSelectors: [] };
	});
	const many = Array.from({ length: 40 }, (_, i) => `#s${i}`);
	await waitForReadiness(page, many, { quietMs: 20 });
});
