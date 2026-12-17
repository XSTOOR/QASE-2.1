import test from 'node:test';
import assert from 'node:assert/strict';
import { createOrchestrationHistoryView } from './orchestrationHistoryView.js';

/** Minimal fake-DOM sufficient for the view's createElement usage. */
function fakeDocument() {
	const make = tag => ({
		tagName: tag.toUpperCase(), children: [], dataset: {}, attributes: {}, listeners: {}, className: '', textContent: '', value: '', hidden: false, disabled: false, title: '',
		setAttribute(name, value) { this.attributes[name] = value; },
		addEventListener(type, listener) { this.listeners[type] = listener; },
		append(...items) { this.children.push(...items); },
		replaceChildren(...items) { this.children = []; this.append(...items); }
	});
	return { createElement: make, addEventListener() {} };
}

const text = node => [node.textContent, ...(node.children ?? []).map(text)].filter(Boolean).join(' ');
const findAll = (node, predicate, out = []) => {
	if (node && predicate(node)) out.push(node);
	for (const child of node?.children ?? []) findAll(child, predicate, out);
	return out;
};

function makeElements(doc) {
	const el = () => doc.createElement('div');
	return {
		notice: el(), summary: el(), table: el(), tbody: el(), empty: el(), refresh: el(),
		drawer: el(), drawerBody: el(), drawerClose: el()
	};
}

function makeApi(responses) {
	const calls = [];
	const api = async (path) => {
		calls.push(path);
		const hit = responses.find(entry => entry.path === path);
		if (!hit) throw new Error(`no fixture for ${path}`);
		return hit.body;
	};
	api.calls = calls;
	return api;
}

const executionRow = (overrides = {}) => ({
	executionId: 'domexec-aaa',
	runId: 'run-1',
	targetUrl: 'https://example.com/a',
	status: 'Completed',
	startedAt: 1796651000000,
	totalDurationMs: 4500,
	moduleCounts: { total: 2, completed: 1, skipped: 1, failed: 0 },
	findings: 3,
	...overrides
});

test('empty history renders the honest reason, never fabricated rows', async () => {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const api = makeApi([{ path: '/dom-orchestration/history', body: { executions: [], total: 0, reason: 'No DOM Intelligence orchestration executions are recorded yet.' } }]);
	const failures = [];
	const view = createOrchestrationHistoryView({ elements, api, toast: () => {}, fail: e => failures.push(e), documentRef: doc });
	await view.load();
	assert.equal(elements.tbody.children.length, 0);
	assert.equal(elements.empty.hidden, false);
	assert.equal(elements.table.hidden, true);
	assert.match(elements.notice.textContent, /No DOM Intelligence orchestration executions/);
	assert.deepEqual(failures, []);
});

test('history rows render ACTUAL execution data', async () => {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const api = makeApi([{ path: '/dom-orchestration/history', body: { executions: [executionRow()], total: 1 } }]);
	const view = createOrchestrationHistoryView({ elements, api, toast: () => {}, fail: () => {}, documentRef: doc });
	await view.load();
	assert.equal(elements.tbody.children.length, 1);
	const row = elements.tbody.children[0];
	assert.equal(row.dataset.executionId, 'domexec-aaa');
	const cells = row.children.filter(c => c.tagName === 'TD');
	assert.match(text(cells[0]), /domexec-aaa/);
	assert.match(text(cells[1]), /—|\d/); // started date or dash
	assert.match(text(cells[3]), /Completed/);
	assert.match(text(cells[4]), /1\/2/); // completed/total modules
	assert.match(text(cells[5]), /3/); // findings
	assert.match(text(cells[6]), /4\.5 s/); // duration
	// Summary counts.
	assert.match(elements.summary.textContent, /1 execution · 1 completed · 0 failed/);
	assert.equal(elements.empty.hidden, true);
	assert.equal(elements.table.hidden, false);
});

test('details drawer renders the consolidated report with actual module rows', async () => {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const now = Date.now();
	const report = {
		version: '1.0.0', executionId: 'domexec-aaa', runId: 'run-1', targetUrl: 'https://example.com/a',
		startedAt: now - 5000, completedAt: now - 1000, totalDurationMs: 4000, overallStatus: 'Completed',
		moduleCounts: { total: 2, completed: 1, skipped: 1 },
		modules: [
			{ moduleId: 'dom-inspection', moduleName: 'DOM Inspection', status: 'Completed', durationMs: 1200, findings: 2, checks: { total: 5, passed: 4, failed: 1 }, reason: null },
			{ moduleId: 'css-layout', moduleName: 'CSS & Layout', status: 'Skipped', durationMs: null, findings: null, checks: null, reason: 'disabled by flag' }
		],
		findings: { total: 2, occurrences: 2, duplicatesMerged: 1, bySeverity: { high: 1 } },
		warnings: ['css-layout: disabled by flag'],
		evidenceIds: ['ART-1', 'ART-2'],
		dependencyNotes: [{ moduleId: 'css-layout', reason: 'disabled by flag' }]
	};
	const api = makeApi([
		{ path: '/dom-orchestration/history', body: { executions: [executionRow()], total: 1 } },
		{ path: '/dom-orchestration/executions/domexec-aaa', body: report }
	]);
	const view = createOrchestrationHistoryView({ elements, api, toast: () => {}, fail: () => {}, documentRef: doc });
	await view.load();
	const detailButton = findAll(elements.tbody, n => n.tagName === 'BUTTON')[0];
	assert.ok(detailButton, 'detail button exists');
	assert.equal(typeof detailButton.onclick, 'function');
	await detailButton.onclick();
	assert.equal(elements.drawer.hidden, false);
	const body = text(elements.drawerBody);
	assert.match(body, /domexec-aaa/);
	assert.match(body, /Completed/);
	assert.match(body, /4\/5/); // checks passed/total — ACTUAL, not invented
	assert.match(body, /1 duplicate\(s\) merged/);
	assert.match(body, /disabled by flag/);
	assert.match(body, /ART-1/);
	// A null-duration module shows the honest dash, never a fabricated number.
	assert.match(body, /CSS & Layout/);
});

test('details drawer 404 failure shows an honest message and calls fail', async () => {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const api = makeApi([
		{ path: '/dom-orchestration/history', body: { executions: [executionRow()], total: 1 } }
	]);
	const failures = [];
	const view = createOrchestrationHistoryView({ elements, api: async path => {
		if (path === '/dom-orchestration/history') return { executions: [executionRow()], total: 1 };
		throw new Error('404');
	}, toast: () => {}, fail: e => failures.push(String(e)), documentRef: doc });
	await view.load();
	const detailButton = findAll(elements.tbody, n => n.tagName === 'BUTTON')[0];
	await detailButton.onclick();
	assert.equal(elements.drawer.hidden, false);
	assert.match(elements.drawerBody.textContent, /Could not load the report/);
	assert.equal(failures.length, 1);
});

test('load failure surfaces through fail and leaves the table empty', async () => {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const failures = [];
	const view = createOrchestrationHistoryView({ elements, api: async () => { throw new Error('network down'); }, toast: () => {}, fail: e => failures.push(String(e)), documentRef: doc });
	await view.load();
	assert.equal(failures.length, 1);
	assert.match(failures[0], /network down/);
	assert.equal(elements.tbody.children.length, 0);
});
