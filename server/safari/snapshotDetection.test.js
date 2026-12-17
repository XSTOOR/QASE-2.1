/**
 * SAF-DOM-054x — comparison bridge, MutationObserver, state & layout unit
 * tests (ticket #23806). Labeled fakes through the REAL page facade.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSafariPageFacade } from './pageFacade.js';
import { createSafariSnapshotComparator } from './snapshotCompare.js';
import { createSafariMutationObserverService, SAFARI_MUTATION_OBSERVER_SCRIPT, MUTATION_ROOT_KIND } from './snapshotObserver.js';
import { diffInteractiveState } from './stateMonitor.js';
import { diffLayout } from './layoutMonitor.js';
import { decodeSafariSnapshotPayload, createSafariSnapshotService } from './snapshotService.js';
import { createSafariSnapshotEngine } from './snapshotEngine.js';
import { fingerprintSnapshot } from '../dom/fingerprint.js';
import { compareSnapshots } from '../dom/compare.js';
import { createNoiseRules } from '../dom/noiseRules.js';

const ALLOWED = ['https://example.com'];
const quiet = { event() {}, debug() {} };

function facadeFor(handler) {
	const driver = { __label: 'FAKE-W3C-DRIVER (not a real Safari browser)', executeScript: async (script) => ({ ok: true, status: 'initialized', value: handler(script) }) };
	return createSafariPageFacade({ driver, targetUrl: 'https://example.com/page', env: {}, allowedOriginsOverride: ALLOWED, logger: quiet });
}

function snapshotFixture({ extraRecords = [], removedElementId = null, mutateRecord = null } = {}) {
	const records = [
		{ elementId: 'snap-el-0', parentElementId: null, childElementIds: ['snap-el-1', 'snap-el-2', 'snap-el-3'], tagName: 'div', attributes: { id: 'container' }, contextId: 'document' },
		{ elementId: 'snap-el-1', parentElementId: 'snap-el-0', childElementIds: [], tagName: 'button', attributes: { id: 'btn-1', class: 'btn' }, text: 'Action', directText: 'Action', contextId: 'document' },
		{ elementId: 'snap-el-2', parentElementId: 'snap-el-0', childElementIds: [], tagName: 'p', attributes: { id: 'caption', 'data-state': 'initial' }, text: 'Initial caption', directText: 'Initial caption', contextId: 'document' },
		{ elementId: 'snap-el-3', parentElementId: 'snap-el-0', childElementIds: [], tagName: 'span', attributes: { id: 'helper' }, text: 'helper', directText: 'helper', contextId: 'document' }
	];
	if (removedElementId) {
		const index = records.findIndex(r => r.elementId === removedElementId);
		if (index >= 0) records.splice(index, 1);
	}
	if (mutateRecord) records[1] = { ...records[1], ...mutateRecord };
	const all = [...records, ...extraRecords];
	return fingerprintSnapshot({ documents: decodeSafariSnapshotPayload({ records: all, restrictions: [], counts: { records: all.length, discovered: all.length }, documentUrl: 'u', documentTitle: 't', capturedAt: 'x' }, { limits: { maxElements: 20000, maxDepth: 60 } }).documents });
}

test('SAF-DOM-0540: comparator wraps compareSnapshots with Safari thresholds and honest failure', async () => {
	const comparator = createSafariSnapshotComparator({ logger: quiet, compareTimeoutMs: 2000 });
	const previous = snapshotFixture();
	const current = snapshotFixture({ extraRecords: [{ elementId: 'snap-el-9', parentElementId: 'snap-el-0', childElementIds: [], tagName: 'button', attributes: { id: 'btn-added' }, text: 'Added', directText: 'Added', contextId: 'document' }] });
	const result = await comparator.compare(previous, current);
	assert.equal(result.status, 'completed');
	assert.ok(result.changes.length >= 1);
	assert.ok(typeof result.elapsedMs === 'number');
	// Missing input → failed, never silent.
	const failed = await comparator.compare(null, current);
	assert.equal(failed.status, 'failed');
	assert.match(failed.reason, /requires both/);
});

test('SAF-DOM-0541: comparator timeout reported honestly as failed', async () => {
	const comparator = createSafariSnapshotComparator({
		logger: quiet,
		compareTimeoutMs: 10,
		compare: () => new Promise(() => { /* never resolves */ }),
	});
	const result = await comparator.compare(snapshotFixture(), snapshotFixture());
	assert.equal(result.status, 'failed');
	assert.match(result.reason, /exceeded the configured budget/);
});

