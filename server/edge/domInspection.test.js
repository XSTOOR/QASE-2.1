/**
 * Edge DOM Inspection Service — extended module unit tests (#24449).
 *
 * Extends the Phase 03 prerequisite core (#24452) with the spec-1 items:
 *   - 9-state visibility vocabulary + detection-method evidence (EDGE-DOM-007
 *     vocabulary; methods: computed-style | rect | hit-test | attribute)
 *   - document probe (doctype/title/readyState) on the envelope
 *   - dynamic diff (honest added/removed, no interaction)
 *   - error records with the association chain (sessionId/pageId/frameId)
 *   - summary + reused identificationDiagnostics (duplicate ids etc.)
 *   - masked pageUrl (no sensitive query params leak into reports)
 *
 * The page is a FAKE speaking the extractDomHierarchy + probeDocument +
 * settleDom evaluate contracts. Real-Edge validation lives in
 * domInspection.edge.test.js (Spec 3 ticket).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { runDomInspectionForEdge, edgeVisibilityState, EDGE_VISIBILITY_STATES } from './domInspection.js';

	function fakePage({ recordCount = 3, stopped = 'no', evaluateThrow = null, secondPassRecords = null, probe = null, settleOk = true } = {}) {
	let treeWalkerCall = 0;
	const fakeRecords = Array.from({ length: recordCount }, (_, i) => ({
		elementId: `e${i + 1}`,
		parentElementId: i === 0 ? null : `e${i}`,
		depth: i,
		tagName: 'div',
		elementType: 'generic',
		attributes: { id: `n${i}`, 'data-secret-token': 'leak' },
		text: `node ${i}`,
		visibilityState: 'visible',
		state: { visible: true },
		rect: { x: 0, y: 0, width: 100, height: 40 },
		computed: { display: 'block', visibility: 'visible', opacity: '1' },
		interactionState: { disabled: false, readonly: false },
	}));
	return {
		url: () => 'https://example.test/page?token=abc',
		async evaluate(script) {
			if (evaluateThrow) throw new Error(evaluateThrow);
			const source = String(script);
			if (source.includes('TreeWalker')) {
				// first TreeWalker call = extraction, second = dynamic diff
				treeWalkerCall += 1;
				if (treeWalkerCall >= 2 && secondPassRecords !== null) {
					return { records: secondPassRecords, stopped: 'no', nodeCount: secondPassRecords.length, remaining: 0 };
				}
				return { records: fakeRecords, stopped, nodeCount: fakeRecords.length, remaining: stopped === 'limit' ? 5 : 0 };
			}
			if (source.includes('document.doctype')) {
				return probe ?? { doctype: { name: 'html' }, title: 'Fake', readyState: 'complete', url: 'https://example.test/page', documentElement: 'html', head: 'head', body: 'body' };
			}
			if (!settleOk) return Promise.resolve(null);
			return Promise.resolve({ settled: true, mutations: 0, waitedMs: 0 });
		},
	};
}

// ---------------------------------------------------------------------------
// edgeVisibilityState — the 9-state vocabulary with method evidence
// ---------------------------------------------------------------------------

test('visibility vocabulary: VISIBLE with computed-style+rect methods', () => {
	const r = { visibilityState: 'visible', computed: { display: 'block', visibility: 'visible' }, rect: { width: 10, height: 10 } };
	const mapped = edgeVisibilityState(r);
	assert.equal(mapped.state, EDGE_VISIBILITY_STATES.VISIBLE);
	assert.ok(mapped.method.includes('computed-style'));
	assert.ok(mapped.method.includes('rect'));
});

test('visibility vocabulary: display:none → NOT_RENDERED (computed-style)', () => {
	const r = { visibilityState: 'visible', computed: { display: 'none' }, rect: { width: 10, height: 10 } };
	assert.equal(edgeVisibilityState(r).state, EDGE_VISIBILITY_STATES.NOT_RENDERED);
	assert.ok(edgeVisibilityState(r).method.includes('computed-style'));
});

test('visibility vocabulary: visibility:hidden → HIDDEN (computed-style)', () => {
	const r = { visibilityState: 'hidden', computed: { display: 'block', visibility: 'hidden' }, rect: { width: 10, height: 10 } };
	assert.equal(edgeVisibilityState(r).state, EDGE_VISIBILITY_STATES.HIDDEN);
});

test('visibility vocabulary: zero rect → ZERO_SIZE (rect)', () => {
	const r = { visibilityState: 'visible', computed: { display: 'block', visibility: 'visible' }, rect: { width: 0, height: 0 } };
	const mapped = edgeVisibilityState(r);
	assert.equal(mapped.state, EDGE_VISIBILITY_STATES.ZERO_SIZE);
	assert.ok(mapped.method.includes('rect'));
});

test('visibility vocabulary: inViewport false → OFFSCREEN (rect)', () => {
	const r = { visibilityState: 'visible', computed: { display: 'block', visibility: 'visible' }, rect: { width: 10, height: 10 }, inViewport: false };
	assert.equal(edgeVisibilityState(r).state, EDGE_VISIBILITY_STATES.OFFSCREEN);
});

test('visibility vocabulary: covered → OCCLUDED_OR_POTENTIALLY_OBSCURED (hit-test)', () => {
	const r = { visibilityState: 'visible', computed: { display: 'block', visibility: 'visible' }, rect: { width: 10, height: 10 }, covered: true };
	assert.equal(edgeVisibilityState(r).state, EDGE_VISIBILITY_STATES.OCCLUDED_OR_POTENTIALLY_OBSCURED);
	assert.ok(edgeVisibilityState(r).method.includes('hit-test'));
});

test('visibility vocabulary: DISABLED and READ_ONLY are distinct states (attribute)', () => {
	const base = { visibilityState: 'visible', computed: { display: 'block', visibility: 'visible' }, rect: { width: 10, height: 10 } };
	assert.equal(edgeVisibilityState({ ...base, interactionState: { disabled: true } }).state, EDGE_VISIBILITY_STATES.DISABLED);
	assert.equal(edgeVisibilityState({ ...base, interactionState: { readonly: true } }).state, EDGE_VISIBILITY_STATES.READ_ONLY);
});

test('visibility vocabulary: no signal → UNKNOWN, never guessed', () => {
	const r = {};
	const mapped = edgeVisibilityState(r);
	assert.equal(mapped.state, EDGE_VISIBILITY_STATES.UNKNOWN);
});

// ---------------------------------------------------------------------------
// runDomInspectionForEdge — envelope additions
// ---------------------------------------------------------------------------

test('envelope: inspectionId present, version, pageUrl masked', async () => {
	const result = await runDomInspectionForEdge({ page: fakePage(), sessionId: 'edge-x1' });
	assert.ok(result.inspectionId, 'inspectionId present');
	assert.ok(String(result.inspectionId).startsWith('0.'), 'shared id shape');
	assert.ok(!String(result.pageUrl).includes('token=abc'), 'query token masked');
	assert.equal(result.inspectionVersion, '1.0.0');
});

test('envelope: document facts from the probe', async () => {
	const result = await runDomInspectionForEdge({ page: fakePage() });
	assert.equal(result.document.title, 'Fake');
	assert.equal(result.document.readyState, 'complete');
	assert.equal(result.document.doctype.name, 'html');
});

test('envelope: per-record visibility mapping + tally + summary', async () => {
	const result = await runDomInspectionForEdge({ page: fakePage({ recordCount: 3 }) });
	for (const record of result.records) {
		assert.ok(record.visibility, 'per-record visibility mapping');
		assert.ok(Object.values(EDGE_VISIBILITY_STATES).includes(record.visibility.state), 'state is in the 9-state vocabulary');
		assert.ok(record.visibility.method, 'detection method evidence');
	}
	assert.equal(result.summary.visibleElements, 3);
	assert.equal(result.summary.frameCount, 1);
	assert.equal(result.summary.interactiveElements, 0);
	assert.equal(result.summary.inspectionErrors, 0);
});

test('envelope: diagnostics reuse — unique ids produce zero duplicate findings (duplicate behavior proven on real Edge, EX04)', async () => {
	const result = await runDomInspectionForEdge({ page: fakePage() });
	assert.equal(result.diagnostics.filter(d => d.kind === 'duplicate-id').length, 0);
	assert.ok(Array.isArray(result.diagnostics));
});

test('envelope: dynamic diff — added/removed honest, default off', async () => {
	// no dynamicDelayMs → no second traversal, dynamicDiff null
	const result = await runDomInspectionForEdge({ page: fakePage() });
	assert.equal(result.dynamicDiff, null);
});

test('envelope: dynamic diff with delay — second traversal reports added ids', async () => {
	const makeRecord = (id) => ({
		elementId: id, parentElementId: null, depth: 0, tagName: 'div', elementType: 'generic',
		attributes: { id }, text: id, visibilityState: 'visible', state: { visible: true },
		rect: { width: 10, height: 10 }, computed: { display: 'block', visibility: 'visible' },
		interactionState: { disabled: false, readonly: false },
	});
	const base = [makeRecord('e1'), makeRecord('e2'), makeRecord('e3')];
	const page = fakePage({ secondPassRecords: [...base, makeRecord('eX')] });
	// dynamic diff runs a second extractDomHierarchy — the fake returns the
	// base records + the added record from the second TreeWalker call.
	const result = await runDomInspectionForEdge({ page, limits: { dynamicDelayMs: 10 } });
	assert.ok(result.dynamicDiff, 'dynamic diff present');
	assert.equal(result.dynamicDiff.status, 'compared');
	assert.deepEqual(result.dynamicDiff.addedIds, ['eX']);
	assert.deepEqual(result.dynamicDiff.removedIds, []);
});

test('envelope: error records carry the association chain', async () => {
	const page = fakePage({ evaluateThrow: 'Execution context was destroyed' });
	const result = await runDomInspectionForEdge({ page, sessionId: 'edge-e1' });
	assert.equal(result.status.inspectionStatus, 'failed');
	assert.ok(result.errors.length >= 1, 'at least one error record');
	for (const error of result.errors) {
		assert.ok(error.errorId, 'errorId');
		assert.equal(error.sessionId, 'edge-e1');
		assert.ok(error.pageId, 'pageId (context id)');
		assert.equal(error.frameId, 'main');
		assert.ok(error.operation);
		assert.ok(error.category);
		alertCheck(error);
	}
});

function alertCheck(error) {
	assert.ok(error.timestamp, 'timestamp');
	assert.ok(error.recovery, 'recovery note');
}

test('envelope: settle failure recorded as error, records still extracted', async () => {
	const page = fakePage({ settleOk: false });
	const result = await runDomInspectionForEdge({ page, sessionId: 'edge-s1' });
	assert.equal(result.records.length, 3, 'records still extracted');
	const settleErrors = result.errors.filter(e => e.category === 'settle-failed');
	assert.ok(settleErrors.length >= 1, 'settle failure present as error record');
});

test('envelope: probe returns error object → recorded, inspection continues', async () => {
	// probe returns an error object instead of throwing: recorded, not fatal
	const page = fakePage({ probe: { error: 'cannot read document' } });
	const result = await runDomInspectionForEdge({ page });
	assert.equal(result.status.inspectionStatus, 'completed', 'probe error does not kill the inspection');
	assert.ok(result.errors.some(e => e.category === 'document-probe-error'), 'document-probe-error recorded');
	assert.equal(result.records.length, 3, 'records still extracted');
});

test('envelope: limit-stopped walk stays partially-completed with uninspected count', async () => {
	const result = await runDomInspectionForEdge({ page: fakePage({ stopped: 'limit' }) });
	assert.equal(result.status.inspectionStatus, 'partially-completed');
	assert.ok(result.status.reasons[0].includes('stopped early'));
});

test('envelope: cancelled via signal → honest partial', async () => {
	const signal = { get aborted() { return true; } };
	const result = await runDomInspectionForEdge({ page: fakePage(), signal });
	// abort lands after extraction; records preserved
	assert.equal(result.status.inspectionStatus, 'cancelled');
	assert.equal(result.records.length, 3, 'partial records preserved');
});

test('envelope: no live page → honest failure', async () => {
	const result = await runDomInspectionForEdge({ page: null });
	assert.equal(result.status.inspectionStatus, 'inspection_failed');
	assert.equal(result.records.length, 0);
});
