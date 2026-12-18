/**
 * #24400 Phase 4 — navigation-diagnostics card render test.
 * Drives the production createQaEvidenceWorkspace → update() → render() path
 * with the El harness (same pattern as xb4 render tests) and asserts:
 *  1. a blocked run WITH a navigationFailure record renders the diagnostics
 *     card (category, original error, recommended action) — the structured
 *     report, not just the generic blocked sentence;
 *  2. a run WITHOUT the record (the majority — every normal run) renders NO
 *     diagnostics card: legacy shape unchanged, no layout shift.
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

const navigationFailure = {
	category: 'browser_launch',
	targetUrl: 'https://drytis.com/',
	browser: 'Safari',
	browserVersion: '26.5',
	executionHost: 'the QASE host',
	executionStage: 'Navigation',
	originalError: 'error while loading shared libraries: libgstreamer-1.0.so.0: cannot open shared object file',
	attemptCount: 1,
	ts: 1760000000000,
	headline: 'Safari 26.5 could not load https://drytis.com/ on the QASE host — browser_launch: error while loading shared libraries…',
	recommendedAction: 'The browser engine failed to launch on the QASE host. Check the engine bundle and its system libraries…'
};

test('blocked run WITH navigationFailure renders the diagnostics card with structured fields', () => {
	const session = {
		id: 's-nav', mode: 'qa', status: 'done', hybrid: { version: 2 },
		report: { verdict: 'blocked', summary: 'QASE could not load https://drytis.com/ … Safari website loading failure — …', navigationFailure }
	};
	const served = { findings: [], dismissed: [] };
	const api = async (path) => (path.endsWith('/qa-evidence') ? served : {});
	const reportEl = new El('div');
	const ws = createQaEvidenceWorkspace({ api, plan: new El('div'), report: reportEl });
	ws.update(session, true);
	const rendered = collectText(reportEl).join(' ');
	assert.ok(rendered.includes('Navigation diagnostics'), 'diagnostics card heading rendered');
	assert.ok(rendered.includes('browser_launch'), 'error category rendered');
	assert.ok(rendered.includes('libgstreamer'), 'original error rendered verbatim');
	assert.ok(rendered.includes('Recommended action'), 'recommended action rendered');
	assert.ok(rendered.includes('https://drytis.com/'), 'target URL rendered');
});

test('run WITHOUT navigationFailure renders no diagnostics card (legacy shape unchanged)', () => {
	const session = {
		id: 's-plain', mode: 'qa', status: 'done', hybrid: { version: 2 },
		report: { verdict: 'pass', summary: 'QASE tested 1 page…' }
	};
	const served = { findings: [], dismissed: [] };
	const api = async (path) => (path.endsWith('/qa-evidence') ? served : {});
	const reportEl = new El('div');
	const ws = createQaEvidenceWorkspace({ api, plan: new El('div'), report: reportEl });
	ws.update(session, true);
	const rendered = collectText(reportEl).join(' ');
	assert.ok(!rendered.includes('Navigation diagnostics'), 'no diagnostics card for normal runs');
	assert.ok(!rendered.includes('Error category'), 'no error-category field for normal runs');
});

test('Chrome Results identify the browser environment without a Safari heading', () => {
	const session = {
		id: 's-chrome', mode: 'qa', status: 'done', engine: 'chromium', hybrid: { version: 2 },
		environmentSnapshot: { browser: 'Chrome', browserCode: 'chrome' },
		runtimeFacts: { launchedEngineId: 'chromium', browserVersion: '159.0.8154.107' },
		report: { verdict: 'pass', summary: 'Completed browser checks' }
	};
	const reportEl = new El('div');
	const ws = createQaEvidenceWorkspace({ api: async () => ({}), plan: new El('div'), report: reportEl });
	ws.update(session, true);
	const rendered = collectText(reportEl).join(' ');
	assert.match(rendered, /Browser execution environment/);
	assert.match(rendered, /Chrome/);
	assert.match(rendered, /159\.0\.8154\.107/);
	assert.doesNotMatch(rendered, /Safari execution environment/);
});