test('SAF-DOM-0542: one change per category — added, removed, attribute, text (no duplicates)', () => {
	const previous = snapshotFixture();
	const current = snapshotFixture({
		extraRecords: [{ elementId: 'snap-el-9', parentElementId: 'snap-el-0', childElementIds: [], tagName: 'button', attributes: { id: 'btn-added' }, text: 'Added', directText: 'Added', contextId: 'document' }],
		removedElementId: 'snap-el-3',
		mutateRecord: { attributes: { id: 'btn-1', class: 'btn', 'data-state': 'mutated' }, text: 'Changed action', directText: 'Changed action' },
	});
	const result = compareSnapshots(previous, current, { noiseRules: createNoiseRules() });
	assert.equal(result.status, 'completed');
	const types = result.changes.map(c => c.changeType);
	// Exactly one added, one removed, at least one attribute + one text change.
	assert.equal(types.filter(t => t === 'added').length, 1);
	assert.equal(types.filter(t => t === 'removed').length, 1);
	assert.ok(types.includes('attribute-change') || types.includes('class-change'));
	assert.ok(types.includes('text-change'));
	// No duplicate (same fingerprint, same type) records.
	const keys = result.changes.map(c => `${c.changeType}|${c.fingerprint?.primary}`);
	assert.equal(new Set(keys).size, keys.length, 'no duplicate change records');
});

test('SAF-DOM-0543: element move reported as moved, not removed+added', () => {
	// li#item-2 relocated from list-a to list-b (dom/snapshotFixtures
	// relocateElement scenario shape, in-memory).
	const base = (moved) => [
		{ elementId: 'a', parentElementId: null, childElementIds: ['ul-a', 'ul-b'], tagName: 'div', attributes: { id: 'root' }, contextId: 'document' },
		{ elementId: 'ul-a', parentElementId: 'a', childElementIds: moved ? [] : ['li-2'], tagName: 'ul', attributes: { id: 'list-a' }, contextId: 'document' },
		{ elementId: 'ul-b', parentElementId: 'a', childElementIds: moved ? ['li-2'] : [], tagName: 'ul', attributes: { id: 'list-b' }, contextId: 'document' },
		{ elementId: 'li-2', parentElementId: moved ? 'ul-b' : 'ul-a', childElementIds: [], tagName: 'li', attributes: { id: 'item-2' }, text: 'Item 2', directText: 'Item 2', contextId: 'document' }
	];
	const prev = fingerprintSnapshot({ documents: decodeSafariSnapshotPayload({ records: base(false), restrictions: [], counts: {} }, { limits: { maxElements: 20000, maxDepth: 60 } }).documents });
	const curr = fingerprintSnapshot({ documents: decodeSafariSnapshotPayload({ records: base(true), restrictions: [], counts: {} }, { limits: { maxElements: 20000, maxDepth: 60 } }).documents });
	const result = compareSnapshots(prev, curr, { noiseRules: createNoiseRules() });
	const types = result.changes.map(c => c.changeType);
	assert.equal(types.filter(t => t === 'moved' || t === 'parent-child-change').length, 1, `moved/parent-child-change once, got ${types.join(',')}`);
	assert.equal(types.filter(t => t === 'added').length, 0);
	assert.equal(types.filter(t => t === 'removed').length, 0);
});

