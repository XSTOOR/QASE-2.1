import { test } from 'node:test';
import assert from 'node:assert/strict';
import { activityModelOf, toolBadgeOf, appendToolBadge, jevStatusLine, appendJevStatusLine, activityMetaOf, activityRunIdOf, appendActivityMeta } from './activityToolView.js';

const create = (tag, cls) => ({ tag, cls, children: [], textContent: '', append(child) { this.children.push(child); }, prepend(child) { this.children.unshift(child); } });

test('toolBadgeOf: qa_ prefix stripped, unknown names verbatim, missing stays null', () => {
	assert.equal(toolBadgeOf({ toolName: 'qa_replan' }), 'replan');
	assert.equal(toolBadgeOf({ toolName: 'qa_navigation' }), 'navigation');
	assert.equal(toolBadgeOf({ toolName: 'custom_tool' }), 'custom_tool');
	assert.equal(toolBadgeOf({ toolName: '  ' }), null);
	assert.equal(toolBadgeOf({}), null);
	assert.equal(toolBadgeOf(null), null);
});

test('activityModelOf: recorded model returned, absent stays null', () => {
	assert.equal(activityModelOf({ meta: { model: 'JEV' } }), 'jev');
	assert.equal(activityModelOf({ meta: { model: 'reasoner' } }), 'reasoner');
	assert.equal(activityModelOf({ model: 'jev' }), 'jev');
	assert.equal(activityModelOf({}), null);
	assert.equal(activityModelOf(null), null);
});

test('appendToolBadge: chip with model when recorded, plain chip otherwise, nothing when absent', () => {
	const withModel = create('div', 'act-main');
	appendToolBadge(withModel, create, { toolName: 'qa_triage', meta: { model: 'jev' } });
	assert.equal(withModel.children.length, 1);
	assert.equal(withModel.children[0].cls, 'act-tool');
	assert.equal(withModel.children[0].textContent, 'triage · jev');

	const plain = create('div', 'act-main');
	appendToolBadge(plain, create, { toolName: 'qa_runtime' });
	assert.equal(plain.children[0].textContent, 'runtime');

	const none = create('div', 'act-main');
	assert.equal(appendToolBadge(none, create, { label: 'x' }), undefined);
	assert.equal(none.children.length, 0);
});

test('jevStatusLine: hybrid routing shape with decisions + jev tokens', () => {
	const line = jevStatusLine({ hybrid: { routing: { decisions: 12, tokens: { jev: { calls: 9, input: 40, output: 12 } } } } });
	assert.match(line, /12 routing decisions/);
	assert.match(line, /9 JEV calls/);
	assert.match(line, /52 JEV tokens/);
});

test('jevStatusLine: report routing summary shape (byModel)', () => {
	const line = jevStatusLine({ report: { qaEngine: { routing: { summary: { decisions: 7, byModel: { jev: 5, reasoner: 2 }, tokens: { jev: { calls: 5, input: 10, output: 4 } } } } } } });
	assert.match(line, /7 routing decisions/);
	assert.match(line, /5 JEV calls/);
});

test('jevStatusLine: honest unavailability — decisions but JEV answered none', () => {
	// Decisions exist but zero JEV calls and no byModel: the line reports the
	// decisions honestly without claiming JEV ran.
	const line = jevStatusLine({ hybrid: { routing: { decisions: 4, tokens: { jev: { calls: 0, input: 0, output: 0 } } } } });
	assert.match(line, /4 routing decisions/);
	assert.doesNotMatch(line, /JEV call/);
	const withByModel = jevStatusLine({ report: { qaEngine: { routing: { summary: { decisions: 4, byModel: { none: 4 }, tokens: { jev: { calls: 0 } } } } } } });
	assert.match(withByModel, /JEV answered none/);
});

test('jevStatusLine: null when no routing recorded', () => {
	assert.equal(jevStatusLine({}), null);
	assert.equal(jevStatusLine({ hybrid: {} }), null);
	assert.equal(jevStatusLine(null), null);
});

