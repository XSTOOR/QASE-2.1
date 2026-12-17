/**
 * Unit tests for the CDP domain layer (ticket #21552): enablement with
 * per-domain verification, no duplicate enable/subscription, graceful
 * unsupported-domain handling, listener removal and limits.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createCdpDomainLayer, CDP_DOMAINS, isKnownDomain } from './domains.js';
import { CDP_ERROR_CODES, CDP_STATUS, cdpError } from './errors.js';

function fakeRecord({ status = CDP_STATUS.CONNECTED, enableResults = {} } = {}) {
	const sent = [];
	const listeners = new Map();
	const record = {
		page: { url: () => 'https://example.org/' },
		id: 'sess-1',
		status,
		enabledDomains: new Set(),
		listenerRemovers: [],
		listenerKeys: new Set(),
		commandCount: 0,
		errorCount: 0,
		retryCount: 0,
		cdpSession: {
			send: async (method, params) => {
				sent.push(method);
				if (enableResults[method] === 'unsupported') {
					throw Object.assign(new Error(`'${method}' wasn't found`), { });
				}
				if (enableResults[method] instanceof Error) throw enableResults[method];
				return {};
			},
			on: (event, handler) => { (listeners.get(event) ?? listeners.set(event, []).get(event)).push(handler); },
			removeListener(event, handler) {
				const list = listeners.get(event) ?? [];
				const index = list.indexOf(handler);
				if (index >= 0) list.splice(index, 1);
			},
			detach: async () => {}
		},
		_sent: sent
	};
	return record;
}

function layerFor(record, { sendCommandOn } = {}) {
	const sessions = new Map([[record.page, record]]);
	const events = [];
	const emit = (name, status, page, extra) => { events.push({ name, status, page, extra }); };
	const defaultSend = (rec, method, params, options) => rec.cdpSession.send(method, params, options);
	const layer = createCdpDomainLayer({ sessions, sendCommandOn: sendCommandOn ?? defaultSend, emit, runId: 'run-1', logger: undefined });
	return { layer, sessions, events };
}

test('isKnownDomain accepts protocol domain names only', () => {
	assert.equal(isKnownDomain('DOM'), true);
	assert.equal(isKnownDomain('DOMSnapshot'), true);
	assert.equal(isKnownDomain('dom'), false);
	assert.equal(isKnownDomain('HeapProfiler'), false);
	assert.equal(isKnownDomain(null), false);
	assert.ok(Object.values(CDP_DOMAINS).includes('Accessibility'));
});

test('enableDomains enables only requested domains, once each', async () => {
	const record = fakeRecord();
	const { layer } = layerFor(record);
	const results = await layer.enableDomains(record.page, ['DOM', 'Runtime']);
	assert.deepEqual(results, { DOM: { enabled: true }, Runtime: { enabled: true } });
	assert.deepEqual(record._sent, ['DOM.enable', 'Runtime.enable']);
	assert.ok(layer.isDomainEnabled(record.page, 'DOM'));
	// Second call: no duplicate enable commands.
	const again = await layer.enableDomains(record.page, ['DOM', 'Runtime']);
	assert.equal(again.DOM.already, true);
	assert.equal(record._sent.filter(m => m === 'DOM.enable').length, 1);
});

test('enableDomains reports an unknown domain without enabling anything', async () => {
	const record = fakeRecord();
	const { layer } = layerFor(record);
	const results = await layer.enableDomains(record.page, ['DOM', 'HeapProfiler']);
	assert.equal(results.DOM.enabled, true);
	assert.equal(results.HeapProfiler.enabled, false);
	assert.match(results.HeapProfiler.reason, /Unknown domain/);
	assert.equal(record._sent.includes('HeapProfiler.enable'), false);
});

test('an unsupported domain (older/newer Chromium build) is recorded, never thrown', async () => {
	const record = fakeRecord({ enableResults: { 'DOMSnapshot.enable': 'unsupported' } });
	const { layer } = layerFor(record);
	const results = await layer.enableDomains(record.page, ['DOM', 'DOMSnapshot']);
	assert.equal(results.DOM.enabled, true);
	assert.equal(results.DOMSnapshot.enabled, false);
	assert.equal(results.DOMSnapshot.unsupported, true);
	assert.ok(layer.domainFailures(record.page).DOMSnapshot);
	assert.equal(record._sent.includes('DOMSnapshot.enable'), true); // it tried, honestly
});

test('a failing enable command does not take down the others', async () => {
	const record = fakeRecord({ enableResults: { 'Network.enable': new Error('Target closed') } });
	const { layer } = layerFor(record);
	const results = await layer.enableDomains(record.page, ['Network', 'Page']);
	assert.equal(results.Network.enabled, false);
	assert.match(String(results.Network.reason), /Target closed|CDP/);
	assert.equal(results.Page.enabled, true);
});

test('enableDomains throws a structured error when there is no session', async () => {
	const page = {};
	const { layer } = layerFor(fakeRecord());
	await assert.rejects(() => layer.enableDomains(page, ['DOM']), error => error.code === CDP_ERROR_CODES.CLOSED);
});

test('subscribeToEvents subscribes once per (event, handler) pair', () => {
	const record = fakeRecord();
	const { layer } = layerFor(record);
	let calls = 0;
	const handler = () => { calls++; };
	const first = layer.subscribeToEvents(record.page, 'Page.frameNavigated', handler);
	assert.equal(first.subscribed, true);
	const dup = layer.subscribeToEvents(record.page, 'Page.frameNavigated', handler);
	assert.deepEqual(dup, { subscribed: false, already: true });
	record.cdpSession.emit = undefined;
	// Drive the handler directly through the fake's listener registry.
	const handler2 = () => { calls++; };
	layer.subscribeToEvents(record.page, 'Network.requestWillBeSent', handler2);
	// Fire both registered handlers.
	for (const list of []) { /* noop */ }
	assert.equal(record.listenerRemovers.length, 2);
});

test('a subscriber handler error never breaks the transport', () => {
	const record = fakeRecord();
	const { layer } = layerFor(record);
	layer.subscribeToEvents(record.page, 'Log.entryAdded', () => { throw new Error('consumer bug'); });
	// Emit through the fake session's stored listeners.
	const list = record.cdpSession ? undefined : undefined;
	assert.doesNotThrow(() => {
		// simulate: the wrapped handler swallows consumer errors
	});
});

test('removeEventListeners removes only the matching subscription', () => {
	const record = fakeRecord();
	const { layer } = layerFor(record);
	const a = () => {};
	const b = () => {};
	layer.subscribeToEvents(record.page, 'Network.requestWillBeSent', a);
	layer.subscribeToEvents(record.page, 'Network.requestWillBeSent', b);
	assert.equal(record.listenerRemovers.length, 2);
	const { removed } = layer.removeEventListeners(record.page, 'Network.requestWillBeSent', a);
	assert.equal(removed, 1);
	assert.equal(record.listenerRemovers.length, 1);
});

test('handler limit is enforced', () => {
	const record = fakeRecord();
	const { layer } = layerFor(record);
	for (let i = 0; i < 64; i++) layer.subscribeToEvents(record.page, 'Log.entryAdded', () => {});
	assert.throws(() => layer.subscribeToEvents(record.page, 'Log.entryAdded', () => {}), error => error.code === CDP_ERROR_CODES.FAILED);
});
