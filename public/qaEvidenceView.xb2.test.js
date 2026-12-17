/**
 * Phase XB2 (#23154) — cross-browser sub-execution card rendering.
 * Same fake-DOM harness pattern as qaEvidenceView.xb1.test.js: drives the
 * production createQaEvidenceWorkspace → update() → render() → present()
 * path and asserts on the rendered text tree.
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

function buildWorkspace() {
	const plan = new El('div'); const report = new El('div');
	const workspace = createQaEvidenceWorkspace({ api: async () => ({}), plan, report });
	return { plan, report, workspace };
}

test('XB2 card: sub-executions render with engine, version, viewport, honest reasons (session payload path)', () => {
	const { plan, report, workspace } = buildWorkspace();
	workspace.update({
		id: 's-xb2', mode: 'qa', status: 'done', hybrid: { version: 2 },
		findings: [],
		crossBrowser: {
			engines: ['chromium', 'firefox', 'webkit'],
			subExecutions: [
				{ executionId: 'xb-firefox-1', sessionId: 's-xb2', engine: 'firefox', status: 'completed', reason: null, runtimeFacts: { launchedEngineId: 'firefox', browserVersion: '153.0.1', viewport: { width: 1280, height: 720 }, devicePixelRatio: 1 }, cycles: { inspection: { status: 'completed', elements: 41 } } },
				{ executionId: 'xb-webkit-1', sessionId: 's-xb2', engine: 'webkit', status: 'blocked', reason: 'No display available for the WebKit (Safari engine) browser.', runtimeFacts: null, cycles: {} }
			]
		}
	}, false);
	const text = collectText(report).join(' ');
	assert.match(text, /Cross-browser executions \(2\)/);
	assert.match(text, /firefox 153 — completed/);
	assert.match(text, /1280×720/);
	assert.match(text, /inspected 41 elements/);
	assert.match(text, /webkit — blocked/);
	assert.match(text, /No display available for the WebKit/);
});

test('XB2 card: absent for single-engine runs (no crossBrowser key)', () => {
	const { report, workspace } = buildWorkspace();
	workspace.update({ id: 's-plain', mode: 'qa', status: 'done', hybrid: { version: 2 }, findings: [] }, false);
	const text = collectText(report).join(' ');
	assert.doesNotMatch(text, /Cross-browser executions/, 'card absent without crossBrowser data');
});

test('XB2 card: failed engine shows reason and no fabricated facts', () => {
	const { report, workspace } = buildWorkspace();
	workspace.update({
		id: 's-xb2-f', mode: 'qa', status: 'done', hybrid: { version: 2 },
		findings: [],
		crossBrowser: { subExecutions: [{ executionId: 'xb-firefox-9', engine: 'firefox', status: 'failed', reason: 'Target closed unexpectedly', runtimeFacts: null, cycles: {} }] }
	}, false);
	const text = collectText(report).join(' ');
	assert.match(text, /firefox — failed/);
	assert.match(text, /Target closed unexpectedly/);
	assert.doesNotMatch(text, /\d+×\d+/, 'failed engine carries no viewport facts');
});
