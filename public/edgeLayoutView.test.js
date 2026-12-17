/**
 * Tests for public/edgeLayoutView.js (#24484).
 * Fake-DOM + fake-api conventions identical to edgeDomInspectionView.test.js.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createEdgeLayoutView } from './edgeLayoutView.js';

function el(tag, extra = {}) {
	const node = {
		tagName: tag,
		children: [],
		listeners: {},
		value: '',
		disabled: false,
		hidden: false,
		textContent: '',
		dataset: {},
		className: '',
		append(...kids) { for (const k of kids) { k && node.children.push(k); } },
		setAttribute(name, value) { node[name] = String(value); },
		addEventListener(type, fn) { (node.listeners[type] ??= []).push(fn); },
		fire(type, event = {}) { for (const fn of node.listeners[type] ?? []) fn(event); },
	};
	// capture textContent updates through property assignment on the node itself
	for (const key of Object.keys(extra)) { node[key] = extra[key]; }
	// track textContent writes (children text is derived, not recomputed)
	let text = '';
	Object.defineProperty(node, 'textContent', {
		get() { return text || childrenText(node); },
		set(v) { text = String(v); node.children = []; },
	});
	return node;
}

function childrenText(node) {
	return node.children
		.map((c) => (c.children?.length ? childrenText(c) : String(c.textContent ?? '')))
		.join(' ');
}

function fakeElements() {
	return {
		root: el('section'),
		sessionSelect: el('select'),
		refresh: el('button'),
		run: el('button'),
		notice: el('div'),
		listBody: el('tbody'),
		listEmpty: el('div', { hidden: true }),
		detail: el('div', { hidden: true }),
		detailTitle: el('h4'),
		detailMeta: el('p'),
		detailBody: el('div'),
		findingsBody: el('div'),
		findingsEmpty: el('div', { hidden: true }),
		pager: el('div'),
		pagerPrev: el('button'),
		pagerNext: el('button'),
		pagerInfo: el('span'),
		filterCategory: el('select'),
		filterStatus: el('select'),
		evidence: el('div'),
	};
}

function makeApi(routes = {}) {
	const calls = [];
	const patterns = Object.keys(routes).sort((a, b) => b.length - a.length);
	async function api(path, options = {}) {
		calls.push({ path, options });
		const handler = patterns.find((pattern) => path === pattern || path.startsWith(`${pattern}/`) || path.startsWith(`${pattern}?`));
		if (!handler) throw Object.assign(new Error(`404 not found: ${path}`), { body: { error: 'not found' } });
		return routes[handler];
	}
	api.calls = calls;
	return api;
}

async function tick() { await new Promise((resolve) => setImmediate(resolve)); }

const SESSIONS = { sessions: [{ sessionId: 'ses-1', status: 'active' }, { sessionId: 'ses-2', status: 'active' }] };
const ANALYSES = { analyses: [
	{ inspectionId: 'insp-1', sessionId: 'ses-1', status: 'completed', finishedAt: '2026-12-13T10:00:00Z', url: 'https://example.test/', summary: { findings: 3, defects: 1, elements: 42, properties: 11 } },
	{ inspectionId: 'insp-2', sessionId: 'ses-1', status: 'partially-completed', finishedAt: '2026-12-13T09:00:00Z', url: 'https://example.test/alt', summary: { findings: 0, defects: 0, elements: 5, properties: 4 } },
] };
const REPORT = { report: {
	inspectionId: 'insp-1', status: 'completed', finishedAt: '2026-12-13T10:00:00Z',
	phase6: {
		layout: {
			url: 'https://example.test/',
			summary: { elements: 42, properties: 11, findings: 3, defects: 1 },
			computedCss: { properties: 11, sampled: 42 },
			overlap: { pairs: 1, details: [{ pair: 'a/b', status: 'POTENTIAL_OVERLAP' }] },
			stacking: { contexts: 2 },
		},
		responsive: { viewports: [{ width: 320, height: 568, status: 'completed' }] },
		layoutShift: { cls: 0.01, events: 2 },
	},
} };
const FINDINGS = {
	total: 3, matching: 3, offset: 0, limit: 50, returned: 3,
	findings: [
		{ category: 'overlap', detectionStatus: 'potential', severity: 'medium', elementSelector: '#a', explanation: 'A overlaps B', cssValues: { display: 'block' }, geometry: { x: 1, y: 2 }, screenshotEvidence: [{ artifactId: 'ART-1', screenshotId: 'shot-1', label: 'viewport 320' }] },
		{ category: 'overflow', detectionStatus: 'confirmed', elementSelector: '#c', reason: 'horizontal scroll', artifactId: 'ART-2' },
		{ category: 'stacking', detectionStatus: 'potential' },
	],
};

test('loads sessions, analyses, renders list rows', async () => {
	const elements = fakeElements();
	const api = makeApi({ '/edge/sessions': SESSIONS, '/edge/sessions/ses-1/layout-analyses': ANALYSES });
	createView(elements, api, 'owner');
	await tick(); await tick();
	assert.equal(elements.sessionSelect.children.length, 2);
	assert.match(listRowsText(elements.listBody), /insp-1/);
	assert.match(listRowsText(elements.listBody), /insp-2/);
	assert.equal(elements.listEmpty.hidden, true);
	assert.equal(elements.sessionSelect.disabled, false);
});

test('run button disabled for viewer role', async () => {
	const elements = fakeElements();
	const api = makeApi({ '/edge/sessions': SESSIONS, '/edge/sessions/ses-1/layout-analyses': ANALYSES });
	createView(elements, api, 'viewer');
	await tick(); await tick();
	assert.equal(elements.run.disabled, true);
});

test('openAnalysis renders report detail with 16 section headings and honest empties', async () => {
	const elements = fakeElements();
	const api = makeApi({
		'/edge/sessions': SESSIONS,
		'/edge/sessions/ses-1/layout-analyses': ANALYSES,
		'/edge/sessions/ses-1/layout-analyses/insp-1': REPORT,
		'/edge/sessions/ses-1/layout-analyses/insp-1/findings': FINDINGS,
	});
	const view = createView(elements, api, 'owner');
	await tick(); await tick();
	await view.openAnalysis('insp-1');
	await tick(); await tick(); await tick();
	assert.equal(elements.detail.hidden, false);
	assert.match(elements.detailTitle.textContent, /insp-1/);
	assert.match(elements.detailMeta.textContent, /elements: 42/);
	assert.match(elements.detailMeta.textContent, /status: completed/);
	const headings = collectText(elements.detailBody, 'h5');
	assert.ok(headings.length >= 16, `expected >=16 section headings, got ${headings.length}`);
	assert.ok(headings.some((h) => h.includes('Computed CSS properties')));
	assert.ok(headings.some((h) => h.includes('Layout shift monitoring')));
	assert.ok(headings.some((h) => h.includes('Z-index & stacking')));
	// Honest empty for sections with no data in the report.
	assert.ok(elements.detailBody.textContent.includes('No data recorded for this section'));
});

function collectText(node, tag, out = []) {
	for (const child of node.children ?? []) {
		if (child.tagName?.toLowerCase() === tag) out.push(child.textContent);
		collectText(child, tag, out);
	}
	return out;
}

// Derived list text: rows are children, not textContent assignments.
function listRowsText(node) {
	return (node.children ?? []).map((row) => childrenText(row)).join('\n');
}

test('findings render expandable blocks with selector, css, geometry, real screenshot img', async () => {
	const elements = fakeElements();
	const api = makeApi({
		'/edge/sessions': SESSIONS,
		'/edge/sessions/ses-1/layout-analyses': ANALYSES,
		'/edge/sessions/ses-1/layout-analyses/insp-1': REPORT,
		'/edge/sessions/ses-1/layout-analyses/insp-1/findings': FINDINGS,
	});
	const view = createView(elements, api, 'owner');
	await tick(); await tick();
	await view.openAnalysis('insp-1');
	await tick(); await tick(); await tick();
	const text = childrenText(elements.findingsBody);
	assert.match(text, /overlap — potential/);
	assert.match(text, /element: #a/);
	assert.match(text, /display\s+block/);
	assert.match(text, /geometry: x=1 y=2/);
	// img with real artifact route src (evidence list AND engine top-level artifactId)
	const imgs = collect(elements.findingsBody, 'img');
	assert.equal(imgs.length, 2);
	assert.match(imgs[0].src, /\/api\/edge\/sessions\/ses-1\/layout-analyses\/insp-1\/screenshots\/ART-1/);
	assert.match(imgs[1].src, /\/api\/edge\/sessions\/ses-1\/layout-analyses\/insp-1\/screenshots\/ART-2/);
	assert.equal(typeof imgs[0].alt, 'string');
	assert.equal(elements.findingsEmpty.hidden, true);
});

function collect(node, tag, out = []) {
	for (const child of node.children ?? []) {
		if (child.tagName?.toLowerCase() === tag) out.push(child);
		collect(child, tag, out);
	}
	return out;
}

test('filter change triggers findings query with category param and resets offset', async () => {
	const elements = fakeElements();
	const api = makeApi({
		'/edge/sessions': SESSIONS,
		'/edge/sessions/ses-1/layout-analyses': ANALYSES,
		'/edge/sessions/ses-1/layout-analyses/insp-1': REPORT,
		'/edge/sessions/ses-1/layout-analyses/insp-1/findings': FINDINGS,
	});
	const view = createView(elements, api, 'owner');
	await tick(); await tick();
	await view.openAnalysis('insp-1');
	await tick(); await tick(); await tick();
	elements.filterCategory.value = 'overlap';
	elements.filterCategory.fire('change');
	await tick(); await tick();
	const call = api.calls.find((c) => c.path.includes('findings') && c.path.includes('category=overlap'));
	assert.ok(call, 'expected findings call with category=overlap');
});

test('runAnalysis posts and updates notice honestly, disabled while busy', async () => {
	const elements = fakeElements();
	let postDone = false;
	const api = makeApi({
		'/edge/sessions': SESSIONS,
		'/edge/sessions/ses-1/layout-analyses': ANALYSES,
	});
	api.calls.length = 0;
	async function api2(path, options = {}) {
		if (options.method === 'POST') {
			postDone = true;
			assert.equal(elements.run.disabled, true, 'run button must be disabled during flight');
			return { status: 'completed', inspectionId: 'insp-9' };
		}
		return api(path, options);
	}
	api2.calls = api.calls;
	const view = createView(elements, api2, 'owner');
	await tick(); await tick();
	await view.refresh();
	// Directly invoke the run path (button handler is internal).
	elements.run.fire('click');
	await tick(); await tick(); await tick(); await tick();
	assert.ok(postDone, 'expected POST /layout-analysis to be issued');
	assert.match(elements.notice.textContent, /completed/);
});

test('no sessions → honest empty state, select disabled', async () => {
	const elements = fakeElements();
	const api = makeApi({ '/edge/sessions': { sessions: [] } });
	createView(elements, api, 'owner');
	await tick(); await tick();
	assert.match(elements.notice.textContent, /No live Edge sessions/);
	assert.equal(elements.sessionSelect.disabled, true);
	assert.equal(elements.listEmpty.hidden, false);
	assert.match(elements.listEmpty.textContent, /No layout analyses/);
});

test('API failure → honest error notice, empty list rendered', async () => {
	const elements = fakeElements();
	const api = async () => { throw Object.assign(new Error('boom'), { body: { error: 'EDGE_UNAVAILABLE' } }); };
	createView(elements, api, 'owner');
	await tick(); await tick();
	assert.match(elements.notice.textContent, /Edge sessions unavailable: EDGE_UNAVAILABLE/);
	assert.equal(elements.listEmpty.hidden, false);
});

function createView(elements, api, role) {
	return createEdgeLayoutView({
		documentRef: { createElement: (tag) => el(tag) },
		elements,
		api,
		role: () => role,
	});
}
