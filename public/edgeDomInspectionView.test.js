/**
 * Edge DOM Inspection viewer tests (PHASE 03 · spec 2, #24450).
 *
 * Fake-DOM + injected api: honest empty/error states, no auto-execution,
 * run/list/open/paginate/evidence wiring, read-only-role behavior, and
 * textContent-only rendering (no markup from extracted page data).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createEdgeDomInspectionView } from './edgeDomInspectionView.js';

/** Minimal fake-DOM sufficient for the view's createElement usage. */
function fakeDocument() {
	const make = tag => ({
		tagName: tag.toUpperCase(), children: [], dataset: {}, attributes: {}, listeners: {}, className: '', textContent: '', value: '', hidden: false, disabled: false,
		setAttribute(name, value) { this.attributes[name] = value; },
		addEventListener(type, listener) { this.listeners[type] = listener; },
		append(...items) { this.children.push(...items); },
		replaceChildren(...items) { this.children = []; this.append(...items); },
		close() { this.attributes.closed = 'true'; },
		showModal() { this.attributes.open = 'true'; }
	});
	return { createElement: make };
}

const text = node => [node.textContent, ...(node.children ?? []).map(text)].filter(Boolean).join(' ');

function makeElements(doc) {
	const el = () => doc.createElement('div');
	return {
		root: el(), sessionSelect: doc.createElement('select'), refresh: el(), run: el(),
		urlInput: el(), notice: el(), listBody: el(), listEmpty: el(), detail: el(), detailTitle: el(),
		detailMeta: el(), detailBody: el(), elementsTable: el(), elementsTbody: el(), elementsEmpty: el(),
		pager: el(), pagerPrev: el(), pagerNext: el(), pagerInfo: el(), evidence: el(), evidenceNote: el()
	};
}

function makeApi(calls, routes) {
	return async (path, options = {}) => {
		calls.push({ path, options });
		for (const route of routes) {
			if (typeof route.match === 'string' ? path === route.match : route.match.test(path)) {
				if (route.throw) throw route.throw;
				return typeof route.respond === 'function' ? route.respond(path, options) : route.respond;
			}
		}
		throw new Error(`no route for ${path}`);
	};
}


/** Bind a view with one live session so state.sessionId is set. */
async function bindWithSession(doc, elements, routes, role = 'viewer') {
	const api = makeApi([], routes);
	const view = createEdgeDomInspectionView({ documentRef: doc, elements, api, role: () => role });
	view.bind();
	await new Promise(r => setTimeout(r, 20));
	return { view, api };
}

const envelope = {
	inspectionId: '0.edge-inspection.3',
	inspectionVersion: '1.0.0',
	pageUrl: 'https://example.test/',
	status: { inspectionStatus: 'completed', reasons: [] },
	counts: { discovered: 3, inspected: 3, excluded: 0, uninspected: 0 },
	records: [
		{ elementId: 'e1', tagName: 'div', elementType: 'generic', frameId: 'main', accessibleName: 'x', visibility: { state: 'VISIBLE', method: 'computed-style+rect' } },
		{ elementId: 'e2', tagName: 'a', elementType: 'link', frameId: 'main', accessibleName: 'link', visibility: { state: 'VISIBLE', method: 'computed-style+rect' } },
	],
	summary: { interactiveElements: 1, visibleElements: 2, hiddenElements: 0, disabledElements: 0, duplicateIds: 0, inspectionErrors: 0 },
	errors: [],
	finishedAt: '2026-12-12T03:00:00.000Z',
};

test('bind loads sessions and inspections once (one-shot, no polling)', async () => {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const calls = [];
	const api = makeApi(calls, [
		{ match: '/edge/sessions', respond: { sessions: [{ sessionId: 'edge-s1', status: 'active' }] } },
		{ match: '/edge/sessions/edge-s1/inspections', respond: { inspections: [{ inspectionId: 'i1', status: 'completed', pageUrl: 'https://a.test/', totals: { inspected: 5 }, capturedAt: '2026-12-12T03:00:00.000Z' }] } },
	]);
	const view = createEdgeDomInspectionView({ documentRef: doc, elements, api, role: () => 'owner' });
	view.bind();
	await new Promise(r => setTimeout(r, 20));
	assert.equal(calls.filter(c => c.path === '/edge/sessions').length, 1, 'sessions loaded once');
	assert.equal(elements.sessionSelect.children.length, 1, 'one option rendered');
	assert.equal(elements.listBody.children.length, 1, 'one inspection row');
});

