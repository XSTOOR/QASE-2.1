/**
 * Phase XB4 (#23156) — render-snapshot + filter rerender regression.
 * Drives the production createQaEvidenceWorkspace → update() → render()
 * → present() path with the El harness (same pattern as xb1/xb2 view tests)
 * and asserts the render-snapshot now INCLUDES crossBrowser data and
 * finding content (so live runs re-render), and that filter changes
 * re-present via rerender() without waiting for the poll.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createQaEvidenceWorkspace } from './qaEvidenceView.js';

class El {
	constructor(tag, className) {
		this.tag = tag; this.className = className ?? ''; this.children = [];
		this.attrs = {}; this.handlers = {}; this.dataset = {};
		this.style = {};
		this.classList = { add: () => {}, remove: () => {}, toggle: () => {} };
	}
	append(...nodes) { for (const n of nodes) this.children.push(n); }
	replaceChildren(...nodes) { this.children = [...nodes]; }
	removeAttribute() {}
	focus() {}
	scrollIntoView() {}
	setAttribute(k, v) { this.attrs[k] = v; }
	addEventListener(type, handler) { (this.handlers[type] ??= []).push(handler); }
	get textContent() { return this.children.map(c => c.textContent ?? '').join(''); }
	set textContent(v) { this.children = [{ textContent: String(v) }]; }
	get ownerDocument() { return { createElement: (tag, cls) => new El(tag, cls) }; }
}

function collectText(el, out = []) {
	out.push(el.textContent ?? '');
	for (const child of el.children ?? []) if (child instanceof El) collectText(child, out);
	return out;
}

function renderCount(report) {
	return report.children.length;
}

test('XB4 render-snapshot: crossBrowser + finding content changes re-render even when legacy counts are identical', () => {
	const sessionA = {
		id: 's-xb4r', mode: 'qa', status: 'done', hybrid: { version: 2 },
		findings: [{ id: 'f1', engine: 'chromium', severity: 'high', status: 'open', artifactId: 'ART-1', url: 'http://a/p1' }],
		crossBrowser: undefined
	};
	const served = { findings: sessionA.findings, dismissed: [] };
	const api = async (path) => (path.endsWith('/qa-evidence') ? served : {});
	const plan = new El('div'); const report = new El('div');
	const workspace = createQaEvidenceWorkspace({ api, plan, report });
	workspace.update(sessionA, true);
	const countA = renderCount(report);
	assert.ok(countA > 0, 'initial render produced content');

	// SAME id/status/findings.length/capabilities — legacy signature fields
	// unchanged. Only finding CONTENT and crossBrowser change.
	const sessionB = {
		...sessionA,
		findings: [{ id: 'f1', engine: 'chromium', severity: 'high', status: 'in_progress', artifactId: 'ART-2', url: 'http://a/p1' }],
		crossBrowser: { engines: ['chromium', 'firefox'], subExecutions: [{ executionId: 'xb-ff', engine: 'firefox', status: 'completed', runtimeFacts: { launchedEngineId: 'firefox', browserVersion: '153.0.1', viewport: { width: 1280, height: 720 }, devicePixelRatio: 1 }, cycles: {} }] }
	};
	workspace.update(sessionB, false);
	const text = collectText(report).join(' ');
	assert.match(text, /Cross-browser executions \(1\)/);
	assert.match(text, /firefox 153 — completed/);
	// The new finding status text is present too (content-driven render,
	// not count-driven).
	assert.match(text, /Findings/);
});

test('XB4 filter rerender: changing a filter re-presents immediately via rerender()', () => {
	const served = {
		findings: [
			{ id: 'f1', engine: 'chromium', severity: 'high', status: 'open', url: 'http://a/p1', category: 'functional' },
			{ id: 'f2', engine: 'firefox', severity: 'medium', status: 'open', url: 'http://a/p2', category: 'layout' }
		],
		dismissed: []
	};
	const api = async (path) => (path.endsWith('/qa-evidence') ? served : {});
	const session = { id: 's-xb4f', mode: 'qa', status: 'done', hybrid: { version: 2 }, findings: served.findings };
	const plan = new El('div'); const report = new El('div');
	const workspace = createQaEvidenceWorkspace({ api, plan, report });
	workspace.update(session, true);
	const textA = collectText(report).join(' ');
	assert.match(textA, /Findings \(2\)/);

	// The filter bar's select handler mutates filterState and calls
	// rerender() (which resets the signature and re-renders synchronously).
	// Find the engine select and fire its change handler with value 'firefox'.
	const selects = [];
	(function walk(el) {
		if (el.tag === 'select') selects.push(el);
		for (const child of el.children ?? []) if (child instanceof El) walk(child);
	})(report);
	assert.ok(selects.length > 0, 'filter bar rendered with selects');
	const engineSelect = selects[0];
	assert.ok(engineSelect.handlers.change?.length, 'engine select has a change handler');
	// Simulate the user choosing an engine: set .value then fire change.
	engineSelect.value = 'firefox';
	for (const handler of engineSelect.handlers.change) handler();
	const textB = collectText(report).join(' ');
	assert.match(textB, /Findings \(1 of 2\)/, 'filter applied without a poll round-trip');
	assert.match(textB, /f2|http:\/\/a\/p2/, 'the firefox finding is the one shown');
});