test('SAF-DOM-0544: observer batches mutations with root kind, timestamps, dedup, and triggers onBatch', async () => {
	const records = [
		{ type: 'added', rootKind: 'document', contextId: 'document', target: { tag: 'p', id: 'new-paragraph', classes: [] }, at: '2026-12-09T00:00:00.001Z' },
		{ type: 'added', rootKind: 'document', contextId: 'document', target: { tag: 'p', id: 'new-paragraph', classes: [] }, at: '2026-12-09T00:00:00.002Z' }, // duplicate
		{ type: 'attribute', rootKind: 'shadow-root', contextId: 'document/shadow', attributeName: 'aria-expanded', target: { tag: 'span', id: null, classes: [] }, at: '2026-12-09T00:00:00.010Z' },
		{ type: 'added', rootKind: 'frame', contextId: 'document/frameinner', target: { tag: 'button', id: 'frame-btn', classes: [] }, at: '2026-12-09T00:00:00.020Z' }
	];
	let drainCount = 0;
	const facade = facadeFor((script) => {
		if (script.includes('instrumentRoot(document')) return { installed: true, observers: 3, shadowRoots: 1, rootKind: 'document', contextId: 'document' };
		if (script.includes('disconnect')) return { stopped: true };
		drainCount++;
		return { installed: true, records: drainCount === 1 ? records : [], restrictions: [] };
	});
	const batches = [];
	const observer = createSafariMutationObserverService({ facade, config: { mutationBatchMs: 500, mutationBatchMax: 200 }, logger: quiet, onBatch: (batch) => batches.push(batch) });
	const started = await observer.start();
	assert.equal(started.ok, true);
	await observer.drain();
	const closed = observer.closeBatch('window');
	assert.equal(closed.length, 1);
	assert.equal(closed[0].records.length, 3, 'duplicate dropped: 3 of 4 records survive');
	assert.equal(observer.status().deduplicated, 1);
	const kinds = new Set(closed[0].records.map(r => r.rootKind));
	assert.deepEqual([...kinds].sort(), ['document', 'frame', 'shadow-root']);
	assert.ok(closed[0].records.every(r => r.at && r.collectedAt), 'every record carries timestamps');
	assert.ok(closed[0].records.every(r => r.sessionId !== undefined));
	await observer.stop();
});

test('SAF-DOM-0545: burst beyond batchMax splits into multiple batches, none dropped', async () => {
	const big = [];
	for (let i = 0; i < 250; i++) big.push({ type: 'added', rootKind: 'document', contextId: 'document', target: { tag: 'div', id: `d-${i}`, classes: [] }, at: `2026-12-09T00:00:00.${String(i).padStart(3, '0')}Z` });
	let drained = false;
	const facade = facadeFor((script) => {
		if (script.includes('instrumentRoot(document')) return { installed: true, observers: 1, rootRoots: 0, rootKind: 'document', contextId: 'document' };
		if (script.includes('disconnect')) return { stopped: true };
		if (drained) return { installed: true, records: [], restrictions: [] };
		drained = true;
		return { installed: true, records: big, restrictions: [] };
	});
	const observer = createSafariMutationObserverService({ facade, config: { mutationBatchMs: 500, mutationBatchMax: 100 }, logger: quiet });
	await observer.start();
	await observer.drain();
	const closed = observer.closeBatch('batch-max');
	assert.equal(closed.length, 3, '250 records / max 100 → 3 batches');
	assert.deepEqual(closed.map(batch => batch.records.length), [100, 100, 50]);
});

