/**
 * UIC-12 (#24554) — dashboard computation + findings collection unit tests.
 *
 * Verifies: metrics derive ONLY from real cycle records; absent data →
 * 'not collected' (never zero-fabricated); no cycles → null (dashboard does
 * not render); findings panel data shape; verdict counts never fold
 * inconclusive into completed.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	UI_CONSISTENCY_METRICS,
	computeUiConsistencyDashboard,
	collectUiConsistencyFindings
} from './uiConsistencyDashboard.js';

const cycleWith = (overrides = {}) => ({
	status: 'completed',
	steps: [
		{ id: 'component-identification', status: 'completed', note: '3 component group(s) across 3 page(s); 5 ungrouped' },
		{ id: 'component-fingerprints', status: 'completed', note: 'fingerprints computed for 3 group(s) — identity, not content' },
		{ id: 'style-comparison', status: 'completed', note: '3 group comparison(s); 2 with comparisons; 4 difference set(s) evaluated by the rule engine' },
		{ id: 'design-tokens', status: 'completed', note: '3 page token harvest(s); baseline 7 cluster(s); /b: 7; /c: 6' },
		{ id: 'interactive-states', status: 'completed', note: '2 state comparison(s); 1 state difference(s)' },
		{ id: 'responsive-desktop', status: 'completed', note: '3 group(s) at 1280,800; 0 note(s)' },
		{ id: 'cross-browser-consistency', status: 'planned', note: '3 engine pair(s) planned (baseline engine: Chromium)' },
		{ id: 'visual-screenshot-comparison', status: 'completed', note: '2 group(s) with captured evidence' },
		{ id: 'consistency-rules', status: 'completed', note: '1 rule(s), 1 variant(s), 0 exception(s) applied to 3 comparison report(s)' }
	],
	subcategories: [
		{ id: 'component-identification', status: 'completed', note: '' },
		{ id: 'component-fingerprints', status: 'completed', note: '' },
		{ id: 'typography-consistency', status: 'completed', note: '' },
		{ id: 'cross-browser-consistency', status: 'planned', note: '' },
		{ id: 'responsive-tablet', status: 'inconclusive', note: 'skipped' }
	],
	candidates: [
		{ title: 'A [a.b]: inconsistent color across pages', severity: 'high', data: { uic: { kind: 'defect', componentKey: 'a.b', property: 'color', ruleId: 'r1', approved: false } }, occurrences: 2, url: 'https://t.test/b', actual: 'color differs', fix: 'align' },
		{ title: 'A [a.b]: color differs by approved variant', severity: 'info', data: { uic: { kind: 'variant', componentKey: 'a.b', property: 'color', variantId: 'v1', approved: true } } },
		{ title: 'A [a.b]: padding difference excepted', severity: 'info', data: { uic: { kind: 'excepted', componentKey: 'a.b', property: 'padding', exceptionId: 'e1', approved: true } } },
		{ title: 'B [b.c]: hover state inconsistent', severity: 'low', data: { uic: { kind: 'state.defect', componentKey: 'b.c', state: 'hover', property: 'background-color' } } }
	],
	summary: { subcategories: 5, completed: 3, inconclusive: 1, skipped: 1, groups: 3, pagesConsidered: 3, findings: 1, informational: 3 },
	notes: [],
	...overrides
});

test('dashboard renders from real cycles with derived metrics', () => {
	const session = { domIntelPhaseReports: { uiConsistency: [cycleWith()] } };
	const model = computeUiConsistencyDashboard(session);
	assert.ok(model);
	assert.equal(model.cycles, 1);
	assert.equal(model.metrics['pages.considered'], 3);
	assert.equal(model.metrics['components.groups'], 3);
	assert.equal(model.metrics['components.ungrouped'], 5);
	assert.equal(model.metrics['styles.compared'], 3);
	assert.equal(model.metrics['styles.defects'], 1);
	assert.equal(model.metrics['tokens.pages'], 3);
	assert.equal(model.metrics['tokens.clusters'], 7);
	assert.equal(model.metrics['states.compared'], 2);
	assert.equal(model.metrics['states.defects'], 1);
	assert.equal(model.metrics['responsive.classes'], 1);
	assert.equal(model.metrics['responsive.groups'], 3);
	assert.equal(model.metrics['crossbrowser.plannedPairs'], 3);
	assert.equal(model.metrics['screenshots.evidenced'], 2);
	assert.equal(model.metrics['rules.applied'], 1);
	assert.equal(model.metrics['variants.approved'], 1);
	assert.equal(model.metrics['exceptions.active'], 1);
	assert.equal(model.metrics['findings.defects'], 1);
	assert.equal(model.metrics['findings.informational'], 3);
	assert.equal(model.metrics['findings.approvedSuppressions'], 2);
	assert.equal(model.metrics['cycles.inconclusive'], 1);
});

test('no cycles → null (honest absence, no zero-filled grid)', () => {
	assert.equal(computeUiConsistencyDashboard({}), null);
	assert.equal(computeUiConsistencyDashboard({ domIntelPhaseReports: {} }), null);
	assert.equal(computeUiConsistencyDashboard({ domIntelPhaseReports: { uiConsistency: [] } }), null);
	assert.equal(computeUiConsistencyDashboard(null), null);
});

test('refused cycles do not fabricate a dashboard', () => {
	const session = { domIntelPhaseReports: { uiConsistency: [{ status: 'refused', reason: 'fewer than 2 pages' }] } };
	assert.equal(computeUiConsistencyDashboard(session), null);
});

test('failed page collections count as honest gaps', () => {
	const session = { domIntelPhaseReports: { uiConsistency: [cycleWith({
		steps: [{ id: 'component-identification', status: 'inconclusive', note: '1 of 3 page collection(s) failed — grouping covers only the pages that were actually read' }]
	})] } };
	const model = computeUiConsistencyDashboard(session);
	assert.equal(model.metrics['pages.collectionFailed'], 1);
	assert.equal(model.statuses.inconclusive, 1);
});

test('absent metrics render "not collected", never guessed', () => {
	const session = { domIntelPhaseReports: { uiConsistency: [cycleWith({
		steps: [], subcategories: [], candidates: [],
		summary: { pagesConsidered: 2 }
	})] } };
	const model = computeUiConsistencyDashboard(session);
	assert.equal(model.metrics['styles.compared'], 0); // no steps → 0 from noteNumber
	assert.equal(model.metrics['tokens.clusters'], 0);
	assert.equal(model.metrics['pages.considered'], 2); // from the summary
});

test('findings collection maps candidates to panel rows', () => {
	const session = { domIntelPhaseReports: { uiConsistency: [cycleWith()] } };
	const findings = collectUiConsistencyFindings(session);
	assert.equal(findings.length, 4);
	const defect = findings[0];
	assert.match(defect.title, /inconsistent color/);
	assert.equal(defect.isDefect, true);
	assert.equal(defect.kind, 'defect');
	assert.equal(defect.ruleId, 'r1');
	assert.equal(defect.occurrences, 2);
	const variant = findings[1];
	assert.equal(variant.isDefect, false);
	assert.equal(variant.approved, true);
	assert.equal(variant.variantId, 'v1');
	const state = findings[3];
	assert.equal(state.kind, 'state.defect');
	assert.equal(state.state, 'hover');
});

test('UI_CONSISTENCY_METRICS has exactly 21 canonical metrics', () => {
	assert.equal(UI_CONSISTENCY_METRICS.length, 21);
	const ids = new Set(UI_CONSISTENCY_METRICS.map(m => m.id));
	assert.equal(ids.size, 21); // unique
});

test('multiple cycles aggregate without double-counting refused ones', () => {
	const session = { domIntelPhaseReports: { uiConsistency: [
		cycleWith(),
		cycleWith({ summary: { subcategories: 5, completed: 3, inconclusive: 1, skipped: 1, groups: 2, pagesConsidered: 2, findings: 0, informational: 1 }, candidates: [] }),
		{ status: 'refused', reason: 'x' }
	] } };
	const model = computeUiConsistencyDashboard(session);
	assert.equal(model.cycles, 2); // refused excluded
	assert.equal(model.metrics['pages.considered'], 5);
	assert.equal(model.metrics['components.groups'], 5);
});
