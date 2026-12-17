/**
 * #24532 — Phase 2 · Scrolling engine wiring: unit tests for the engine
 * integration contracts (planner unit, capabilities, state exposure).
 * Real browser behavior is covered by scrollingEngine.browser.test.js.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlan, revisePlan, scenariosFromGraph } from './planner.js';
import { createAppGraph } from './appGraph.js';
import { CAPABILITIES } from './capabilities.js';
import { SCROLL_TYPES, SCROLL_DEFECTS, runScrollingCheck } from './scrollingEngine.js';

const MODEL = () => {
	const model = createAppGraph();
	model.addPage('https://app.test/', { status: 200, heading: 'Home', features: { navigation: 1, menus: 2 }, discoveredBy: 'observe', audited: true, auth: 'public' });
	model.addPage('https://app.test/about', { status: 200, heading: 'About', features: {}, discoveredBy: 'crawl', audited: true, auth: 'public' });
	return model;
};

test('planner: scrolling_checks is a known unit (title flows into scenario names)', () => {
	const model = MODEL();
	const plan = createPlan();
	revisePlan(plan, scenariosFromGraph({ graph: model, start: 'https://app.test/', signedIn: false, options: { all: true } }));
	const scrollScenarios = plan.scenarios.filter(s => s.unit === 'scrolling_checks');
	assert.ok(scrollScenarios.length >= 1, `scrolling_checks scenario planned (units: ${[...new Set(plan.scenarios.map(s => s.unit))].slice(0, 12).join(',')})`);
	assert.match(scrollScenarios[0].objective ?? '', /Scrolling/i, 'title carries the scrolling objective');
});

test('capabilities: scrolling capability includes the scrolling_checks unit', () => {
	const scrolling = CAPABILITIES.find(c => c.id === 'scrolling');
	assert.ok(scrolling, 'scrolling capability exists');
	assert.ok(scrolling.units.includes('scrolling_checks'), 'unit wired');
	assert.ok(scrolling.detectors.includes('scrolling.unreachable_content'));
	assert.ok(scrolling.detectors.includes('scrolling.hidden_behind_sticky'));
	assert.ok(scrolling.detectors.includes('scrolling.broken_back_to_top'));
	assert.ok(scrolling.detectors.includes('scrolling.broken_infinite_scroll'));
});

test('SCROLL_TYPES covers the full scroll-type vocabulary', () => {
	for (const type of ['vertical', 'horizontal', 'nested_container', 'sticky_header', 'infinite_scroll', 'lazy_loaded', 'back_to_top', 'scroll_restoration']) {
		assert.ok(Object.values(SCROLL_TYPES).includes(type), `scroll type ${type} present`);
	}
});

test('SCROLL_DEFECTS: every defect has detector + severity + failureType', () => {
	for (const [key, defect] of Object.entries(SCROLL_DEFECTS)) {
		assert.ok(defect.detector.startsWith('scrolling.'), `${key} detector namespaced`);
		assert.ok(['high', 'medium', 'low'].includes(defect.severity), `${key} severity valid`);
		assert.ok(defect.failureType.length > 0, `${key} failureType present`);
	}
});

test('runScrollingCheck: unknown type records ERROR honestly, no fabricated outcome', async () => {
	const record = await runScrollingCheck(
		{ checkId: 'SCR-X', type: 'not-a-type' },
		{ browser: null, page: { url: () => 'http://127.0.0.1:1/x' } }
	);
	assert.equal(record.status, 'ERROR');
	assert.equal(record.outcome, 'unknown_scroll_type');
	assert.equal(record.finding, undefined, 'no finding fabricated for an unknown type');
});

test('runScrollingCheck: checkId is required and thrown when missing', async () => {
	await assert.rejects(
		() => runScrollingCheck({ type: SCROLL_TYPES.VERTICAL }, {}),
		/checkId is required/
	);
});

test('publicQaState additive contract: scrollingChecks absent when no scrolling ran', async () => {
	// publicQaState requires a session id for the secret redaction pass.
	const session = { id: 'scroll-wiring-test', mode: 'qa', messages: [], findings: [], hybrid: null };
	const { createQaState, publicQaState } = await import('./engine.js');
	session.hybrid = createQaState({});
	assert.equal(publicQaState(session).scrollingChecks, undefined, 'absent on a fresh state (legacy shape preserved)');
	session.hybrid.scrollingChecks = [{ checkId: 'SCR-001', type: 'vertical', status: 'FAILED', outcome: 'UNREACHABLE_CONTENT' }];
	assert.equal(publicQaState(session).scrollingChecks.length, 1);
});