test('SAF-DOM-0546: cross-origin iframe appears only as a restriction record, never as observed', async () => {
	let drained = false;
	const facade = facadeFor((script) => {
		if (script.includes('instrumentRoot(document')) return { installed: true, observers: 1, shadowRoots: 0, rootKind: 'document', contextId: 'document' };
		if (script.includes('disconnect')) return { stopped: true };
		if (drained) return { installed: true, records: [], restrictions: [] };
		drained = true;
		return {
			installed: true,
			records: [],
			restrictions: [{ contextId: 'document/framecross', reason: 'cross-origin iframe: access restricted by browser security policy' }]
		};
	});
	const observer = createSafariMutationObserverService({ facade, config: {}, logger: quiet });
	await observer.start();
	await observer.drain();
	const status = observer.status();
	assert.equal(status.restrictions.length, 1);
	assert.match(status.restrictions[0].reason, /cross-origin/);
	assert.equal(status.totalRecords, 0, 'no mutation records attributed to the cross-origin frame');
});

test('SAF-DOM-0547: state diff matrix — checked, disabled, value (property vs attribute), selection, expanded, modal, visibility', () => {
	const el = (over = {}) => ({ nodeIndex: 0, parentIndex: null, nodeName: 'INPUT', tagName: 'input', bounds: { x: 0, y: 0, width: 100, height: 20 }, visibilityState: 'visible', state: { checked: false, disabled: false, expanded: false }, inputValue: 'old', valueAttribute: 'old', fingerprint: { primary: '#field', confidence: 'high' }, attributes: { id: 'field', type: 'checkbox' }, ...over });
	const prev = { documents: [{ frameId: 'document', elements: [el()] }] };
	const curr = { documents: [{ frameId: 'document', elements: [el({ state: { checked: true, disabled: true, expanded: true }, inputValue: 'new runtime value', valueAttribute: 'old' })] }] };
	const result = diffInteractiveState(prev, curr);
	const fields = result.changes.map(c => c.field);
	assert.deepEqual(fields.sort(), ['checked', 'disabled', 'expanded', 'value']);
	const valueChange = result.changes.find(c => c.field === 'value');
	assert.equal(valueChange.newValue, 'new runtime value');
	assert.equal(valueChange.attributeValue, 'old'); // HTML attribute reported separately — never updates
	assert.match(valueChange.kind, /runtime property/);
	// Modal open/close
	const modalPrev = { documents: [{ frameId: 'document', elements: [{ nodeIndex: 1, parentIndex: null, nodeName: 'DIV', visibilityState: 'hidden', role: 'dialog', bounds: {}, fingerprint: { primary: '#modal' } }] }] };
	const modalCurr = { documents: [{ frameId: 'document', elements: [{ nodeIndex: 1, parentIndex: null, nodeName: 'DIV', visibilityState: 'visible', role: 'dialog', bounds: {}, fingerprint: { primary: '#modal' } }] }] };
	const modalResult = diffInteractiveState(modalPrev, modalCurr);
	assert.equal(modalResult.changes.filter(c => c.field === 'modal-open' && c.kind === 'modal-opened').length, 1);
});

