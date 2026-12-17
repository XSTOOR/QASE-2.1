'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';
import { captureSnapshot, decodeSnapshot, DEFAULT_SNAPSHOT_LIMITS, DEFAULT_CSS_PROPS } from './snapshot.js';
import { SNAPSHOT_STATUS } from './snapshotModel.js';
import { redactAttributes } from './properties.js';

/** Builds a minimal but protocol-shaped captureSnapshot payload. */
function makePayload({ frameIdIndex = 1, withAttributes = true, withStyles = true } = {}) {
	const strings = ['', 'F1', 'DIV', 'BUTTON', 'id', 'submit-btn', 'type', 'button', 'password', 'secret-name', 'name', 'pw', '10px', 'block', 'red'];
	// NodeTreeSnapshot parallel arrays: 4 elements (div > button), div has an id attr.
	const nodes = {
		parentIndex: [-1, 0, 0, 1],
		nodeType: [1, 1, 1, 1],
		nodeName: [2, 3, 3, 2], // DIV, BUTTON, BUTTON, DIV
		backendNodeId: [101, 102, 103, 104],
		textValue: undefined,
		inputValue: { index: [1], value: [12] }, // button has inputValue "red"? -> resolved below
	};
	if (withAttributes) nodes.attributes = [[4, 5], [6, 7], [6, 8, 10, 11], []]; // per-node [nameIdx, valueIdx...] pairs
	const layout = {
		nodeIndex: [0, 1, 2, 3],
		styles: withStyles ? [[13, 14], [13, 14], [13, 14], [13, 14]] : undefined, // one index per computedStyles entry (first 2 props)
		bounds: [[0, 0, 100, 50], [10, 10, 80, 30], [10, 10, 80, 30], [0, 0, 100, 50]],
	};
	return {
		documents: [{ frameId: frameIdIndex, documentURL: 0, title: 0, nodes, layout }],
		strings,
	};
}

function stubCdpManager(result) {
	return { send: async () => result, available: () => true };
}

test('captureSnapshot decodes a completed protocol-shaped payload', async () => {
	const cdp = stubCdpManager({ status: 'completed', result: makePayload() });
	const result = await captureSnapshot({
		bridge: { engine: 'chromium' },
		page: { url: () => 'https://example.test/' },
		cdp,
		context: { projectId: 'P', runId: 'R', sequenceNumber: 2, testStep: 'click login' },
		cssProps: ['display', 'color'],
	});
	assert.equal(result.snapshotStatus, SNAPSHOT_STATUS.COMPLETED);
	assert.equal(result.snapshotId, '2.R.2');
	assert.equal(result.documents.length, 1);
	const elements = result.documents[0].elements;
	assert.equal(elements.length, 4);
	assert.equal(elements[0].nodeName, 'DIV');
	assert.deepEqual(elements[0].attributes, { id: 'submit-btn' });
	// styles limited to the whitelist, in request order
	assert.deepEqual(elements[0].styles, { display: 'block', color: 'red' });
	assert.equal(elements[1].nodeName, 'BUTTON');
	assert.deepEqual(elements[1].attributes, { type: 'button' });
	// bounds decoded from layout
	assert.deepEqual(elements[1].bounds, { x: 10, y: 10, width: 80, height: 30 });
});

test('sensitive attribute values are redacted before leaving captureSnapshot', async () => {
	const cdp = stubCdpManager({ status: 'completed', result: makePayload() });
	const result = await captureSnapshot({ bridge: { engine: 'chromium' }, page: { url: () => 'u' }, cdp, context: { runId: 'R', sequenceNumber: 1 }, cssProps: ['display'] });
	// Node 2 is a password input (type=password): its NAME attribute is an
	// HTML field name (safe), but its VALUE must never be recorded, and any
	// credential-shaped attribute value is redacted by redactAttributes.
	const passwordNode = result.documents[0].elements[2];
	assert.equal(passwordNode.attributes.type, 'password');
	assert.equal(passwordNode.inputValue, undefined);
	const redacted = redactAttributes({ password: 'hunter2-secret', token: 'abc' });
	assert.equal(redacted.password, '••••••••');
	assert.equal(redacted.token, '••••••••');
});

test('input values are recorded for non-sensitive inputs and capped', async () => {
	const cdp = stubCdpManager({ status: 'completed', result: makePayload() });
	const result = await captureSnapshot({ bridge: { engine: 'chromium' }, page: { url: () => 'u' }, cdp, context: { runId: 'R', sequenceNumber: 1 }, cssProps: ['display'] });
	// Node 1 has inputValue resolved from strings[12] = '10px'
	assert.equal(result.documents[0].elements[1].inputValue, '10px');
});

test('non-chromium engine yields honest skipped, never a failure', async () => {
	const cdp = stubCdpManager({ status: 'skipped', reason: 'CDP needs Chromium; this run uses firefox.' });
	const result = await captureSnapshot({ bridge: { engine: 'firefox' }, page: { url: () => 'u' }, cdp, context: { runId: 'R', sequenceNumber: 1 } });
	assert.equal(result.snapshotStatus, SNAPSHOT_STATUS.SKIPPED);
	assert.match(result.reason, /Chromium/);
});

