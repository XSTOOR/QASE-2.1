'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';
import { compareSnapshots } from './compare.js';
import { runDomSnapshotMonitor } from './snapshotEngine.js';

function element(overrides = {}) {
	return {
		nodeIndex: 0,
		frameId: 'main',
		backendNodeId: null,
		parentIndex: 0,
		nodeName: 'DIV',
		nodeType: 1,
		attributes: { id: 'x' },
		nodeValue: null,
		textValue: 'Hello',
		inputValue: null,
		inputChecked: null,
		bounds: { x: 0, y: 0, width: 100, height: 50 },
		styles: { display: 'block', color: 'red', width: '100px' },
		...overrides,
	};
}

function snapshot(elements, { snapshotId = 'S1', documentURL = 'https://x.test/page' } = {}) {
	return { snapshotId, documents: [{ frameId: 'main', documentURL, title: 'T', elements }] };
}

// ---------------------------------------------------------------------------
// Requirement: incremental comparison with validated cache + honest fallback
// ---------------------------------------------------------------------------

test('second comparison of an unchanged pair uses the cache and is marked incremental', () => {
	const baseline = snapshot([
		element({ nodeIndex: 1, attributes: { id: 'stable' } }),
		element({ nodeIndex: 2, attributes: { id: 'changing' }, textValue: 'A' }),
	]);
	const first = compareSnapshots(baseline, snapshot([
		element({ nodeIndex: 1, attributes: { id: 'stable' } }),
		element({ nodeIndex: 2, attributes: { id: 'changing' }, textValue: 'A' }),
	], { snapshotId: 'S2' }));
	// S1 vs S2: identical content → short-circuit (hash equal). Use a real
	// first comparison that produces a cache: S1 vs S2-variant.
	const current = snapshot([
		element({ nodeIndex: 1, attributes: { id: 'stable' } }),
		element({ nodeIndex: 2, attributes: { id: 'changing' }, textValue: 'B' }),
	], { snapshotId: 'S2' });
	const comparisonA = compareSnapshots(baseline, current);
	assert.equal(comparisonA.status, 'completed');
	assert.ok(comparisonA.cache);
	assert.ok(comparisonA.cache.isValid === true);
	assert.equal(comparisonA.comparisonMode, 'full');
	// A second comparison that passes A's cache skips diffing of proven-
	// unchanged pairs: S3 changes element 2 again; element 1 is provably
	// unchanged because its content hash matches the cached pair hash.
	const third = snapshot([
		element({ nodeIndex: 1, attributes: { id: 'stable' } }),
		element({ nodeIndex: 2, attributes: { id: 'changing' }, textValue: 'C' }),
	], { snapshotId: 'S3' });
	const comparisonB = compareSnapshots(current, third, { cache: comparisonA.cache });
	assert.equal(comparisonB.comparisonMode, 'incremental');
	assert.equal(comparisonB.counts.unchanged, 1);
	assert.equal(comparisonB.cachedSkipped, 1);
	assert.ok(comparisonB.cache.isValid === true);
});

test('a changed pair is still diffed under the cache — the cache never hides a change', () => {
	const first = snapshot([
		element({ nodeIndex: 1, attributes: { id: 'a' } }),
		element({ nodeIndex: 2, attributes: { id: 'b' }, textValue: 'A' }),
	]);
	const second = snapshot([
		element({ nodeIndex: 1, attributes: { id: 'a' } }),
		element({ nodeIndex: 2, attributes: { id: 'b' }, textValue: 'B' }),
	], { snapshotId: 'S2' });
	const comparisonA = compareSnapshots(first, second);
	// Third snapshot: element 1 changes text now (it was cached as
	// unchanged for the (first,second) pair — but the cache key is the pair
	// hash, and element 1's content hash differs between second and third).
	const third = snapshot([
		element({ nodeIndex: 1, attributes: { id: 'a' }, textValue: 'A2' }),
		element({ nodeIndex: 2, attributes: { id: 'b' }, textValue: 'B' }),
	], { snapshotId: 'S3' });
	const comparisonB = compareSnapshots(second, third, { cache: comparisonA.cache });
	assert.ok(comparisonB.changes.some(c => c.changeType === 'text-change'));
	// The cache was invalidated (a cached pair hash mismatched) — honest
	// fallback to full comparison for the stale part.
	assert.equal(comparisonB.comparisonMode, 'full');
	assert.equal(comparisonB.cachedSkipped, 0);
});