test('appendJevStatusLine: prepends once, nothing without routing', () => {
	const feed = create('div', 'activity-feed');
	const node = appendJevStatusLine(feed, create, { hybrid: { routing: { decisions: 3, tokens: { jev: { calls: 3, input: 5, output: 2 } } } } });
	assert.ok(node);
	assert.equal(feed.children.length, 1);
	assert.equal(feed.children[0].cls, 'act-jev-status');
	const empty = create('div', 'activity-feed');
	assert.equal(appendJevStatusLine(empty, create, {}), undefined);
	assert.equal(empty.children.length, 0);
});

// ── Phase 2.3 (#24825): structured activity meta + run-id traceability ──

test('activityMetaOf: navigation check record renders URL, check id, expected→actual, status', () => {
	const meta = activityMetaOf({
		type: 'navigation_check', toolName: 'qa_navigation', status: 'failed', label: 'Navigation NAV-001 · "Contact Us"',
		currentUrl: 'https://site.test/', checkId: 'NAV-001',
		expected: 'https://site.test/contact', actual: 'https://site.test/about',
		observedHeading: 'About Us', statusLabel: 'FAILED', runId: 'run-1', scenarioId: 'scen-1'
	});
	assert.ok(meta, 'structured navigation activity yields a meta line');
	assert.match(meta, /URL: \//, 'current URL (path form)');
	assert.match(meta, /Check: NAV-001/);
	assert.match(meta, /Expected https:\/\/site\.test\/contact → got https:\/\/site\.test\/about/);
	assert.match(meta, /Status: FAILED/);
	// runId and scenarioId are NOT in the meta line (run id has its own chip).
	assert.doesNotMatch(meta, /run-1/);
});

test('activityMetaOf: run-selection record renders scope and check selection', () => {
	const meta = activityMetaOf({
		type: 'selection', toolName: 'qa_selection', label: 'Run setup · Navigation & links',
		selection: { selectedTests: ['navigation'], scopeSelection: ['navigation'], targetUrl: 'https://site.test/' }
	});
	assert.match(meta, /Scope: navigation/);
	assert.match(meta, /Checks: navigation/);
});

test('activityMetaOf: routing decision renders task → model with fallback flag', () => {
	const meta = activityMetaOf({ type: 'routing', toolName: 'qa_router', routing: { task: 'verification', model: 'jev', fallback: false } });
	assert.match(meta, /Routing: verification → jev/);
	assert.doesNotMatch(meta, /fallback/);
	const fallback = activityMetaOf({ type: 'routing', routing: { task: 'planning', model: 'deterministic', fallback: true } });
	assert.match(fallback, /Routing: planning → deterministic \(fallback\)/);
});

test('activityMetaOf: pageSection and URL path normalization', () => {
	const meta = activityMetaOf({ pageSection: 'header', currentUrl: 'https://site.test/pricing?q=1' });
	assert.match(meta, /Section: header/);
	assert.match(meta, /URL: \/pricing\?q=1/);
	// A full URL without parseable shape stays raw, never crashes.
	const raw = activityMetaOf({ currentUrl: 'not-a-url' });
	assert.match(raw, /URL: not-a-url/);
});

test('activityMetaOf: legacy activity records stay null (no meta line)', () => {
	assert.equal(activityMetaOf({ label: 'Open the app and observe it', status: 'done' }), null);
	assert.equal(activityMetaOf({}), null);
	assert.equal(activityMetaOf(null), null);
});

test('activityRunIdOf: recorded run id, absent stays null', () => {
	assert.equal(activityRunIdOf({ runId: 'run-42' }), 'run-42');
	assert.equal(activityRunIdOf({ runId: '  ' }), null);
	assert.equal(activityRunIdOf({}), null);
	assert.equal(activityRunIdOf(null), null);
});

test('appendActivityMeta: renders node only for structured activities', () => {
	const main = create('div', 'act-main');
	const node = appendActivityMeta(main, create, { checkId: 'NAV-002', currentUrl: 'https://site.test/', expected: 'a', actual: 'b', statusLabel: 'PASSED' });
	assert.equal(node.cls, 'act-meta');
	assert.match(main.children[0].textContent, /Check: NAV-002/);
	const legacy = create('div', 'act-main');
	assert.equal(appendActivityMeta(legacy, create, { label: 'old record' }), undefined);
	assert.equal(legacy.children.length, 0);
});