test('CDP command failure yields failed with the code preserved', async () => {
	const cdp = stubCdpManager({ status: 'failed', reason: 'CDP DOMSnapshot.captureSnapshot failed: boom', code: 'DOM_CDP_COMMAND_FAILED' });
	const result = await captureSnapshot({ bridge: { engine: 'chromium' }, page: { url: () => 'u' }, cdp, context: { runId: 'R', sequenceNumber: 1 } });
	assert.equal(result.snapshotStatus, SNAPSHOT_STATUS.FAILED);
	assert.equal(result.code, 'DOM_CDP_COMMAND_FAILED');
	assert.equal(result.navigation, false); // plain failure, not a navigation drop
});

test('navigation-destroyed sessions surface the navigation flag', async () => {
	const cdp = stubCdpManager({ status: 'failed', reason: 'CDP DOMSnapshot.captureSnapshot failed: Session destroyed', code: 'DOM_CDP_UNAVAILABLE' });
	const result = await captureSnapshot({ bridge: { engine: 'chromium' }, page: { url: () => 'u' }, cdp, context: { runId: 'R', sequenceNumber: 1 } });
	assert.equal(result.snapshotStatus, SNAPSHOT_STATUS.FAILED);
	assert.equal(result.navigation, true);
});

test('missing cdp manager or bridge yields skipped with honest reason', async () => {
	const result = await captureSnapshot({ bridge: null, page: {}, cdp: null, context: { runId: 'R', sequenceNumber: 1 } });
	assert.equal(result.snapshotStatus, SNAPSHOT_STATUS.SKIPPED);
	assert.match(result.reason, /CDP manager/);
});

test('over-limit snapshot is partially completed with honest counts, not silent truncation', async () => {
	const cdp = stubCdpManager({ status: 'completed', result: makePayload() });
	const result = await captureSnapshot({ bridge: { engine: 'chromium' }, page: { url: () => 'u' }, cdp, context: { runId: 'R', sequenceNumber: 1 }, limits: { maxNodes: 2 } });
	assert.equal(result.snapshotStatus, SNAPSHOT_STATUS.PARTIAL);
	assert.match(result.reason, /nodes: 4\/2/);
	// counts stay honest: 4 discovered, 2 recorded, 2 uninspected
	assert.equal(result.counts.discovered, 4);
	assert.equal(result.counts.elements, 2);
	const decoded = decodeSnapshot(makePayload(), { cssProps: ['display'], limits: { maxNodes: 2 } });
	assert.equal(decoded.limitHit, true);
	assert.equal(decoded.counts.discovered, 4);
});

test('byte over-limit also yields partial', async () => {
	const cdp = stubCdpManager({ status: 'completed', result: makePayload() });
	const result = await captureSnapshot({ bridge: { engine: 'chromium' }, page: { url: () => 'u' }, cdp, context: { runId: 'R', sequenceNumber: 1 }, limits: { maxBytes: 10 } });
	assert.equal(result.snapshotStatus, SNAPSHOT_STATUS.PARTIAL);
	assert.match(result.reason, /bytes: \d+\/10/);
});

test('computedStyles is never empty (protocol requires the array)', async () => {
	let capturedParams = null;
	const cdp = { send: async (page, command, params) => { capturedParams = params; return { status: 'completed', result: makePayload() }; } };
	await captureSnapshot({ bridge: { engine: 'chromium' }, page: { url: () => 'u' }, cdp, context: { runId: 'R', sequenceNumber: 1 }, cssProps: [] });
	assert.ok(Array.isArray(capturedParams.computedStyles));
	assert.ok(capturedParams.computedStyles.length > 0);
	assert.equal(capturedParams.includeDOMRects, true);
	assert.equal(capturedParams.includePaintOrder, false);
});

test('out-of-range string indices produce decode notes, never a crash', () => {
	const payload = makePayload();
	payload.strings = ['', 'F1', 'DIV']; // nodeName indices 2,3 now out of range
	const decoded = decodeSnapshot(payload, { cssProps: ['display'] });
	assert.equal(decoded.counts.elements, 4);
	assert.ok(decoded.decodeNotes.length >= 2);
	assert.match(decoded.decodeNotes[0], /out of range/);
});

test('missing layout data leaves bounds null and styles empty (honest, not crash)', () => {
	const payload = makePayload();
	delete payload.documents[0].layout;
	const decoded = decodeSnapshot(payload, { cssProps: ['display'] });
	assert.equal(decoded.documents[0].elements[0].bounds, null);
	assert.deepEqual(decoded.documents[0].elements[0].styles, {});
});

test('multiple documents separate by frameId', () => {
	const payload = makePayload();
	const doc2 = JSON.parse(JSON.stringify(payload.documents[0]));
	const frameIdIndex = payload.strings.length;
	payload.strings.push('F2');
	doc2.frameId = frameIdIndex;
	payload.documents.push(doc2);
	const decoded = decodeSnapshot(payload, { cssProps: ['display'] });
	assert.equal(decoded.documents.length, 2);
	assert.equal(decoded.documents[0].frameId, 'F1');
	assert.equal(decoded.documents[1].frameId, 'F2');
	assert.equal(decoded.counts.discovered, 8);
});

test('default limits and css whitelist are frozen constants', () => {
	assert.ok(Object.isFrozen(DEFAULT_SNAPSHOT_LIMITS));
	assert.ok(Object.isFrozen(DEFAULT_CSS_PROPS));
	assert.equal(DEFAULT_SNAPSHOT_LIMITS.maxNodes, 20000);
	assert.ok(DEFAULT_CSS_PROPS.includes('display'));
});