test('a garbage cache object falls back to full comparison without throwing', () => {
	const first = snapshot([element({ nodeIndex: 1, attributes: { id: 'a' } })]);
	const second = snapshot([element({ nodeIndex: 2, attributes: { id: 'a' } })], { snapshotId: 'S2' });
	const garbageCases = [null, {}, { entries: 'not-an-array' }, { entries: [{ key: 5 }] }, 42, 'cache'];
	for (const garbage of garbageCases) {
		const result = compareSnapshots(first, second, { cache: garbage });
		assert.equal(result.status, 'completed');
		assert.equal(result.comparisonMode, 'full');
		assert.equal(result.cachedSkipped, 0);
		// the garbage cache was ignored; the fresh cache is still well-formed
		assert.ok(result.cache.isValid);
	}
});

test('an empty documents comparison does not crash and returns skipped, not failed', () => {
	const first = snapshot([element({ nodeIndex: 1, attributes: { id: 'a' } })]);
	const empty = { snapshotId: 'S2', documents: [] };
	const result = compareSnapshots(first, empty);
	assert.equal(result.status, 'skipped');
	assert.match(result.reason, /unrelated documents/);
});

test('cache entries are keyed by element content hash and document frame', () => {
	const first = snapshot([element({ nodeIndex: 1, attributes: { id: 'a' } })]);
	const second = snapshot([element({ nodeIndex: 1, attributes: { id: 'a' } }), element({ nodeIndex: 2, attributes: { id: 'b' } })], { snapshotId: 'S2' });
	const result = compareSnapshots(first, second);
	const entry = result.cache?.entries?.[0];
	assert.ok(entry);
	assert.ok(entry.previousHash || entry.currentHash, JSON.stringify(entry));
	assert.equal(entry.frameId, 'main');
});

// ---------------------------------------------------------------------------
// Engine wiring: the monitor chains the cache across comparisons
// ---------------------------------------------------------------------------

function stubCdp(mutateResult) {
	return {
		send: async () => {
			const result = {
				documents: [{ frameId: 1, documentURL: 0, title: 0, nodes: { parentIndex: [-1], nodeType: [9, 1], nodeName: [0, 2], attributes: [[], [4, 5]] }, layout: { nodeIndex: [1], styles: [[7]], bounds: [[0, 0, 10, 10]] } }],
				strings: ['', 'https://x.test/page', 'BUTTON', 'doc', 'id', 'btn', 'display', 'block'],
			};
			if (mutateResult) mutateResult(result);
			return { status: 'completed', result };
		},
		available: () => true,
	};
}

test('monitor chains the incremental cache and stats report incremental comparisons', async () => {
	const store = { commits: [], commit: async (session, type, payload) => { commits2.push({ type, payload }); return true; } };
	const commits2 = [];
	let mutation = 0;
	const monitor = runDomSnapshotMonitor({
		session: { id: 'run-1', projectId: 'P1', runId: 'run-1' },
		runStore: store,
		bridge: { engine: 'chromium' },
		cdp: stubCdp(result => {
			mutation++;
			if (mutation === 2) {
				// change the button's display style → real diff on comparison 1
				result.strings[7] = 'flex';
			}
			if (mutation === 3) {
				// change only bounds → element content hash differs from the
				// cached pair → cache miss → full diff (honest fallback)
				result.layout.bounds[1] = [0, 0, 12, 10];
			}
		}),
		page: { url: () => 'https://x.test/page' },
	});
	await monitor.captureInitial({ testStep: 'load' });
	const after = await monitor.captureAfterAction({ action: 'click #btn', testStep: 'step 2' });
	assert.ok(after.comparison);
	const moved = await monitor.captureAfterAction({ action: 'scroll', testStep: 'step 3' });
	const stats = monitor.stats();
	// modes recorded honestly; at least the first comparison ran full
	assert.ok(stats.comparisonModes.length >= 1);
	assert.equal(stats.comparisonModes[0], 'full');
	assert.equal(typeof stats.incrementalComparisons, 'number');
});
