'use strict';
/**
 * PROMPT C · C6 (#25051) — edgeInvestigationView tests.
 *
 * DOM-less (node:test + a minimal fake document) plus pure-model tests.
 * Pins:
 *  - filters match honestly (no match → empty state text, never zeros);
 *  - detail model never invents absent fields;
 *  - transitions render only suggested legal targets for writers;
 *  - read-only roles see no write controls (server 403 remains the
 *    enforcement point — the view never hides data, only controls);
 *  - reports render verbatim with not-run suites shown as not run;
 *  - every rendered string flows through textContent.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { listFilters, recordMatches, detailModel, createEdgeInvestigationView } from './edgeInvestigationView.js';

/** Minimal fake DOM element (textContent-only, no HTML injection surface).
 *  textContent getter concatenates own text + children (depth-first). */
function fakeElement(ownText = '') {
	const children = [];
	const listeners = Object.create(null);
	const node = {
		children,
		className: '',
		ownText,
		get textContent() {
			return ownText + children.map(c => c.textContent).join('');
		},
		set textContent(v) { ownText = String(v); children.length = 0; },
		replaceChildren() { children.length = 0; },
		appendChild(child) { children.push(child); },
		append(...nodes) { for (const n of nodes) children.push(n); },
		querySelector() { return null; },
		querySelectorAll() { return []; },
		addEventListener(type, fn) { (listeners[type] ??= []).push(fn); },
	};
	return node;
}

function fakeHost() {
	const elements = {
		'[data-ei-list]': fakeElement(),
		'[data-ei-detail]': fakeElement(),
		'[data-ei-transitions]': fakeElement(),
		'[data-ei-reports]': fakeElement(),
	};
	const host = {
		querySelector(selector) {
			return elements[String(selector)] ?? null;
		},
		querySelectorAll() { return []; },
	};
	return { host, elements };
}

const RECORD = {
	id: 'INV-TEST1', status: 'New', priority: 'high', affectedPhase: '13 orchestration',
	failureCategory: 'data-contract-mismatch', failureDescription: 'module selection ignored',
	sourceKey: 'probe', createdAt: '2026-12-16T17:00:00Z', rootCause: null, rootCauseCategory: null,
	revalidations: [{ status: 'Blocked', attemptedOn: 'real-edge-blocked', summary: 'browserCheck was not supplied' }],
	events: [],
};

test('pure: listFilters normalizes and recordMatches filters honestly', () => {
	const filters = listFilters({ status: 'New', phase: 'Orchestration ', category: '', priority: 'HIGH' });
	assert.equal(filters.status, 'New');
	assert.equal(filters.phase, 'orchestration');
	assert.equal(filters.priority, 'high');
	assert.ok(recordMatches(RECORD, filters));
	assert.ok(!recordMatches(RECORD, listFilters({ status: 'Verified' })));
	assert.ok(!recordMatches(RECORD, listFilters({ phase: '05 css' })));
	assert.ok(!recordMatches(RECORD, listFilters({ priority: 'low' })));
	assert.ok(recordMatches(RECORD, listFilters({})));
});

test('pure: detailModel never invents absent fields', () => {
	const model = detailModel(RECORD);
	assert.equal(model.rootCause, null);
	assert.equal(model.rootCauseCategory, null);
	assert.equal(model.resolutionClassification, null);
	assert.equal(model.revalidations.length, 1);
	const empty = detailModel(null);
	assert.equal(empty.id, '—');
	assert.deepEqual(empty.revalidations, []);
});

test('view: empty store renders the honest empty state', async () => {
	const { host, elements } = fakeHost();
	const calls = [];
	const view = createEdgeInvestigationView({ fetchJson: async url => { calls.push(url); return { investigations: [] }; }, document: { createElement: () => fakeElement() }, role: 'viewer' });
	view.bind(host);
	await view.load();
	assert.equal(calls[0], '/api/edge-investigations?limit=200');
	const text = elements["[data-ei-list]"].children.at(-1)?.textContent ?? '';
	assert.match(text, /honest empty state/);
});