test('no live sessions → honest empty option + notice, never fabricated', async () => {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const api = makeApi([], [
		{ match: '/edge/sessions', respond: { sessions: [] } },
	]);
	const view = createEdgeDomInspectionView({ documentRef: doc, elements, api, role: () => 'owner' });
	view.bind();
	await new Promise(r => setTimeout(r, 20));
	assert.ok(elements.sessionSelect.children[0].textContent.includes('No live Edge sessions'));
	assert.ok(elements.notice.textContent.includes('No live Edge sessions'));
	assert.equal(elements.sessionSelect.disabled, true);
});

test('session list error → honest failure notice', async () => {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const api = makeApi([], [
		{ match: /^\/edge\/sessions$/, throw: Object.assign(new Error('503'), { body: { error: 'The Edge DOM inspection service is not available' } }) },
	]);
	const view = createEdgeDomInspectionView({ documentRef: doc, elements, api, role: () => 'owner' });
	view.bind();
	await new Promise(r => setTimeout(r, 20));
	assert.ok(elements.notice.textContent.includes('unavailable'), `notice: ${elements.notice.textContent}`);
});

test('runInspection posts once and refreshes (no auto-run on bind)', async () => {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const calls = [];
	const api = makeApi(calls, [
		{ match: '/edge/sessions', respond: { sessions: [{ sessionId: 'edge-s1', status: 'active' }] } },
		{ match: /^\/edge\/sessions\/edge-s1\/inspections$/, respond: { inspections: [] } },
		{ match: /^\/edge\/sessions\/edge-s1\/inspection$/, respond: () => ({ status: 'initialized', data: { envelope: { ...envelope, status: { inspectionStatus: 'completed', reasons: [] }, counts: { discovered: 2, inspected: 2, excluded: 0, uninspected: 0 }, records: envelope.records, summary: envelope.summary, errors: [], pageUrl: 'https://example.test/' } } }) },
		{ match: /^\/edge\/sessions\/edge-s1\/inspections\/0\.edge-inspection\.3$/, respond: { inspection: envelope } },
		{ match: /^\/edge\/sessions\/edge-s1\/inspections\/0\.edge-inspection\.3\/elements/, respond: { elements: envelope.records, pagination: { total: 2, offset: 0, limit: 50, hasMore: false } } },
	]);
	const view = createEdgeDomInspectionView({ documentRef: doc, elements, api, role: () => 'owner' });
	view.bind();
	await new Promise(r => setTimeout(r, 20));
	// No inspection POST before the user clicks.
	assert.equal(calls.filter(c => c.options?.method === 'POST' && c.path.endsWith('/inspection')).length, 0, 'no auto-run on bind');
	// Click Run.
	await view.runInspection();
	const post = calls.filter(c => c.options?.method === 'POST' && c.path.endsWith('/inspection'));
	assert.equal(post.length, 1, 'exactly one POST on user action');
	assert.ok(elements.notice.textContent.includes('completed'));
	// Detail rendered with pagination metadata path.
	assert.equal(elements.detailTitle.textContent, 'Inspection 0.edge-inspection.3');
	assert.ok(text(elements.detailMeta).includes('elements: 3/3'));
});

test('openInspection renders summary + errors honestly (textContent only)', async () => {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const { view } = await bindWithSession(doc, elements, [
		{ match: '/edge/sessions', respond: { sessions: [{ sessionId: 'edge-s1', status: 'active' }] } },
		{ match: /^\/edge\/sessions\/edge-s1\/inspections$/, respond: { inspections: [] } },
		{ match: /^\/edge\/sessions\/edge-s1\/inspections\/i1$/, respond: { inspection: { ...envelope, errors: [{ category: 'settle-failed', message: 'quiet check failed', operation: 'settleDom' }], summary: { interactiveElements: 1, visibleElements: 1, hiddenElements: 1, disabledElements: 0, duplicateIds: 2, inspectionErrors: 1 } } } },
		{ match: /^\/edge\/sessions\/edge-s1\/inspections\/i1\/elements/, respond: { elements: envelope.records, pagination: { total: 2, offset: 0, limit: 50, hasMore: false } } },
	]);
	await view.openInspection('i1');
	await new Promise(r => setTimeout(r, 20));
	assert.ok(text(elements.detailBody).includes('duplicate ids 2'));
	assert.ok(text(elements.detailBody).includes('settle-failed: quiet check failed'));
});

