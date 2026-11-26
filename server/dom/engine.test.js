/**
 * Unit tests for the DOM inspection orchestration engine (Phase 3.5).
 * Stubbed page + runStore; proves structure, redaction and failure honesty.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { runDomInspection, redactAndValidate } from './engine.js';
import { persistInspection } from './records.js';

function stubSession() {
	return { id: 'run-1', projectId: 'prj-1', activities: [], mode: 'qa' };
}

function stubRunStore() {
	const commits = [];
	const activities = [];
	return {
		commits, activities,
		commit: async (session, type, payload) => { commits.push({ type, payload }); return session; },
		addActivity: (session, activity) => { activities.push(activity); session.activities.push(activity); return activity; },
	};
}

function stubPage({ records = [] } = {}) {
	return {
		url: () => 'http://site.test/page',
		frames: () => [],
		evaluate: async () => records,
	};
}

const FIXTURE_RECORDS = [
	{ elementId: 'e1', parentElementId: null, tagName: 'html', attributes: {}, text: '', role: '', rect: { x: 0, y: 0, width: 100, height: 100 }, computed: {}, state: { visible: true }, directText: '' },
	{ elementId: 'e2', parentElementId: 'e1', tagName: 'input', attributes: { type: 'password', name: 'pw', id: 'pw', token: 'abc' }, inputType: 'password', value: 'hunter2', placeholder: 'pw', directText: '', role: '', rect: {}, computed: {}, state: { visible: true }, ariaLabel: 'Password' },
	{ elementId: 'e3', parentElementId: 'e1', tagName: 'button', attributes: { id: 'go' }, text: 'Go', directText: 'Go', role: '', rect: {}, computed: {}, state: { visible: true } },
];

test('a full inspection produces structured records tied to project + run, persisted via commit', async () => {
	const session = stubSession();
	const store = stubRunStore();
	const page = stubPage();
	// Stub the collector by intercepting evaluate for the extract + settle scripts.
	const seenScripts = [];
	page.evaluate = async source => {
		seenScripts.push(String(source).slice(0, 40));
		if (String(source).startsWith('(quietMs')) return { settled: true, mutations: 1, quietMs: 10 };
		if (String(source).startsWith('(limit')) return { records: FIXTURE_RECORDS, stopped: 'no', limit: 20000, remaining: 0 };
		if (String(source).startsWith('(limit') || String(source).includes('createTreeWalker')) return { records: FIXTURE_RECORDS, stopped: 'no', remaining: 0 };
		return { records: FIXTURE_RECORDS, stopped: 'no', remaining: 0 };
	};
	const result = await runDomInspection({ session, runStore: store, page, url: 'http://site.test/page', limits: { quietMs: 10 } });
	assert.equal(result.status.inspectionStatus, 'completed');
	assert.ok(result.inspectionId.startsWith('0.run-1.'));
	assert.equal(result.elements.length, 2, 'filter drops the html container');
	// Session + project binding on every record.
	for (const element of result.elements) {
		assert.equal(element.projectId, 'prj-1');
		assert.equal(element.runId, 'run-1');
		assert.equal(element.pageUrl, 'http://site.test/page');
		assert.ok(element.timestamp);
		assert.ok(element.inspectionId);
	}
	// Password never recorded.
	const pw = result.elements.find(e => e.tagName === 'input');
	assert.equal(pw.value, undefined);
	assert.ok(['', undefined].includes(pw.placeholder) || /REDACTED/i.test(String(pw.placeholder)));
	// Persisted via commit + activity emitted.
	assert.equal(store.commits.length, 1);
	assert.equal(store.commits[0].type, 'dom-inspection');
	assert.ok(store.commits[0].payload.inspection.elements.length > 0);
	assert.equal(store.activities.length, 1);
	assert.equal(store.activities[0].category, 'dom');
	// Session index for sequencing.
	assert.equal(session.domInspections.length, 1);
});

test('redaction double-check: seeded secrets never appear in persisted records', async () => {
	const session = stubSession();
	const store = stubRunStore();
	const page = stubPage();
	page.evaluate = async source => {
		if (String(source).startsWith('(quietMs')) return { settled: true, mutations: 0, quietMs: 10 };
		return { records: FIXTURE_RECORDS, stopped: 'no', remaining: 0 };
	};
	const result = await runDomInspection({ session, runStore: store, page, url: 'http://site.test/page', limits: { quietMs: 10 } });
	const serialized = JSON.stringify(store.commits[0]);
	assert.ok(!serialized.includes('hunter2'), 'password value never persisted');
	assert.ok(!serialized.includes('"token":"abc"'), 'token attribute redacted');
	assert.ok(!serialized.includes('Enter password'));
});

test('extraction failure (navigation) → status FAILED with cause, nothing persisted as completed', async () => {
	const session = stubSession();
	const store = stubRunStore();
	const page = stubPage();
	page.evaluate = async () => { throw new Error('Execution context was destroyed'); };
	const result = await runDomInspection({ session, runStore: store, page, url: 'http://site.test/page', limits: { quietMs: 10 } });
	assert.equal(result.status.inspectionStatus, 'failed');
	assert.match(result.status.reasons[0], /could not be inspected/);
	assert.equal(result.elements.length, 0);
	// The failed inspection is still committed honestly (not silently dropped).
	assert.equal(store.commits.length, 1);
	assert.equal(store.commits[0].payload.inspection.status.inspectionStatus, 'failed');
});

test('persist failure → FAILED with clear code, not silent loss', async () => {
	const session = stubSession();
	const store = stubRunStore();
	store.commit = async () => { throw new Error('disk full'); };
	const page = stubPage();
	page.evaluate = async source => {
		if (String(source).startsWith('(quietMs')) return { settled: true, mutations: 0, quietMs: 10 };
		return { records: FIXTURE_RECORDS, stopped: 'no', remaining: 0 };
	};
	const result = await runDomInspection({ session, runStore: store, page, url: 'http://site.test/page', limits: { quietMs: 10 } });
	assert.equal(result.status.inspectionStatus, 'failed');
	assert.match(result.status.reasons[0], /could not be persisted/);
	assert.match(result.criticalFailure, /disk full/);
});

test('runDomInspection requires a session with projectId and id', async () => {
	await assert.rejects(() => runDomInspection({ session: { id: 'x' }, page: stubPage() }), /projectId and id/);
	await assert.rejects(() => runDomInspection({ session: { projectId: 'x' }, page: stubPage() }), /projectId and id/);
});

test('redactAndValidate scrubs values and attributes on raw records', () => {
	const { elementRecords } = redactAndValidate({
		elementRecords: [
			{ elementId: 'e1', inputType: 'password', value: 'hunter2', text: 'pw', attributes: { token: 'abc', id: 'x' } },
			{ elementId: 'e2', value: 'visible', text: 'Go', attributes: { id: 'go' } },
		],
	});
	assert.equal(elementRecords[0].value, undefined);
	assert.equal(elementRecords[0].text, '');
	assert.equal(elementRecords[0].attributes.token, '••••••••');
	assert.equal(elementRecords[0].attributes.id, 'x');
	assert.equal(elementRecords[1].value, 'visible');
});

test('persistInspection commits a durable checkpoint and sequences ids', async () => {
	const session = stubSession();
	const store = stubRunStore();
	const first = await persistInspection({ session, runStore: store, payload: { inspectionId: '0.run-1.1', status: { inspectionStatus: 'completed' }, elements: [{ elementId: 'e1' }], pageUrl: 'u' } });
	assert.equal(first.mode, 'local');
	const second = await persistInspection({ session, runStore: store, payload: { inspectionId: '0.run-1.2', status: { inspectionStatus: 'completed' }, elements: [], pageUrl: 'u' } });
	assert.equal(session.domInspections.length, 2);
	await assert.rejects(() => persistInspection({ session: null, runStore: store, payload: {} }), /needs a session/);
	await assert.rejects(() => persistInspection({ session, runStore: null, payload: {} }), /No runStore/);
});