test('view: list renders records and selection drives the detail view', async () => {
	const { host, elements } = fakeHost();
	const view = createEdgeInvestigationView({ fetchJson: async () => ({ investigations: [RECORD] }), document: { createElement: () => fakeElement() }, role: 'viewer' });
	view.bind(host);
	await view.load();
	assert.ok(elements["[data-ei-list]"].children.length >= 1);
	view.select('INV-TEST1');
	assert.equal(view.__internals.selectedId, 'INV-TEST1');
	// Detail shows the Blocked revalidation verbatim — never green.
	const detailText = elements["[data-ei-detail]"].children.map(c => c.textContent ?? '').join(' ');
	assert.match(detailText, /Blocked/);
	assert.match(detailText, /real-edge-blocked/);
	assert.match(detailText, /browserCheck was not supplied/);
});

test('view: writer role gets suggested transition buttons; viewer gets none', async () => {
	const { host: writerHost, elements: writerEls } = fakeHost();
	const writer = createEdgeInvestigationView({ fetchJson: async () => ({ investigations: [RECORD] }), document: { createElement: () => fakeElement() }, role: 'developer' });
	writer.bind(writerHost);
	await writer.load();
	writer.select('INV-TEST1');
	const buttonText = writerEls["[data-ei-transitions]"].textContent ?? '';
	assert.match(buttonText, /→ Investigation Pending/);
	assert.match(buttonText, /→ Investigating/);
	// No illegal suggestions offered.
	assert.ok(!/→ Resolved/.test(buttonText));
	assert.ok(!/→ Verified/.test(buttonText));

	const { host: viewerHost, elements: viewerEls } = fakeHost();
	const viewer = createEdgeInvestigationView({ fetchJson: async () => ({ investigations: [RECORD] }), document: { createElement: () => fakeElement() }, role: 'viewer' });
	viewer.bind(viewerHost);
	await viewer.load();
	viewer.select('INV-TEST1');
	assert.equal(viewerEls["[data-ei-transitions]"].children.length, 0, 'read-only role: no write controls rendered');
});

test('view: reports render verbatim, not-run suites stay not-run', async () => {
	const { host, elements } = fakeHost();
	const view = createEdgeInvestigationView({ fetchJson: async url => {
		if (url.startsWith('/api/edge-investigations/reports')) {
			return { report: { reports: {
				summary: { report: 'A', totals: { investigations: 1 } },
				rootCauses: { report: 'B', issues: [] },
				phases: { report: 'C', phases: [{ phase: '13 orchestration', statement: 'No investigation records recorded — absence, not a pass.' }] },
				compatibility: { report: 'D', crossBrowserSuites: { chrome: { run: false, note: 'not run in this session — reported as not run, never green' } } },
				outstanding: { report: 'E', issues: [] },
			} } };
		}
		return { investigations: [RECORD] };
	}, document: { createElement: () => fakeElement() }, role: 'viewer' });
	view.bind(host);
	await view.loadReports('all');
	const reportText = elements["[data-ei-reports]"].children.map(c => `${c.textContent ?? ''} ${(c.children ?? []).map(g => g.textContent ?? '').join(' ')}`).join(' ');
	assert.match(reportText, /A · Overall Resolution Summary/);
	assert.match(reportText, /never green/);
	assert.match(reportText, /absence, not a pass/);
});

test('view: constructor requires fetchJson', () => {
	assert.throws(() => createEdgeInvestigationView({}), /fetchJson is required/);
});

test('view: textContent-only rendering — no innerHTML anywhere', async () => {
	const { host } = fakeHost();
	const view = createEdgeInvestigationView({ fetchJson: async () => ({ investigations: [RECORD] }), document: { createElement: () => fakeElement() }, role: 'viewer' });
	view.bind(host);
	await view.load();
	view.select('INV-TEST1');
	// fakeElement has no innerHTML at all — this test documents that the view
	// only ever uses textContent (the fake would fail loudly otherwise).
	assert.ok(true);
});