test('SAF-DOM-0548: layout threshold matrix — sub-threshold yields none, over-threshold yields one, containment flagged', () => {
	const el = (bounds, over = {}) => ({ nodeIndex: 0, parentIndex: null, nodeName: 'DIV', bounds, visibilityState: 'visible', fingerprint: { primary: '#target' }, attributes: { id: 'target' }, ...over });
	// Sub-threshold: 3px move with threshold 8 → no change.
	let result = diffLayout({ documents: [{ frameId: 'document', elements: [el({ x: 0, y: 0, width: 100, height: 50 })] }] }, { documents: [{ frameId: 'document', elements: [el({ x: 3, y: 2, width: 101, height: 50 })] }] }, { layoutThresholdPx: 8 });
	assert.equal(result.changes.length, 0);
	// Over-threshold: 50px move → one position-shift.
	result = diffLayout({ documents: [{ frameId: 'document', elements: [el({ x: 0, y: 0, width: 100, height: 50 })] }] }, { documents: [{ frameId: 'document', elements: [el({ x: 50, y: 0, width: 100, height: 50 })] }] }, { layoutThresholdPx: 8 });
	assert.equal(result.changes.filter(c => c.kind === 'position-shift').length, 1);
	// Dimension over threshold.
	result = diffLayout({ documents: [{ frameId: 'document', elements: [el({ x: 0, y: 0, width: 100, height: 50 })] }] }, { documents: [{ frameId: 'document', elements: [el({ x: 0, y: 0, width: 200, height: 50 })] }] }, { layoutThresholdPx: 8 });
	assert.equal(result.changes.filter(c => c.kind === 'dimension-shift').length, 1);
	// Containment: element moved outside its parent's rect.
	const parent = (rect) => ({ nodeIndex: 0, parentIndex: null, nodeName: 'DIV', bounds: rect, visibilityState: 'visible', fingerprint: { primary: '#box' }, attributes: { id: 'box' } });
	const child = (rect, parentIndex) => ({ nodeIndex: 1, parentIndex, nodeName: 'P', bounds: rect, visibilityState: 'visible', fingerprint: { primary: '#mover' }, attributes: { id: 'mover' } });
	result = diffLayout(
		{ documents: [{ frameId: 'document', elements: [parent({ x: 0, y: 0, width: 200, height: 200 }), child({ x: 10, y: 10, width: 50, height: 20 }, 0)] }] },
		{ documents: [{ frameId: 'document', elements: [parent({ x: 0, y: 0, width: 200, height: 200 }), child({ x: 500, y: 10, width: 50, height: 20 }, 0)] }] },
		{ layoutThresholdPx: 8 });
	assert.ok(result.changes.some(c => c.kind === 'moved-out-of-container-candidate'), 'containment breach flagged as candidate');
	assert.ok(result.limitations.length > 0, 'complementary-not-replacement limitation carried');
});

test('SAF-DOM-0549: observer stop → navigation → reinitialize leaves no stale or duplicate records', async () => {
	let generation = 0;
	const pageRecords = [
		{ type: 'added', rootKind: 'document', contextId: 'document', target: { tag: 'p', id: 'pre-nav', classes: [] }, at: '2026-12-09T00:00:00.000Z' }
	];
	let drainCall = 0;
	const facade = facadeFor((script) => {
		if (script.includes('instrumentRoot(document')) { generation++; return { installed: true, observers: 1, shadowRoots: 0, rootKind: 'document', contextId: 'document', generation }; }
		if (script.includes('disconnect')) return { stopped: true };
		drainCall++;
		return { installed: true, records: drainCall === 1 ? pageRecords : [], restrictions: [] };
	});
	const observer = createSafariMutationObserverService({ facade, config: { mutationBatchMs: 100, mutationBatchMax: 50 }, logger: quiet });
	await observer.start();
	await observer.drain();
	await observer.stop();
	assert.equal(observer.status().running, false);
	// Reinitialize: stale buffer closed pre-navigation, fresh state.
	const reinit = await observer.reinitialize({ navigationUrl: 'https://example.com/next' });
	assert.equal(reinit.ok, true);
	assert.equal(observer.status().generation, 2, 'observers re-instrumented on the new document');
	assert.equal(observer.status().buffered, 0);
	// The pre-navigation batch was closed and preserved, attributed to generation 1.
	const batches = observer.status().batches;
	assert.ok(batches >= 1);
});

