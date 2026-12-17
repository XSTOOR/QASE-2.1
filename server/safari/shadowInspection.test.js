/**
 * Safari DOM Phase 04 — Shadow DOM inspection service tests (ticket #23651).
 *
 * LABELED FAKES only: payload shapes from the V2 extraction script, probe
 * results from a fake facade. Never presented as proof of native Safari
 * behavior. Live Safari validation deferred until a macOS WebDriver endpoint
 * exists (deviation authorized 2026-12-08).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	extractShadowHosts,
	findHostElementId,
	createShadowInspectionSummary,
	inspectClosedShadowBoundaries,
	SHADOW_HOST_STATUS
} from './shadowInspection.js';

/** FAKE — a raw record per the V2 extraction script's shape. */
function rawRecord(elementId, parentElementId, tagName, contextId, extra = {}) {
	return {
		elementId,
		parentElementId,
		childElementIds: [],
		tagName,
		role: '',
		attributes: {},
		text: '',
		contextId,
		...extra
	};
}

/** FAKE facade — labeled, evaluate returns canned probe results. */
function fakeFacade({ evaluateResults } = {}) {
	const calls = [];
	return {
		_label: 'FAKE_SAFARI_PAGE_FACADE',
		calls,
		async evaluate(script) {
			calls.push(script);
			const entry = evaluateResults?.shift();
			if (entry instanceof Error) throw entry;
			return entry;
		}
	};
}

test('extractShadowHosts identifies open shadow hosts with their context chains', () => {
	// FAKE payload: main doc (host) → open shadow root → div; nested host inside.
	const payload = {
		records: [
			rawRecord('safari-el-0', null, 'html', 'document'),
			rawRecord('safari-el-1', 'safari-el-0', 'my-widget', 'document', { attributes: {} }),
			rawRecord('safari-el-2', 'safari-el-1', 'div', 'document/shadow'),
			rawRecord('safari-el-3', 'safari-el-2', 'my-nested', 'document/shadow'),
			rawRecord('safari-el-4', 'safari-el-3', 'button', 'document/shadow/shadow'),
			rawRecord('safari-el-5', 'safari-el-2', 'input', 'document/shadow')
		],
		restrictions: [],
		closedShadowHosts: ['x-closed']
	};
	const result = extractShadowHosts(payload);
	const outerHost = result.hosts.find(h => h.hostElementId === 'safari-el-1');
	assert.ok(outerHost, 'outer host identified');
	assert.equal(outerHost.status, SHADOW_HOST_STATUS.OPEN);
	assert.equal(outerHost.tagName, 'my-widget');
	assert.equal(outerHost.shadowContextId, 'document/shadow');
	assert.equal(outerHost.nested, false);
	const nestedHost = result.hosts.find(h => h.hostElementId === 'safari-el-3');
	assert.ok(nestedHost, 'nested host inside another shadow root identified');
	assert.equal(nestedHost.nested, true);
	assert.equal(nestedHost.shadowContextId, 'document/shadow/shadow');
	// Element counts: records whose contextId starts with each shadow chain.
	// el-2..el-5 all live under 'document/shadow' (incl. nested chain el-4).
	assert.equal(outerHost.elementCount, 4);
	assert.equal(nestedHost.elementCount, 1); // el-4 under document/shadow/shadow
});

test('extractShadowHosts: elements in the same shadow root do not mint duplicate hosts', () => {
	const payload = {
		records: [
			rawRecord('safari-el-0', null, 'my-widget', 'document'),
			rawRecord('safari-el-1', 'safari-el-0', 'div', 'document/shadow'),
			rawRecord('safari-el-2', 'safari-el-0', 'span', 'document/shadow')
		],
		restrictions: []
	};
	const result = extractShadowHosts(payload);
	assert.equal(result.hosts.length, 1, 'one host, not one per shadow element');
	assert.equal(result.shadowElementCount, 2);
});

test('extractShadowHosts: closed boundaries are limitation records only — no internals, no throw', () => {
	const payload = {
		records: [rawRecord('safari-el-0', null, 'div', 'document')],
		restrictions: [],
		closedShadowHosts: ['x-closed-a', 'x-closed-b']
	};
	const result = extractShadowHosts(payload);
	assert.equal(result.closedBoundaryHosts.length, 2);
	for (const boundary of result.closedBoundaryHosts) {
		assert.equal(boundary.status, SHADOW_HOST_STATUS.CLOSED_SUSPECT);
		assert.equal(boundary.limitation, true);
		assert.match(boundary.reason, /inaccessible by design/);
		assert.equal(Object.keys(boundary).includes('elements'), false, 'no internal content fields');
	}
});

test('extractShadowHosts: custom elements / web components identified', () => {
	const payload = {
		records: [
			rawRecord('safari-el-0', null, 'my-widget', 'document'),
			rawRecord('safari-el-1', 'safari-el-0', 'div', 'document'),
			rawRecord('safari-el-2', 'safari-el-1', 'data-grid', 'document')
		],
		restrictions: []
	};
	const result = extractShadowHosts(payload);
	assert.equal(result.customElements.length, 2);
	assert.deepEqual(result.customElements.map(c => c.tagName).sort(), ['data-grid', 'my-widget']);
});

