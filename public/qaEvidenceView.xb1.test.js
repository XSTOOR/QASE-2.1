/**
 * Phase XB1 (#23153): frontend engine-dimension rendering on finding cards.
 * Exercised through the small, exported-by-behavior surface: the helpers are
 * module-private, so these tests drive them through present()'s rendered tree
 * using the same fake-DOM pattern as a11yFindingsView.test.js, via the public
 * createQaEvidenceWorkspace entry point.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createQaEvidenceWorkspace, isQaEvidenceRun } from './qaEvidenceView.js';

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
	// The view uses root.ownerDocument.createElement — supply a doc whose
	// factory returns El nodes (the fake-DOM pattern from the other suites).
	get ownerDocument() { return { createElement: (tag, cls) => new El(tag, cls) }; }
}

test('isQaEvidenceRun requires hybrid v2 QA mode', () => {
	assert.equal(isQaEvidenceRun({ mode: 'qa', hybrid: { version: 2 } }), true);
	assert.equal(isQaEvidenceRun({ mode: 'qa' }), false);
	assert.equal(isQaEvidenceRun(null), false);
});

test('engine badge renders on engine-tagged findings via the workspace (#23153)', () => {
	// present() renders findings from the session payload itself; the
	// /qa-evidence fetch updates the index surface. Drive the full production
	// path: update() → render() → present().
	const plan = new El('div'); const report = new El('div');
	const workspace = createQaEvidenceWorkspace({ api: async () => ({}), plan, report });
	workspace.update({
		id: 'sess-xb1', mode: 'qa', status: 'done', hybrid: { version: 2 },
		findings: [
			{ id: 'f1', title: 'Overlap on settings', severity: 'medium', category: 'layout', url: 'https://app.test/settings', engine: 'chromium', browserVersion: '131.0', platform: 'Linux x86_64', pagePath: '/settings' },
			{ id: 'f2', title: 'Legacy finding no engine', severity: 'low', category: 'console', url: 'https://app.test/' }
		]
	}, false);
	const texts = JSON.stringify(collect(report));
	assert.ok(texts.includes('chromium'), 'engine badge text rendered: ' + texts.slice(0, 400));
	assert.ok(texts.includes('131.0'), 'browser version line rendered');
	assert.ok(texts.includes('/settings'), 'page path line rendered');
	assert.ok(texts.includes('Legacy finding no engine'), 'legacy finding renders without badge (no crash)');

	function collect(el, out = []) {
		out.push({ tag: el.tag, cls: el.className, text: (el.children ?? []).filter(c => typeof c === 'object' && c.textContent !== undefined).map(c => c.textContent) });
		for (const child of el.children ?? []) if (child instanceof El) collect(child, out);
		return out;
	}
});
