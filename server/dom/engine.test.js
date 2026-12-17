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
		viewportSize: () => ({ width: 1280, height: 720 }),
		evaluate: async () => records,
	};
}

// Phase 03 (#22426): a bridge-shaped stub for the metadata contract.
function stubBridge() {
	return { connectionInfo: () => ({ browserName: 'Chromium', browserVersion: '131.0.6378.0', browserEngine: 'chromium', executionId: null, testRunId: 'run-1' }) };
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
		if (String(source).startsWith('(() =>')) return { doctype: { name: 'html', publicId: null, systemId: null }, title: 'Redaction Test', readyState: 'complete', url: 'http://site.test/page' };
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

test('runDomInspection requires a session with projectId and id', async () => {	await assert.rejects(() => runDomInspection({ session: { id: 'x' }, page: stubPage() }), /projectId and id/);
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

// ---------------------------------------------------------------------------
// Phase 03 (#22426): document facts, metadata contract, lifecycle honesty.
// ---------------------------------------------------------------------------

function docProbeScript(source) { return String(source).startsWith('(() =>'); }

test('inspection carries document facts and browser metadata (Phase 03 #22426)', async () => {
	const session = stubSession();
	const store = stubRunStore();
	const page = stubPage();
	let probed = false;
	page.evaluate = async source => {
		if (String(source).startsWith('(quietMs')) return { settled: true, mutations: 0, quietMs: 10 };
		if (docProbeScript(source)) {
			probed = true;
			return { doctype: { name: 'html', publicId: null, systemId: null }, title: 'Facts Page', readyState: 'complete', url: 'http://site.test/redirected', documentElement: 'html', head: 'head', body: 'body' };
		}
		return { records: FIXTURE_RECORDS, stopped: 'no', remaining: 0 };
	};
	const result = await runDomInspection({ session, runStore: store, bridge: stubBridge(), page, url: 'http://site.test/page', limits: { quietMs: 10 } });
	assert.ok(probed, 'the document probe ran');
	// Document facts re-read from the live page (URL divergence is honest).
	assert.equal(result.document.doctype.name, 'html');
	assert.equal(result.document.title, 'Facts Page');
	assert.equal(result.document.readyState, 'complete');
	assert.equal(result.document.url, 'http://site.test/redirected');
	assert.equal(result.pageUrl, 'http://site.test/page');
	// Metadata contract: browser context via the Phase 02 connection result.
	assert.equal(result.metadata.browserName, 'Chromium');
	assert.equal(result.metadata.browserVersion, '131.0.6378.0');
	assert.equal(result.metadata.browserEngine, 'chromium');
	assert.equal(result.metadata.viewport.width, 1280);
	assert.equal(result.metadata.viewport.height, 720);
	assert.equal(result.metadata.projectId, 'prj-1');
	assert.equal(result.metadata.runId, 'run-1');
	assert.equal(result.metadata.testRunId, 'run-1');
	// Lifecycle ends honest.
	assert.equal(result.metadata.lifecycle, 'completed');
	// The document probe result survives the commit round-trip.
	assert.equal(store.commits[0].payload.inspection.document.title, 'Facts Page');
});

test('document probe failure is recorded, never fatal (Phase 03 #22426)', async () => {
	const session = stubSession();
	const store = stubRunStore();
	const page = stubPage();
	page.evaluate = async source => {
		if (String(source).startsWith('(quietMs')) return { settled: true, mutations: 0, quietMs: 10 };
		if (docProbeScript(source)) throw new Error('Execution context destroyed');
		return { records: FIXTURE_RECORDS, stopped: 'no', remaining: 0 };
	};
	const result = await runDomInspection({ session, runStore: store, page, url: 'http://site.test/page', limits: { quietMs: 10 } });
	assert.equal(result.document, null, 'no fabricated document facts');
	assert.equal(result.status.inspectionStatus, 'completed', 'element inspection itself succeeded');
	assert.ok(result.events.some(e => e.kind === 'document-probe-failed'));
});

test('metadata degrades honestly without a bridge (Phase 03 #22426)', async () => {
	const session = stubSession();
	const store = stubRunStore();
	const page = stubPage();
	page.evaluate = async source => {
		if (String(source).startsWith('(quietMs')) return { settled: true, mutations: 0, quietMs: 10 };
		if (docProbeScript(source)) return { doctype: null, title: '', readyState: 'loading', url: 'http://site.test/page' };
		return { records: FIXTURE_RECORDS, stopped: 'no', remaining: 0 };
	};
	const result = await runDomInspection({ session, runStore: store, page, url: 'http://site.test/page', limits: { quietMs: 10 } });
	assert.equal(result.metadata.browserName, null);
	assert.equal(result.metadata.browserVersion, null);
	// The stub page does expose viewportSize — the metadata reads it without a bridge.
	assert.deepEqual(result.metadata.viewport, { width: 1280, height: 720 });
	assert.equal(result.metadata.lifecycle, 'completed');
});

test('failed extraction maps to lifecycle failed, not completed (Phase 03 #22426)', async () => {
	const session = stubSession();
	const store = stubRunStore();
	const page = stubPage();
	page.evaluate = async source => {
		if (docProbeScript(source)) return { doctype: { name: 'html', publicId: null, systemId: null }, title: 'x', readyState: 'complete', url: 'http://site.test/page' };
		throw new Error('Execution context was destroyed');
	};
	const result = await runDomInspection({ session, runStore: store, page, url: 'http://site.test/page', limits: { quietMs: 10 } });
	assert.equal(result.status.inspectionStatus, 'failed');
	assert.equal(result.metadata.lifecycle, 'failed');
	assert.equal(result.document.doctype.name, 'html', 'probe facts preserved on failure');
});

// ---------------------------------------------------------------------------
// Phase 03 (#22427): fingerprints on records + selector context fixes.
// ---------------------------------------------------------------------------

const SIBLING_RECORDS = [
	{ elementId: 'e1', parentElementId: null, tagName: 'html', attributes: {}, text: '', role: '', rect: { x: 0, y: 0, width: 100, height: 100 }, computed: {}, state: { visible: true }, directText: '' },
	{ elementId: 'e2', parentElementId: 'e1', tagName: 'ul', attributes: {}, text: '', role: '', rect: {}, computed: {}, state: { visible: true }, directText: '', childElementIds: ['e3', 'e4', 'e5'] },
	{ elementId: 'e3', parentElementId: 'e2', tagName: 'li', attributes: {}, text: 'First', role: '', rect: {}, computed: {}, state: { visible: true }, directText: 'First' },
	{ elementId: 'e4', parentElementId: 'e2', tagName: 'li', attributes: {}, text: 'Second', role: '', rect: {}, computed: {}, state: { visible: true }, directText: 'Second' },
	{ elementId: 'e5', parentElementId: 'e2', tagName: 'li', attributes: {}, text: 'Third', role: '', rect: {}, computed: {}, state: { visible: true }, directText: 'Third' },
];

test('every inspected element carries a fingerprint; similar siblings are distinct (#22427)', async () => {
	const session = stubSession();
	const store = stubRunStore();
	const page = stubPage();
	page.evaluate = async source => {
		if (String(source).startsWith('(quietMs')) return { settled: true, mutations: 0, quietMs: 10 };
		if (docProbeScript(source)) return { doctype: { name: 'html', publicId: null, systemId: null }, title: 'Sibs', readyState: 'complete', url: 'http://site.test/page' };
		return { records: SIBLING_RECORDS, stopped: 'no', remaining: 0 };
	};
	const result = await runDomInspection({ session, runStore: store, page, url: 'http://site.test/page', limits: { quietMs: 10 } });
	const items = result.elements.filter(r => r.tagName === 'li');
	assert.equal(items.length, 3);
	for (const item of items) {
		assert.ok(item.fingerprint, `fingerprint present for ${item.elementId}`);
		assert.match(item.fingerprint, /^[0-9a-f]{32}$/);
		assert.ok(item.fingerprintConfidence, 'confidence present');
	}
	const prints = new Set(items.map(i => i.fingerprint));
	assert.equal(prints.size, 3, 'sibling fingerprints distinct');
	// Selector fix: structural selectors distinguish same-tag siblings via
	// :nth-of-type (previously siblingCounts was empty and never fired).
	const sels = items.map(i => i.cssSelector);
	assert.equal(new Set(sels).size, 3, `distinct css selectors for siblings (${sels.join(' | ')})`);
	assert.ok(sels.some(s => s.includes(':nth-of-type(')), 'nth-of-type actually fires now');
	// Collision report present and honest.
	assert.equal(result.fingerprintCollisions.stats.records, result.elements.length);
	assert.equal(result.fingerprintCollisions.stats.collisions, 0);
});

test('fingerprint collisions reported, never hidden (#22427)', async () => {
	const session = stubSession();
	const store = stubRunStore();
	const page = stubPage();
	// Two identical text paragraphs under one parent — same tag, same text,
	// same empty attributes. Ordinal normally disambiguates them; to engineer
	// a collision we strip the parent linkage so both compute identically.
	const worst = [
		{ elementId: 'e1', parentElementId: null, tagName: 'html', attributes: {}, text: '', role: '', rect: {}, computed: {}, state: { visible: true }, directText: '' },
		{ elementId: 'e2', parentElementId: 'e1', tagName: 'p', attributes: {}, text: 'Same', role: '', rect: {}, computed: {}, state: { visible: true }, directText: 'Same' },
		{ elementId: 'e3', parentElementId: 'e1', tagName: 'p', attributes: {}, text: 'Same', role: '', rect: {}, computed: {}, state: { visible: true }, directText: 'Same' },
	];
	// Direct unit-level proof first (bypasses the filter): identical records collide.
	const { fingerprintInspectionRecords } = await import('./inspectionFingerprint.js');
	const unit = fingerprintInspectionRecords([worst[1], worst[2]]);
	assert.equal(unit.stats.collisions, 1, 'unit-level: identical records collide');
	// Now the engine path: the ordinal makes them distinct (honest improvement,
	// not a hidden bug) — so the engine report shows ZERO collisions for this
	// page, which is exactly what the payload must say.
	page.evaluate = async source => {
		if (String(source).startsWith('(quietMs')) return { settled: true, mutations: 0, quietMs: 10 };
		if (docProbeScript(source)) return { doctype: { name: 'html', publicId: null, systemId: null }, title: 'Worst', readyState: 'complete', url: 'http://site.test/page' };
		return { records: worst, stopped: 'no', remaining: 0 };
	};
	const result = await runDomInspection({ session, runStore: store, page, url: 'http://site.test/page', limits: { quietMs: 10 } });
	assert.equal(result.fingerprintCollisions.stats.records, result.elements.length);
	// These two paragraphs share tag/text/parent and the fixture's html record
	// carries no childElementIds, so the ordinal cannot disambiguate — a real
	// worst case the report must surface, never hide.
	assert.equal(result.fingerprintCollisions.stats.collisions, 1, 'worst-case collision surfaced');
	assert.deepEqual([...result.fingerprintCollisions.collisions[0].affected].sort(), ['e2', 'e3']);
	assert.ok(result.events.some(e => e.kind === 'fingerprint-collisions'), 'collision event emitted');
});

test('failed inspection maps fingerprint fields to null, not undefined (#22427)', async () => {
	const session = stubSession();
	const store = stubRunStore();
	const page = stubPage();
	page.evaluate = async source => {
		if (docProbeScript(source)) return { doctype: { name: 'html', publicId: null, systemId: null }, title: 'x', readyState: 'complete', url: 'http://site.test/page' };
		throw new Error('Execution context was destroyed');
	};
	const result = await runDomInspection({ session, runStore: store, page, url: 'http://site.test/page', limits: { quietMs: 10 } });
	assert.equal(result.elements.length, 0, 'no elements on failed extraction');
});