test('extractShadowHosts: detached host mid-walk (dead-end parent chain) is skipped honestly, no throw', () => {
	const payload = {
		records: [
			// Parent link points at an id that does not exist (detached).
			rawRecord('safari-el-9', 'safari-el-missing', 'div', 'document/shadow')
		],
		restrictions: []
	};
	const result = extractShadowHosts(payload);
	assert.equal(result.hosts.length, 0, 'no host fabricated for a dead-end chain');
});

test('extractShadowHosts: host cap truncation is recorded, never silent', () => {
	const records = [rawRecord('safari-el-0', null, 'div', 'document')];
	for (let i = 1; i <= 12; i += 1) {
		records.push(rawRecord(`safari-el-${i}`, 'safari-el-0', 'my-widget', 'document'));
		records.push(rawRecord(`safari-el-${i}-s`, `safari-el-${i}`, 'div', 'document/shadow'));
	}
	const result = extractShadowHosts(payloadOf(records), { maxHosts: 5 });
	assert.equal(result.truncated, true);
	assert.equal(result.hosts.length, 5);
});

function payloadOf(records) {
	return { records, restrictions: [], closedShadowHosts: [] };
}

test('findHostElementId walks parent links to the parent-context boundary', () => {
	// FAKE shape per the V2 script: shadow children chain up through the
	// shadow context to the host element in the parent context.
	const byId = new Map([
		['el-3', rawRecord('el-3', 'el-2', 'span', 'document/shadow')],
		['el-2', rawRecord('el-2', 'el-1', 'div', 'document/shadow')],
		['el-1', rawRecord('el-1', null, 'host-el', 'document')]
	]);
	assert.equal(findHostElementId(byId.get('el-3'), byId, 'document'), 'el-1');
	// Walk that dead-ends before reaching the parent context (no boundary match).
	const byId2 = new Map([
		['el-3', rawRecord('el-3', 'el-2', 'span', 'document/shadow')],
		['el-2', rawRecord('el-2', null, 'div', 'document/shadow/deeper')]
	]);
	assert.equal(findHostElementId(byId2.get('el-3'), byId2, 'document'), null);
});

test('createShadowInspectionSummary counts only actual results', () => {
	const summary = createShadowInspectionSummary({
		hosts: [{}, {}, {}],
		closedBoundaryHosts: [{}],
		shadowElementCount: 42,
		truncated: false,
		customElements: [{}, {}]
	});
	assert.deepEqual(summary, {
		hostCount: 3,
		closedBoundaryCount: 1,
		shadowElementCount: 42,
		customElementCount: 2,
		truncated: false
	});
});

test('inspectClosedShadowBoundaries: probe success returns suspects', async () => {
	const facade = fakeFacade({
		evaluateResults: [{ ok: true, status: 'initialized', value: { closedShadowHosts: ['x-a', 'x-b'] } }]
	});
	const result = await inspectClosedShadowBoundaries(facade, { probeScript: '(() => ({closedShadowHosts: []}))()' });
	assert.equal(result.ok, true);
	assert.deepEqual(result.data.closedShadowHosts, ['x-a', 'x-b']);
	assert.equal(result.data.probeError, null);
	assert.equal(facade.calls.length, 1, 'probe executed once through the facade');
});

test('inspectClosedShadowBoundaries: facade failure propagates its status verbatim', async () => {
	const facade = fakeFacade({
		evaluateResults: [{ ok: false, status: 'connection_failed', reason: 'endpoint dead' }]
	});
	const result = await inspectClosedShadowBoundaries(facade, { probeScript: 'probe' });
	assert.equal(result.ok, false);
	assert.equal(result.status, 'connection_failed');
	assert.equal(result.reason, 'endpoint dead');
});

test('inspectClosedShadowBoundaries: thrown error becomes an honest probeError record, never a crash', async () => {
	const facade = fakeFacade({ evaluateResults: [new Error('detached document')] });
	const result = await inspectClosedShadowBoundaries(facade, { probeScript: 'probe' });
	assert.equal(result.ok, true);
	assert.equal(result.status, 'partially completed');
	assert.equal(result.data.closedShadowHosts.length, 0);
	assert.equal(result.data.probeError.errorType, 'closed_shadow_probe_failed');
	assert.match(result.data.probeError.description, /detached document/);
	assert.ok(result.data.probeError.timestamp);
});

test('inspectClosedShadowBoundaries: missing facade throws a clear TypeError', async () => {
	await assert.rejects(
		() => inspectClosedShadowBoundaries(null, { probeScript: 'probe' }),
		/requires a page facade/
	);
});

test('inspectClosedShadowBoundaries: missing probe script returns initialization_failed', async () => {
	const result = await inspectClosedShadowBoundaries(fakeFacade(), {});
	assert.equal(result.ok, false);
	assert.equal(result.status, 'initialization_failed');
});
