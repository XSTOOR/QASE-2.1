/**
 * Edge DOM inspection service tests (PHASE 03 · spec 2, #24450).
 *
 * Fake sessionManager (live fake page from the domInspection.test.js
 * contract): honest not_found/closed statuses, navigation failure downgrade,
 * ring buffer, provenance from the session record (never fabricated).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createEdgeDomInspectionService } from './domInspectionService.js';

function fakePage({ recordCount = 3 } = {}) {
	const fakeRecords = Array.from({ length: recordCount }, (_, i) => ({
		elementId: `e${i + 1}`, parentElementId: i === 0 ? null : `e${i}`, depth: i,
		tagName: 'div', elementType: 'generic', attributes: { id: `n${i}` },
		text: `node ${i}`, visibilityState: 'visible', state: { visible: true },
		rect: { x: 0, y: 0, width: 100, height: 40 },
		computed: { display: 'block', visibility: 'visible' },
		interactionState: { disabled: false, readonly: false },
	}));
	const page = {
		url: () => 'https://example.test/',
		async evaluate(script) {
			const source = String(script);
			if (source.includes('TreeWalker')) return { records: fakeRecords, stopped: 'no', nodeCount: fakeRecords.length, remaining: 0 };
			if (source.includes('document.doctype')) return { doctype: { name: 'html' }, title: 'T', readyState: 'complete', url: 'https://example.test/' };
			return Promise.resolve({ settled: true, mutations: 0, waitedMs: 0 });
		},
	};
	page.goto = async () => {};
	return page;
}

function fakeSessionManager({ page = null, status = 'active', browserVersion = '124.0.2478.67' } = {}) {
	const records = new Map();
	records.set('edge-s1', { sessionId: 'edge-s1', status, browserName: 'Microsoft Edge', browserVersion, browserChannel: 'stable (executable-path)', headless: true });
	return {
		records,
		lookup: (id) => records.get(id) ?? null,
		createSession: async () => ({}),
		_entry: (id) => (records.get(id) ? { record: records.get(id), page, status } : null),
	};
}

test('constructor: no session manager → throws (honest)', () => {
	assert.throws(() => createEdgeDomInspectionService({ sessionManager: null }), /live Edge session manager/);
});

test('runFor: unknown session → not_found edgeResult', async () => {
	const service = createEdgeDomInspectionService({ sessionManager: fakeSessionManager() });
	const result = await service.runFor('missing');
	assert.equal(result.status, 'not_found');
});

test('runFor: closed session → session_closed', async () => {
	const service = createEdgeDomInspectionService({ sessionManager: fakeSessionManager({ status: 'closed' }) });
	const result = await service.runFor('edge-s1');
	assert.equal(result.status, 'session_closed');
});

test('runFor: record exists but no live page → session_closed honest', async () => {
	const service = createEdgeDomInspectionService({ sessionManager: fakeSessionManager({ page: null }) });
	const result = await service.runFor('edge-s1');
	assert.equal(result.status, 'session_closed');
	assert.ok(result.reason.includes('no live page'));
});

test('runFor: live page → completed envelope with session provenance', async () => {
	const service = createEdgeDomInspectionService({ sessionManager: fakeSessionManager({ page: fakePage() }) });
	const result = await service.runFor('edge-s1');
	assert.equal(result.status, 'initialized');
	const envelope = result.data.envelope;
	assert.equal(envelope.status.inspectionStatus, 'completed');
	assert.equal(envelope.edge.browserName, 'Microsoft Edge');
	assert.equal(envelope.edge.browserVersion, '124.0.2478.67');
	assert.equal(envelope.sessionId, 'edge-s1');
});

test('runFor: navigation failure → honest partially-completed downgrade', async () => {
	const page = fakePage();
	page.goto = async () => { throw new Error('net::ERR_ABORTED'); };
	const service = createEdgeDomInspectionService({ sessionManager: fakeSessionManager({ page }) });
	const result = await service.runFor('edge-s1', { url: 'https://unreachable.test/' });
	const envelope = result.data.envelope;
	assert.equal(envelope.status.inspectionStatus, 'partially-completed');
	assert.ok(envelope.status.reasons.some(r => r.includes('Navigation to the requested URL failed')));
	assert.ok(envelope.events.some(e => e.kind === 'navigation-failed'));
});

test('runFor + envelope + listInspections: ring buffer', async () => {
	const service = createEdgeDomInspectionService({ sessionManager: fakeSessionManager({ page: fakePage() }) });
	const first = await service.runFor('edge-s1');
	const id1 = first.data.envelope.inspectionId;
	const second = await service.runFor('edge-s1');
	const id2 = second.data.envelope.inspectionId;
	assert.notEqual(id1, id2);
	assert.equal(service.listInspections('edge-s1').length, 2);
	const fetched = await service.envelope('edge-s1', id1);
	assert.equal(fetched.inspectionId, id1);
	assert.equal(await service.envelope('edge-s1', 'nope'), null);
});

test('runFor: limits passed through to the core', async () => {
	// maxNodes 2 → walk stops at limit → partially-completed (honest)
	const records = Array.from({ length: 3 }, (_, i) => ({
		elementId: `e${i + 1}`, parentElementId: i === 0 ? null : `e${i}`, depth: i,
		tagName: 'div', elementType: 'generic', attributes: { id: `n${i}` },
		text: 'x', visibilityState: 'visible', state: { visible: true },
		rect: { width: 10, height: 10 }, computed: { display: 'block', visibility: 'visible' },
		interactionState: { disabled: false, readonly: false },
	}));
	const page = {
		url: () => 'https://example.test/',
		async evaluate(script) {
			const source = String(script);
			if (source.includes('TreeWalker')) return { records: records.slice(0, 2), stopped: 'limit', nodeCount: 2, remaining: 1 };
			if (source.includes('document.doctype')) return { doctype: { name: 'html' }, title: 'T', readyState: 'complete', url: 'https://example.test/' };
			return Promise.resolve({ settled: true, mutations: 0, waitedMs: 0 });
		},
	};
	const service = createEdgeDomInspectionService({ sessionManager: fakeSessionManager({ page }) });
	const result = await service.runFor('edge-s1', { options: { limits: { maxNodes: 2 } } });
	assert.equal(result.data.envelope.status.inspectionStatus, 'partially-completed');
	assert.ok(result.data.envelope.counts.uninspected >= 1);
});
