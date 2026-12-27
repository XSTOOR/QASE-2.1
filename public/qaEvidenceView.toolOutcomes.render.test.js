/**
 * Phase 3.3 (#24829/#24830) — integration render test. Drives the production
 * createQaEvidenceWorkspace → update() → render() path (same El harness as
 * the #24400 navigation-diagnostics render test) with a session whose state
 * carries the four tools' check records, blocker sources and runtime facts,
 * and asserts:
 *  1. the Tool outcomes card renders rows for all four tools with the full
 *     field set (run id, check id, tool, URL, section, expected, actual,
 *     status, evidence);
 *  2. the Blockers card renders the recorded blocker categories;
 *  3. the Execution environment card renders the OBSERVED runtime metadata;
 *  4. a plain legacy run (no tool records) renders NONE of the three cards —
 *     byte-identical prior shape, no layout shift.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createQaEvidenceWorkspace } from './qaEvidenceView.js';

class El {
	constructor(tag, className) {
		this.tag = tag; this.className = className ?? ''; this.children = [];
		this.attrs = {}; this.handlers = {}; this.dataset = {}; this.style = {};
		this.classList = { add: () => {}, remove: () => {}, toggle: () => {} };
	}
	append(...nodes) { for (const n of nodes) this.children.push(n); }
	replaceChildren(...nodes) { this.children = [...nodes]; }
	removeAttribute() {}
	setAttribute(k, v) { this.attrs[k] = v; }
	addEventListener(type, handler) { (this.handlers[type] ??= []).push(handler); }
	get textContent() { return this.children.map(c => c.textContent ?? '').join(''); }
	set textContent(v) { this.children = [{ textContent: String(v) }]; }
	get ownerDocument() { return { createElement: (tag, cls) => new El(tag, cls) }; }
	get href() { return this.attrs.href ?? ''; }
	set href(v) { this.attrs.href = v; }
}

function collectText(el, out = []) {
	out.push(el.textContent ?? '');
	for (const child of el.children ?? []) if (child instanceof El) collectText(child, out);
	return out;
}

function collectHrefs(el, out = []) {
	if (el.href) out.push(el.href);
	for (const child of el.children ?? []) if (child instanceof El) collectHrefs(child, out);
	return out;
}

const sessionWithToolRecords = {
	id: 'run-33', mode: 'qa', status: 'done', engine: 'chromium',
	environmentSnapshot: { device: 'Desktop', browserCode: 'chrome', browserVersion: '151.0', viewport: { width: 1280, height: 800 } },
	runtimeFacts: { launchedEngineId: 'chromium', browserVersion: '151.0.7922.34', platform: 'Linux x86_64', viewport: { width: 1280, height: 720 }, devicePixelRatio: 1, executionLevel: 'emulated' },
	hybrid: {
		version: 2,
		plan: { scenarios: [ { id: 's1', title: 'Search overlay', state: 'blocked', reason: 'A location permission popup covers the search controls.' } ] },
		limitations: [ { message: 'The reasoning model is unavailable, so AI exploration was skipped.' } ],
		navigationChecks: [ { checkId: 'NAV-001', label: 'Contact', status: 'FAILED', outcome: 'destination_mismatch', expected: 'https://lab.test/contact', actual: 'https://lab.test/about', observedHeading: 'About us', sourceUrl: 'https://lab.test/', dom: { navRegion: 'header' }, screenshot: 'NAV-001-failure.png' } ],
		scrollingChecks: [ { checkId: 'SCR-001', type: 'vertical', status: 'PASSED', sourceUrl: 'https://lab.test/' } ]
	},
	report: {
		verdict: 'partial', summary: 'QASE tested the navigation, forms, scrolling and layout surfaces.',
		qaEngine: { formValidation: [ { path: '/contact', form: 'contact', field: 'email', status: 'passed', detail: 'Required-field message appeared.', artifactId: 'ART-00000111' } ] }
	}
};

const layoutAnalysisServed = {
	executed: true,
	analyses: [ { url: 'https://lab.test/', status: 'completed', records: [ { checkId: 'LAY-001', rule: 'overlapping-interactive', specCategory: 'Element Overlap', detectionStatus: 'Detected', actual: 'Two buttons overlap by 30px.', artifactId: 'ART-00000222' } ] } ]
};

const servedWithTools = {
	findings: [ { id: 'f1', title: '"Contact" link wrong destination', severity: 'high', category: 'navigation', status: 'new', url: 'https://lab.test/', data: { checkId: 'NAV-001' }, evidenceRefs: [ { type: 'screenshot', id: 'ART-00000111', ref: 'NAV-001-failure.png' } ] } ],
	dismissed: []
};

test('Results distinguishes planned screenshot views, captures, verified headings and views outside the sample', () => {
	const report = new El('div');
	const workspace = createQaEvidenceWorkspace({ api: async () => ({}), plan: new El('div'), report });
	const session = structuredClone(sessionWithToolRecords);
	session.report.qaEngine.models = { vision: { model: 'fixture-reviewer', calls: 4 } };
	session.report.qaEngine.coverage = { screenshotReview: { planned: 6, captured: 4, verified: 3, outsideSample: 42 } };
	workspace.update(session, true);
	assert.match(report.textContent, /Screenshot heading review · 6 planned page views, 4 captured, 3 verified\. 42 page views were outside the screenshot sample\./);
});

test('run with four-tool records renders the tool outcomes, blockers and metadata cards', async () => {
	const reportEl = new El('div');
	const api = async (path) => path.includes('/layout-analysis') ? layoutAnalysisServed : servedWithTools;
	const ws = createQaEvidenceWorkspace({ api, plan: new El('div'), report: reportEl });
	ws.update(sessionWithToolRecords, true);
	// update() renders synchronously from the session; the layout-analysis
	// surface arrives via the first scheduled poll (setTimeout 0 → fetches).
	await new Promise(resolve => setTimeout(resolve, 60));
	const text = collectText(reportEl).join(' ');

	assert.ok(text.includes('Tool outcomes'), 'tool outcomes card rendered');
	for (const tool of ['Navigation testing', 'Form validation testing', 'Scrolling testing', 'Layout testing']) {
		assert.ok(text.includes(tool), `${tool} row rendered`);
	}
	// Full field set on the NAV row.
	assert.ok(text.includes('NAV-001'));
	assert.ok(text.includes('run-33'), 'run id rendered');
	assert.ok(text.includes('https://lab.test/contact'), 'expected destination rendered');
	assert.ok(text.includes('https://lab.test/about'), 'actual destination rendered');
	assert.ok(text.includes('About us'), 'observed heading in actual');
	assert.ok(text.includes('Failed'), 'status rendered');
	assert.ok(text.includes('header'), 'page section rendered');
	assert.ok(text.includes('https://lab.test/'.replace(/^https?:\/\//, '')), 'tested URL rendered');

	assert.ok(text.includes('Blockers'), 'blockers card rendered');
	assert.ok(text.includes('Blocked page control'), 'blocked-page-control category rendered');
	assert.ok(text.includes('location permission popup'), 'recorded reason rendered');
	assert.ok(text.includes('AI model unavailable'), 'ai model category rendered');

	assert.ok(text.includes('Execution environment'), 'metadata card rendered');
	assert.ok(text.includes('151.0.7922.34'), 'observed browser version rendered');
	assert.ok(text.includes('Linux x86_64'), 'observed OS rendered');
	assert.ok(text.includes('1280 × 720'), 'observed viewport rendered');
	assert.ok(text.includes('not the selected configuration'), 'source note rendered');
});

test('evidence links in the tool table point at the artifact surface', () => {
	const reportEl = new El('div');
	const api = async (path) => path.includes('/layout-analysis') ? layoutAnalysisServed : servedWithTools;
	const ws = createQaEvidenceWorkspace({ api, plan: new El('div'), report: reportEl });
	ws.update(sessionWithToolRecords, true);
	const hrefs = collectHrefs(reportEl).join(' ');
	assert.ok(hrefs.includes('/api/sessions/run-33/artifacts/'), 'artifact link rendered');
});

test('Plan and Results keep distinct gaps and separate text-only inputs from actual failures', () => {
	const notice = 'Screenshot interpretation is unavailable. JEV Decisions uses text inputs only. GLM-5.2 accepts text only.';
	const outage = 'JEV decisions were unavailable (HTTP 503).';
	const gap = 'About heading could not be verified.';
	const messages = [notice, '  ' + notice, gap, outage];
	const report = new El('div'), plan = new El('div');
	const ws = createQaEvidenceWorkspace({ api: async () => ({ findings: [] }), plan, report });
	ws.update({ id: 'mixed', mode: 'qa', status: 'done',
		hybrid: { version: 2, limitations: messages.map(message => ({ message })) },
		report: { verdict: 'partial', notCovered: messages, qaEngine: { models: {
			jev: { model: 'jev-1.13', calls: 5, failures: 1 }, reasoner: { model: 'glm', calls: 1 }
		} } }
	});
	for (const el of [plan, report]) {
		for (const message of [notice, gap, outage]) assert.equal(el.textContent.split(message).length - 1, 1, message);
	}
	assert.match(plan.textContent, /Not covered \(3\)/);
	assert.match(report.textContent, /Blockers \(1\)/);
	assert.match(report.textContent, /JEV jev-1.13: 5 calls, 1 failed/);
	assert.ok(collectText(report).includes('Reasoning model glm: 1 call'));
});

test('legacy run without tool records renders none of the three new cards', () => {
	const legacy = { id: 's-plain', mode: 'qa', status: 'done', hybrid: { version: 2 }, report: { verdict: 'pass', summary: 'QASE tested 1 page.' } };
	const reportEl = new El('div');
	const api = async () => ({ findings: [], dismissed: [] });
	const ws = createQaEvidenceWorkspace({ api, plan: new El('div'), report: reportEl });
	ws.update(legacy, true);
	const text = collectText(reportEl).join(' ');
	assert.ok(!text.includes('Tool outcomes'), 'no tool outcomes card for legacy runs');
	assert.ok(!text.includes('Blockers ('), 'no blockers card for legacy runs');
	assert.ok(!text.includes('Execution environment'), 'no metadata card for legacy runs');
});

test('blocked check record never renders as Passed in the workspace', () => {
	const blockedSession = { ...sessionWithToolRecords, hybrid: { ...sessionWithToolRecords.hybrid, navigationChecks: [ { checkId: 'NAV-009', label: 'Docs', status: 'ERROR', outcome: 'engine_failure', sourceUrl: 'https://lab.test/' } ] } };
	const reportEl = new El('div');
	const api = async (path) => path.includes('/layout-analysis') ? layoutAnalysisServed : servedWithTools;
	const ws = createQaEvidenceWorkspace({ api, plan: new El('div'), report: reportEl });
	ws.update(blockedSession, true);
	const text = collectText(reportEl).join(' ');
	assert.ok(text.includes('NAV-009'));
	assert.ok(/NAV-009[\s\S]{0,400}Blocked/.test(text), 'NAV-009 renders Blocked');
	assert.ok(text.includes('Tool execution failure'), 'error record surfaces a tool-execution blocker');
});
