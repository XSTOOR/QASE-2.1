'use strict';
/**
 * PHASE 09 #24368 — unit coverage for the Edge Dynamic DOM dashboard,
 * findings panel and status vocabulary (pure computation paths only;
 * DOM rendering is covered by the P6 Playwright matrix).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { computeEdgeDynamicDashboard, EDGE_DYN_METRICS } from './edgeDynamicDashboard.js';
import { collectEdgeDynamicFindings, filterEdgeDynamicFindings, edgeDynamicFacetChoices, hasStateComparison } from './edgeDynamicFindings.js';
import { EDGE_DYN_ISSUE_STATUSES, EDGE_DYN_ISSUE_STATUS_DEFAULT, EDGE_DYN_ISSUE_STATUS_LABELS } from './edgeDynamicIssueStatuses.js';

const makeSession = (cycles, extra = {}) => ({
	id: 'sess-1',
	domIntelPhaseReports: { edgeDynamic: cycles },
	...extra
});

const cycleWithRoute = (overrides = {}) => ({
	dynamicVersion: 'edge-dyn-1.0.0',
	status: 'completed',
	subcategories: [{
		subcategoryId: 'css-transitions',
		status: 'completed',
		findings: 1,
		routes: [{
			path: '/accordion', url: 'http://localhost:4600/accordion', status: 'completed', findings: 1,
			falsePositiveRisk: true,
			summary: { mutations: 12, events: 20, animationEvents: 4, componentsDetected: 2, spaNavigations: 0, stuckStates: 0, layoutShiftEntries: 1, layoutStabilitySamples: 8, lazyCandidates: 0, renderingObservations: 3, classCounts: { Informational: 2 } },
			cycleReport: {
				startedAt: '2026-12-11T22:00:00.000Z', completedAt: '2026-12-11T22:00:10.000Z',
				runContext: { browserName: 'Microsoft Edge', browserBrand: 'edge', browserEngine: 'chromium', browserVersion: '142.0.3595.94', brandFallback: false },
				summary: { mutations: 12, events: 20, animationEvents: 4, componentsDetected: 2 },
				findings: [{ id: 'f1', fingerprint: 'fp-1', title: 'Animation Defect: never-appeared', category: 'animation', severity: 'high', remediation: 'Trigger the dropdown before monitoring.', reason: 'never appeared', animationType: 'css-transition' }]
			}
		}]
	}],
	summary: { subcategories: 1, completed: 1, notSupported: 0, skipped: 0, routes: 1, findings: 1, falsePositiveRisks: 1, optionsApplied: { monitoringDurationMs: 5000 } },
	...overrides
});

test('status vocabulary: 4 statuses, labels, open default', () => {
	assert.deepEqual(EDGE_DYN_ISSUE_STATUSES, ['open', 'fixed', 'ignored', 'requires_revalidation']);
	assert.equal(EDGE_DYN_ISSUE_STATUS_DEFAULT, 'open');
	assert.equal(EDGE_DYN_ISSUE_STATUS_LABELS.requires_revalidation, 'Requires Revalidation');
});

test('dashboard: null for a run without edgeDynamic cycles (honest absence)', () => {
	assert.equal(computeEdgeDynamicDashboard({}), null);
	assert.equal(computeEdgeDynamicDashboard({ domIntelPhaseReports: { edgeDynamic: [] } }), null);
	assert.equal(computeEdgeDynamicDashboard({ domIntelPhaseReports: {} }), null);
});

test('dashboard: metrics derive from real route summaries', () => {
	const model = computeEdgeDynamicDashboard(makeSession([cycleWithRoute()]));
	assert.ok(model);
	assert.equal(model.routes, 1);
	assert.equal(model.metrics['dom.mutations'], 12);
	assert.equal(model.metrics['dom.events'], 20);
	assert.equal(model.metrics['animation.events'], 4);
	assert.equal(model.metrics['layout.shifts'], 1);
	assert.equal(model.metrics['duration.totalMs'], 10_000);
	assert.equal(model.metrics['issues.findings'], 1);
	assert.equal(model.metrics['issues.criticalHigh'], 1); // severity high
	assert.equal(model.metrics['issues.informational'], 2); // classCounts.Informational
	assert.equal(model.falsePositiveRisks, 1);
	assert.equal(model.brand.browserName, 'Microsoft Edge');
	assert.equal(model.brand.brandFallback, false);
	assert.deepEqual(model.optionsApplied, { monitoringDurationMs: 5000 });
});

test('dashboard: rerun routes excluded from primary metrics', () => {
	const rerunRoute = {
		path: '/accordion', url: 'http://localhost:4600/accordion', status: 'completed', findings: 0, rerunOf: 'fp-1',
		summary: { mutations: 99 },
		cycleReport: { runContext: {}, summary: { mutations: 99 }, findings: [] }
	};
	const cycle = cycleWithRoute();
	cycle.subcategories[0].routes.push(rerunRoute);
	const model = computeEdgeDynamicDashboard(makeSession([cycle]));
	assert.equal(model.reruns, 1);
	assert.equal(model.metrics['dom.mutations'], 12); // rerun not double-counted
});

test('dashboard: absent summary keys count zero, never NaN', () => {
	const cycle = cycleWithRoute();
	cycle.subcategories[0].routes[0].summary = {};
	const model = computeEdgeDynamicDashboard(makeSession([cycle]));
	for (const metric of EDGE_DYN_METRICS) {
		const value = model.metrics[metric.id];
		assert.ok(value === 0 || Number.isFinite(value), `metric ${metric.id} must be finite or 0, got ${value}`);
	}
});

test('findings: collect from route cycleReports, severity-first, statuses attach', () => {
	const session = makeSession([cycleWithRoute()], { edgeDynIssueStatuses: { 'edyn-fp-1': 'fixed' } });
	const rows = collectEdgeDynamicFindings(session);
	assert.equal(rows.length, 1);
	assert.equal(rows[0].id, 'edyn-fp-1');
	assert.equal(rows[0].severity, 'high');
	assert.equal(rows[0].status, 'fixed'); // attached from session statuses
	assert.equal(rows[0].subcategoryId, 'css-transitions');
	assert.equal(rows[0].falsePositiveRisk, true);
	assert.equal(rows[0].animationType, 'css-transition');
	assert.ok(rows[0].pageUrl.includes('/accordion'));
});

test('findings: default status is open when no override recorded', () => {
	const rows = collectEdgeDynamicFindings(makeSession([cycleWithRoute()]));
	assert.equal(rows[0].status, 'open');
});

test('findings: rerun copies merge into occurrences, never duplicate rows', () => {
	const cycle = cycleWithRoute();
	cycle.subcategories[0].routes.push({
		path: '/accordion', url: 'http://localhost:4600/accordion', status: 'completed', findings: 1, rerunOf: 'fp-1',
		summary: {},
		cycleReport: { runContext: {}, summary: {}, findings: [{ fingerprint: 'fp-1', severity: 'high', title: 'Animation Defect: never-appeared' }] }
	});
	const rows = collectEdgeDynamicFindings(makeSession([cycle]));
	assert.equal(rows.length, 1);
	assert.equal(rows[0].occurrences, 2);
	assert.ok(rows[0].revalidatedAt);
});

test('findings: filters cover severity, category, animation type, status, page URL, test status', () => {
	const rows = collectEdgeDynamicFindings(makeSession([cycleWithRoute()]));
	assert.equal(filterEdgeDynamicFindings(rows, { severity: 'high' }).length, 1);
	assert.equal(filterEdgeDynamicFindings(rows, { severity: 'low' }).length, 0);
	assert.equal(filterEdgeDynamicFindings(rows, { category: 'animation' }).length, 1);
	assert.equal(filterEdgeDynamicFindings(rows, { animationType: 'css-transition' }).length, 1);
	assert.equal(filterEdgeDynamicFindings(rows, { animationType: 'waapi' }).length, 0);
	assert.equal(filterEdgeDynamicFindings(rows, { status: 'open' }).length, 1);
	assert.equal(filterEdgeDynamicFindings(rows, { pageUrl: 'accordion' }).length, 1);
	assert.equal(filterEdgeDynamicFindings(rows, { pageUrl: 'skeleton' }).length, 0);
	assert.equal(filterEdgeDynamicFindings(rows, { testStatus: 'completed' }).length, 1);
	assert.equal(filterEdgeDynamicFindings(rows, { browser: 'Edge' }).length, 1);
	assert.equal(filterEdgeDynamicFindings(rows, { search: 'never-appeared' }).length, 1);
});

test('findings: facet choices only surface real values', () => {
	const rows = collectEdgeDynamicFindings(makeSession([cycleWithRoute()]));
	const choices = edgeDynamicFacetChoices(rows);
	assert.deepEqual(choices.severity, ['high']);
	assert.deepEqual(choices.category, ['animation']);
	assert.deepEqual(choices.animationType, ['css-transition']);
	assert.deepEqual(choices.browser, ['Microsoft Edge']);
	assert.deepEqual(choices.domChangeType, []); // no DOM change data → no facet
	assert.deepEqual(choices.wcagImpact, []); // no WCAG data → no facet
});

test('findings: state comparison renders only with real state pairs', () => {
	assert.equal(hasStateComparison({}), false);
	assert.equal(hasStateComparison({ prevState: null, currState: null }), false);
	assert.equal(hasStateComparison({ prevState: { visible: true }, currState: { visible: false } }), true);
	assert.equal(hasStateComparison({ domEvidence: { tagName: 'button', visible: true } }), true);
});

test('findings: empty cycles produce no rows', () => {
	assert.deepEqual(collectEdgeDynamicFindings({}), []);
	assert.deepEqual(collectEdgeDynamicFindings(makeSession([])), []);
});