test('SAF-DOM-0550: sibling reorder (same child set, different order) reported as reordered, not added/removed', async () => {
	const comparator = createSafariSnapshotComparator({ logger: quiet, compareTimeoutMs: 2000 });
	// Same three children under #list, order rotated.
	const mk = (order) => [
		{ elementId: 'root', parentElementId: null, childElementIds: ['ul'], tagName: 'div', attributes: { id: 'root' }, contextId: 'document' },
		{ elementId: 'ul', parentElementId: 'root', childElementIds: order, tagName: 'ul', attributes: { id: 'list' }, contextId: 'document' },
		...order.map(id => ({ elementId: `li-${id}`, parentElementId: 'ul', childElementIds: [], tagName: 'li', attributes: { id }, text: id, directText: id, contextId: 'document' }))
	];
	const snap = (order) => fingerprintSnapshot({ documents: decodeSafariSnapshotPayload({ records: mk(order), restrictions: [], counts: {} }, { limits: { maxElements: 20000, maxDepth: 60 } }).documents });
	const previous = snap(['item-1', 'item-2', 'item-3']);
	const current = snap(['item-3', 'item-1', 'item-2']);
	const result = await comparator.compare(previous, current);
	const reorders = result.changes.filter(c => c.changeType === 'reordered');
	assert.equal(reorders.length, 1, `one reordered change (types: ${result.changes.map(c => c.changeType).join(',')})`);
	assert.equal(reorders[0].fingerprint.primary, '#list');
	assert.deepEqual(reorders[0].previousValue, ['#item-1', '#item-2', '#item-3']);
	assert.deepEqual(reorders[0].newValue, ['#item-3', '#item-1', '#item-2']);
	// Membership untouched: no added/removed for the reorder.
	assert.equal(result.changes.filter(c => c.changeType === 'added').length, 0);
	assert.equal(result.changes.filter(c => c.changeType === 'removed').length, 0);
	// Identical order → no reorder change.
	const same = await comparator.compare(previous, snap(['item-1', 'item-2', 'item-3']));
	assert.equal(same.changes.filter(c => c.changeType === 'reordered').length, 0);
});

test('SAF-DOM-0551: onBatch wires through to the engine captureAtMutationBatch (end-to-end)', async () => {
	// Fake driver: observer install + one drain of a document mutation;
	// snapshot capture returns a fixture payload.
	const captureCalls = [];
	const facade = {
		evaluate: async (script) => {
			if (script.includes('instrumentRoot(document')) return { ok: true, status: 'initialized', value: { installed: true, observers: 1, shadowRoots: 0, rootKind: 'document', contextId: 'document' } };
			if (script.includes('disconnect')) return { ok: true, status: 'initialized', value: { stopped: true } };
			if (script.includes('digestNode')) return { digest: 'stable', elements: 1 };
			return { ok: true, status: 'initialized', value: { records: [{ type: 'added', rootKind: 'document', contextId: 'document', target: { tag: 'p', id: 'from-mutation', classes: [] }, at: new Date().toISOString() }], restrictions: [] } };
		},
	};
	const service = createSafariSnapshotService({ facade, config: { maxElements: 20000, maxDepth: 60 }, logger: quiet });
	const engine = createSafariSnapshotEngine({ service, config: { triggers: ['mutation-batch'], minIntervalMs: 0 }, logger: quiet });
	const observer = createSafariMutationObserverService({
		facade,
		config: { mutationBatchMs: 50, mutationBatchMax: 200 },
		logger: quiet,
		// THE wiring under test: a closed mutation batch triggers the engine's
		// mutation-batch capture.
		onBatch: async (batch) => {
			const out = await engine.captureAtMutationBatch({ projectId: 'p', runId: 'r-mut', pageUrl: 'u', testStep: `mutation batch ${batch.batchId}` });
			captureCalls.push({ batchId: batch.batchId, status: out.status });
		},
	});
	await observer.start();
	await observer.drain();
	const closed = await Promise.all(observer.closeBatch('window').length ? [] : []); // closeBatch returns batches synchronously
	// The onBatch callback runs asynchronously — give it a turn to complete.
	await new Promise(resolve => setTimeout(resolve, 20));
	assert.equal(captureCalls.length, 1, 'one engine capture fired for the closed batch');
	assert.equal(captureCalls[0].status, 'completed', 'fixture payload (no restrictions) → completed');
	assert.equal(engine.stats().captures, 1);
	await observer.stop();
});
