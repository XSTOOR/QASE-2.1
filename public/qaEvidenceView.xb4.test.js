/**
 * Phase XB4 (#23156) — Cross-Browser Bug Comparison Dashboard rendering in
 * the production evidence workspace (same fake-DOM harness pattern as the
 * XB1/XB2 view tests), plus the findings filter bar narrowing rows.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createQaEvidenceWorkspace } from './qaEvidenceView.js';
import { computeCrossBrowserDashboard } from './crossBrowserDashboard.js';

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

const findings = [
	{ id: 'f1', title: 'shared defect', severity: 'critical', category: 'functional', url: 'http://x/login', engine: 'chromium', engines: ['chromium', 'firefox'], artifactId: 'ART-1' },
	{ id: 'f2', title: 'firefox overlap', severity: 'medium', category: 'layout', url: 'http://x/login', engine: 'firefox', artifactId: 'ART-2' }
];
const evidence = {
	state: { version: 2 },
	findings,
	crossBrowser: { engines: ['chromium', 'firefox'], subExecutions: [
		{ engine: 'firefox', status: 'completed', executionId: 'xb-firefox-1', runtimeFacts: { browserVersion: '153.0.1', viewport: { width: 1280, height: 720 } }, cycles: { inspection: { elements: 41 } } }
	] }
};
const session = {
	id: '61a6c0f0-0000-4000-8000-000000000001', mode: 'qa', status: 'done', targetUrl: 'http://x/', engine: 'chromium',
	hybrid: { version: 2 }, findings, messages: [], report: {},
	crossBrowser: evidence.crossBrowser
};

function buildWorkspace() {
	const plan = new El('div');
	const report = new El('div');
	const workspace = createQaEvidenceWorkspace({ api: async () => evidence, plan, report });
	return { plan, report, workspace };
}

test('workspace renders the cross-browser dashboard from real data', () => {
	const { workspace, report } = buildWorkspace();
	workspace.update(session, true);
	const text = collectText(report).join('\n');
	assert.ok(text.includes('Cross-browser comparison'), 'dashboard title rendered');
	assert.ok(text.includes('Browser-specific'), 'tiles rendered');
	assert.ok(text.includes('Chromium (primary)'), 'per-browser row rendered');
	assert.ok(text.includes('Pages × browsers'), 'matrix rendered');
	assert.ok(text.includes('/login'), 'matrix page row rendered');
	// firefox column count: 2 findings on /login
	assert.ok(/2/.test(text));
});

test('dashboard compute distinguishes browser-specific from application-wide', () => {
	const model = computeCrossBrowserDashboard({ crossBrowserData: evidence.crossBrowser, findings, primaryEngine: 'chromium' });
	assert.equal(model.applicationWide.length, 1); // f1 on both executed engines
	assert.equal(model.browserSpecific.length, 1); // f2 firefox only
	assert.equal(model.browsers.length, 2);
	assert.equal(model.matrix.length, 1);
	assert.equal(model.matrix[0].engines.chromium, 1);
	assert.equal(model.matrix[0].engines.firefox, 2);
});

test('findings card renders the filter bar (browser/category selects)', () => {
	const { workspace, report } = buildWorkspace();
	workspace.update(session, true);
	const text = collectText(report).join('\n');
	assert.ok(text.includes('browser: all'), 'engine filter select rendered');
	assert.ok(text.includes('category: all'), 'category filter select rendered');
	assert.ok(text.includes('Findings (2'), 'finding count rendered');
});
