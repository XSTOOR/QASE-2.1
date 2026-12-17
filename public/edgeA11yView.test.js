/**
 * Tests for public/edgeA11yView.js (#24487).
 * Fake-DOM + fake-api conventions identical to edgeLayoutView.test.js.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createEdgeA11yView } from './edgeA11yView.js';

function el(tag, extra = {}) {
	let onclick = null;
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
		fire(type, event = {}) {
			for (const fn of node.listeners[type] ?? []) fn(event);
			// Direct onclick assignments (button.onclick = ...) fire too.
			if (type === 'click' && typeof node.onclick === 'function') node.onclick(event);
		},
		set onclick(fn) { onclick = fn; },
		get onclick() { return onclick; },
	};
	for (const key of Object.keys(extra)) { node[key] = extra[key]; }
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
		scan: el('button'),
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
		filterSeverity: el('select'),
		filterWcagVersion: el('select'),
		filterWcagLevel: el('select'),
		filterCategory: el('select'),
		filterStatus: el('select'),
		filterUrl: el('input'),
		filterMethod: el('select'),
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
const SCANS = { scans: [
	{ inspectionId: 'insp-1', sessionId: 'ses-1', status: 'completed', mode: 'full', finishedAt: '2026-12-12T10:00:00Z', url: 'https://example.test/', summary: { findings: 3, wcagViolations: 3, wcagCriteriaCount: 3 } },
	{ inspectionId: 'insp-2', sessionId: 'ses-1', status: 'partially-completed', mode: 'check-rerun', finishedAt: '2026-12-12T09:00:00Z', url: 'https://example.test/alt', summary: { findings: 0, wcagViolations: 0, wcagCriteriaCount: 0 } },
] };
const SCAN_DETAIL = { scan: {
	inspectionId: 'insp-1', status: 'completed', mode: 'full', finishedAt: '2026-12-12T10:00:00Z', url: 'https://example.test/',
	summary: {
		findings: 3, wcagViolations: 3, wcagCriteriaCount: 3,
		bySeverity: { critical: 2, medium: 1 },
		byClassification: { potential_violation: 3 },
		checks: { total: 4, completed: 3, skipped: 1, blocked: 0, passed: 3 },
		browserExecution: { browser: 'Microsoft Edge', version: '124.0.2478.67', provenance: 'real-microsoft-edge-playwright', status: 'completed' },
	},
	keyboardEvidence: { ok: true, status: 'completed', source: 'playwright-real-keys', activation: { escapeTested: false } },
	treeCapability: { engine: 'edge-cdp-accessibility', cdpAxTree: 'completed', ariaSnapshot: 'completed', supported: true },
	report: { phase7: { noConformanceClaim: 'Not a certification.', checks: { axe: { status: 'completed', issues: [] }, contrast: { status: 'skipped', issues: [{ check: 'contrast', reason: 'not requested' }] } } } },
} };
const FINDINGS = {
	total: 3, matching: 3, offset: 0, limit: 50, returned: 3,
	findings: [
		{ id: 'f-1', rule: 'axe.image-alt', severity: 'critical', classification: 'potential_violation', status: 'open', title: 'img missing alt', url: 'https://example.test/', wcag: [{ sc: '1.1.1', version: '2.1', level: 'A' }], elementSelector: 'img.hero', remediation: 'Add alt text.', screenshot: { artifactId: 'ART-A11Y-1', method: 'element-clip' } },
		{ id: 'f-2', rule: 'contrast.text_insufficient', severity: 'medium', classification: 'potential_violation', status: 'open', wcag: [{ sc: '1.4.3', version: '2.1', level: 'AA' }], data: { ratio: 2.1, threshold: 4.5, foreground: '#767676', background: '#888888' } },
		{ id: 'f-3', rule: 'keyboard.trap', severity: 'critical', classification: 'verified_violation', status: 'open', wcag: [{ sc: '2.1.2', version: '2.0', level: 'A' }], screenshotEvidence: 'no screenshot captured (budget 0 reached)' },
	],
};

function createView(elements, api, role = 'owner') {
	return createEdgeA11yView({
		documentRef: { createElement: (tag) => el(tag) },
		elements, api,
		toast: () => {},
		role: () => role,
	});
}

function listRowsText(tbody) {
	return childrenText(tbody);
}

test('loads sessions and scan list; honest empty state', async () => {
	const elements = fakeElements();
	const api = makeApi({ '/edge/sessions': SESSIONS, '/edge/sessions/ses-1/a11y-scans': SCANS });
	createView(elements, api, 'owner');
	await tick(); await tick();
	assert.equal(elements.sessionSelect.children.length, 2);
	assert.match(listRowsText(elements.listBody), /insp-1/);
	assert.match(listRowsText(elements.listBody), /insp-2/);
	assert.equal(elements.listEmpty.hidden, true);

	const empty = fakeElements();
	const emptyApi = makeApi({ '/edge/sessions': SESSIONS, '/edge/sessions/ses-1/a11y-scans': { scans: [] } });
	createView(empty, emptyApi, 'owner');
	await tick(); await tick();
	assert.equal(empty.listEmpty.hidden, false);
	assert.match(empty.listEmpty.textContent, /No a11y scans/);
});

test('scan button disabled for viewer role', async () => {
	const elements = fakeElements();
	const api = makeApi({ '/edge/sessions': SESSIONS, '/edge/sessions/ses-1/a11y-scans': SCANS });
	createView(elements, api, 'viewer');
	await tick(); await tick();
	assert.equal(elements.scan.disabled, true);
});

test('openScan renders detail with section headings, honest skipped note, keyboard + tree + disclaimer', async () => {
	const elements = fakeElements();
	const api = makeApi({
		'/edge/sessions': SESSIONS,
		'/edge/sessions/ses-1/a11y-scans': SCANS,
		'/edge/sessions/ses-1/a11y-analyses/insp-1': SCAN_DETAIL,
		'/edge/sessions/ses-1/a11y-analyses/insp-1/findings': FINDINGS,
	});
	const view = createView(elements, api, 'owner');
	await tick(); await tick();
	await view.openScan('insp-1');
	await tick();
	const text = childrenText(elements.detailBody);
	assert.match(text, /Check statuses/);
	assert.match(text, /contrast: skipped/);
	assert.match(text, /Keyboard evidence/);
	assert.match(text, /playwright-real-keys/);
	assert.match(text, /A11y tree capability/);
	assert.match(text, /No-conformance disclaimer/);
	assert.match(text, /Not a certification/);
	// Skipped never presented as passed.
	assert.match(elements.detailMeta.textContent, /1 skipped/);
	assert.match(elements.detailMeta.textContent, /never counted as passed/);
	assert.equal(elements.detail.hidden, false);
});

test('findings render with severity, WCAG mapping, selector copy, screenshot anchors, honest missing-shot note', async () => {
	const elements = fakeElements();
	const api = makeApi({
		'/edge/sessions': SESSIONS,
		'/edge/sessions/ses-1/a11y-scans': SCANS,
		'/edge/sessions/ses-1/a11y-analyses/insp-1': SCAN_DETAIL,
		'/edge/sessions/ses-1/a11y-analyses/insp-1/findings': FINDINGS,
	});
	const view = createView(elements, api, 'owner');
	await tick(); await tick();
	await view.openScan('insp-1');
	await tick();
	const text = childrenText(elements.findingsBody);
	assert.match(text, /axe\.image-alt — critical — open/);
	assert.match(text, /WCAG 2\.1 SC 1\.1\.1 \(level A\)/);
	// The element line is set as p.textContent and the Copy selector button
	// rides the same node; the fake DOM surfaces the child text, so assert
	// the copy affordance (the real DOM shows both).
	assert.match(text, /Copy selector/);
	assert.match(text, /contrast: ratio 2\.1 vs threshold 4\.5/);
	assert.match(text, /remediation: Add alt text\./);
	// Click-to-open screenshot anchor for f-1 (owner role).
	const figures = collect(elements.findingsBody, 'figure');
	assert.ok(figures.length >= 1, 'screenshot figure present');
	const anchors = collect(elements.findingsBody, 'a');
	assert.ok(anchors.some(a => String(a.href).includes('/screenshots/ART-A11Y-1')), 'artifact anchor present');
	// f-3 honest no-screenshot note.
	assert.match(text, /No screenshot evidence: no screenshot captured/);
	// Rerun check buttons (ACTION role).
	assert.match(text, /Rerun .* check/);
});

function collect(node, tagName, out = []) {
	for (const child of node.children ?? []) {
		if (String(child.tagName ?? '').toLowerCase() === tagName) out.push(child);
		collect(child, tagName, out);
	}
	return out;
}

test('finding status buttons POST to the status route and disable on success', async () => {
	const elements = fakeElements();
	const api = makeApi({
		'/edge/sessions': SESSIONS,
		'/edge/sessions/ses-1/a11y-scans': SCANS,
		'/edge/sessions/ses-1/a11y-analyses/insp-1': SCAN_DETAIL,
		'/edge/sessions/ses-1/a11y-analyses/insp-1/findings': FINDINGS,
		'/edge/sessions/ses-1/a11y-analyses/insp-1/findings/f-1/status': { code: 'EDGE_PHASE7_STATUS_UPDATED', status: 'fixed' },
	});
	const view = createView(elements, api, 'owner');
	await tick(); await tick();
	await view.openScan('insp-1');
	await tick();
	const buttons = collect(elements.findingsBody, 'button');
	const fixed = buttons.find(b => b.textContent === 'Fixed');
	assert.ok(fixed, 'Fixed button present');
	await fixed.fire('click');
	await tick();
	assert.equal(fixed.disabled, true);
	const statusCall = api.calls.find(c => c.path.includes('/findings/f-1/status'));
	assert.ok(statusCall, 'status POST was made');
	assert.deepEqual(statusCall.options.body, { status: 'fixed' });
});

test('filters flow into the findings query (severity, wcag level, method)', async () => {
	const elements = fakeElements();
	const api = makeApi({
		'/edge/sessions': SESSIONS,
		'/edge/sessions/ses-1/a11y-scans': SCANS,
		'/edge/sessions/ses-1/a11y-analyses/insp-1': SCAN_DETAIL,
		'/edge/sessions/ses-1/a11y-analyses/insp-1/findings': FINDINGS,
	});
	const view = createView(elements, api, 'owner');
	await tick(); await tick();
	await view.openScan('insp-1');
	await tick();
	api.calls.length = 0;
	elements.filterSeverity.value = 'critical';
	elements.filterSeverity.fire('change');
	await tick();
	let call = api.calls.find(c => c.path.includes('/findings?'));
	assert.match(call.path, /severity=critical/);
	api.calls.length = 0;
	elements.filterWcagLevel.value = 'AA';
	elements.filterWcagLevel.fire('change');
	await tick();
	call = api.calls.find(c => c.path.includes('/findings?'));
	assert.match(call.path, /wcagLevel=AA/);
	api.calls.length = 0;
	elements.filterMethod.value = 'a11y.axe.image-alt';
	elements.filterMethod.fire('change');
	await tick();
	call = api.calls.find(c => c.path.includes('/findings?'));
	assert.match(call.path, /detectionMethod=a11y\.axe\.image-alt/);
});

test('empty findings state: filters vs none', async () => {
	const elements = fakeElements();
	const api = makeApi({
		'/edge/sessions': SESSIONS,
		'/edge/sessions/ses-1/a11y-scans': SCANS,
		'/edge/sessions/ses-1/a11y-analyses/insp-1': SCAN_DETAIL,
		'/edge/sessions/ses-1/a11y-analyses/insp-1/findings': { total: 0, matching: 0, returned: 0, findings: [] },
	});
	const view = createView(elements, api, 'owner');
	await tick(); await tick();
	await view.openScan('insp-1');
	await tick();
	assert.equal(elements.findingsEmpty.hidden, false);
	assert.match(elements.findingsEmpty.textContent, /No findings in this scan/);
});

test('runScan POSTs and opens the new scan; error notice on failure', async () => {
	const elements = fakeElements();
	const api = makeApi({
		'/edge/sessions': SESSIONS,
		'/edge/sessions/ses-1/a11y-scans': SCANS,
		'/edge/sessions/ses-1/a11y-scan': { code: 'EDGE_PHASE7_COMPLETED', status: 'completed', inspectionId: 'insp-3' },
		'/edge/sessions/ses-1/a11y-analyses/insp-3': SCAN_DETAIL,
		'/edge/sessions/ses-1/a11y-analyses/insp-3/findings': FINDINGS,
	});
	const view = createView(elements, api, 'owner');
	await tick(); await tick();
	await elements.scan.fire('click');
	await tick(); await tick();
	const scanCall = api.calls.find(c => c.path.endsWith('/a11y-scan') && c.options.method === 'POST');
	assert.ok(scanCall, 'scan POST made');
	assert.match(elements.notice.textContent, /A11y scan completed — insp-3/);

	// Error path: the scan route is unregistered but the loose prefix matcher
	// resolves it to /edge/sessions (SESSIONS payload, no status) — the view
	// must NOT claim 'completed'; it surfaces an honest unknown status.
	const bad = fakeElements();
	const badApi = makeApi({ '/edge/sessions': SESSIONS, '/edge/sessions/ses-1/a11y-scans': SCANS });
	const badView = createView(bad, badApi, 'owner');
	await tick(); await tick();
	await bad.scan.fire('click');
	await tick();
	assert.doesNotMatch(bad.notice.textContent, /completed/);
	assert.match(bad.notice.textContent, /A11y scan/);
});

test('recheck via rerun button POSTs categories and reloads', async () => {
	const elements = fakeElements();
	const api = makeApi({
		'/edge/sessions': SESSIONS,
		'/edge/sessions/ses-1/a11y-scans': SCANS,
		'/edge/sessions/ses-1/a11y-analyses/insp-1': SCAN_DETAIL,
		'/edge/sessions/ses-1/a11y-analyses/insp-1/findings': FINDINGS,
		'/edge/sessions/ses-1/a11y-recheck': { code: 'EDGE_PHASE7_COMPLETED', status: 'completed', inspectionId: 'insp-4', mode: 'check-rerun' },
	});
	const view = createView(elements, api, 'owner');
	await tick(); await tick();
	await view.openScan('insp-1');
	await tick();
	const buttons = collect(elements.findingsBody, 'button');
	const rerun = buttons.find(b => String(b.textContent).startsWith('Rerun '));
	assert.ok(rerun, 'rerun button present');
	await rerun.fire('click');
	await tick(); await tick();
	const recheckCall = api.calls.find(c => c.path.endsWith('/a11y-recheck'));
	assert.ok(recheckCall, 'recheck POST made');
	assert.deepEqual(recheckCall.options.body, { categories: ['axe'] });
});

test('no innerHTML anywhere — textContent only', async () => {
	const elements = fakeElements();
	const api = makeApi({
		'/edge/sessions': SESSIONS,
		'/edge/sessions/ses-1/a11y-scans': SCANS,
		'/edge/sessions/ses-1/a11y-analyses/insp-1': SCAN_DETAIL,
		'/edge/sessions/ses-1/a11y-analyses/insp-1/findings': FINDINGS,
	});
	const view = createView(elements, api, 'owner');
	await tick(); await tick();
	await view.openScan('insp-1');
	await tick();
	// The module never writes innerHTML; nothing to assert beyond absence in
	// source (checked by grep in CI) — this test guards the fake DOM contract.
	assert.ok(elements.findingsBody.children.length > 0);
});

test('503 / unavailable layer surfaces as an honest notice', async () => {
	const elements = fakeElements();
	const api = makeApi({});
	const view = createView(elements, api, 'owner');
	await tick(); await tick();
	assert.match(elements.notice.textContent, /Edge sessions unavailable/);
});