test('evidence stored/not-stored states render honestly', async () => {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	let stored = true;
	const { view } = await bindWithSession(doc, elements, [
		{ match: '/edge/sessions', respond: { sessions: [{ sessionId: 'edge-s1', status: 'active' }] } },
		{ match: /^\/edge\/sessions\/edge-s1\/inspections$/, respond: { inspections: [] } },
		{ match: /^\/edge\/sessions\/edge-s1\/inspections\/i1$/, respond: { inspection: envelope } },
		{ match: /^\/edge\/sessions\/edge-s1\/inspections\/i1\/elements/, respond: { elements: envelope.records, pagination: { total: 2, hasMore: false } } },
		{ match: /\/evidence$/, respond: () => stored
			? { stored: true, artifact: { artifactId: 'ART-XYZ123', fileName: 'i1.json' } }
			: { stored: false, reason: 'No artifact store is configured — the inspection result remains in memory only.' } },
	], 'developer');
	await view.openInspection('i1');
	await new Promise(r => setTimeout(r, 20));
	await view.storeEvidence();
	assert.ok(elements.evidenceNote.textContent.includes('ART-XYZ123'));
	stored = false;
	await view.storeEvidence();
	assert.ok(elements.evidenceNote.textContent.includes('not stored'));
	assert.ok(elements.evidenceNote.textContent.includes('in memory'));
});

test('pagination prev/next honor server hasMore', async () => {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const { view } = await bindWithSession(doc, elements, [
		{ match: '/edge/sessions', respond: { sessions: [{ sessionId: 'edge-s1', status: 'active' }] } },
		{ match: /^\/edge\/sessions\/edge-s1\/inspections$/, respond: { inspections: [] } },
		{ match: /^\/edge\/sessions\/edge-s1\/inspections\/i1$/, respond: { inspection: envelope } },
		{ match: /^\/edge\/sessions\/edge-s1\/inspections\/i1\/elements\?offset=(\d+)/, respond: (path) => {
			const m = /offset=(\d+)/.exec(path);
			const offset = Number(m[1]);
			return { elements: offset === 0 ? envelope.records : [], pagination: { total: 3, offset, limit: 50, hasMore: offset === 0 } };
		} },
	]);
	await view.openInspection('i1');
	await new Promise(r => setTimeout(r, 20));
	assert.equal(elements.elementsTbody.children.length, 2);
	assert.equal(elements.pagerPrev.disabled, true);
	assert.equal(elements.pagerNext.disabled, false);
	// next page: server returns empty (end of list) with hasMore false
	elements.pagerNext.listeners.click();
	await new Promise(r => setTimeout(r, 20));
	assert.equal(elements.pagerNext.disabled, true);
	assert.ok(elements.elementsEmpty.textContent.includes('No elements'));
});

test('viewer role: Run/Evidence stay enabled — server 403 is the enforcement point', () => {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const api = makeApi([], []);
	const view = createEdgeDomInspectionView({ documentRef: doc, elements, api, role: () => 'viewer' });
	view.bind();
	assert.equal(elements.run.disabled, false);
	assert.equal(elements.evidence.disabled, false);
});

test('runInspection with URL passes it in the body', async () => {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const calls = [];
	const api = makeApi(calls, [
		{ match: '/edge/sessions', respond: { sessions: [{ sessionId: 'edge-s1', status: 'active' }] } },
		{ match: /^\/edge\/sessions\/edge-s1\/inspections$/, respond: { inspections: [] } },
		{ match: /^\/edge\/sessions\/edge-s1\/inspection$/, respond: { status: 'initialized', data: { envelope } } },
		{ match: /^\/edge\/sessions\/edge-s1\/inspections\/0\.edge-inspection\.3$/, respond: { inspection: envelope } },
		{ match: /^\/edge\/sessions\/edge-s1\/inspections\/0\.edge-inspection\.3\/elements/, respond: { elements: envelope.records, pagination: { total: 2, hasMore: false } } },
	]);
	elements.urlInput.value = 'https://target.test/page';
	const view = createEdgeDomInspectionView({ documentRef: doc, elements, api, role: () => 'developer' });
	view.bind();
	await new Promise(r => setTimeout(r, 20));
	await view.runInspection();
	const post = calls.find(c => c.path.endsWith('/inspection'));
	assert.equal(JSON.parse(post.options.body).url, 'https://target.test/page');
});

test('failed inspection result renders the honest server status, not a fabricated success', async () => {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const api = makeApi([], [
		{ match: '/edge/sessions', respond: { sessions: [{ sessionId: 'edge-s1', status: 'active' }] } },
		{ match: /^\/edge\/sessions\/edge-s1\/inspections$/, respond: { inspections: [] } },
		{ match: /^\/edge\/sessions\/edge-s1\/inspection$/, respond: { status: 'failed', reason: 'Session "edge-s1" has no live page.' } },
	]);
	const view = createEdgeDomInspectionView({ documentRef: doc, elements, api, role: () => 'owner' });
	view.bind();
	await new Promise(r => setTimeout(r, 20));
	await view.runInspection();
	assert.ok(elements.notice.textContent.includes('failed'));
	assert.ok(elements.notice.textContent.includes('no live page'));
	assert.equal(elements.notice.dataset.tone, 'gap');
});
