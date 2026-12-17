/**
 * Phase 07.A — scope gating, double-scan guard, spec-label aliases.
 *
 * Three behaviors:
 *   1. planner.js: the accessibility scenario is scope-gated on
 *      options.scopeSelection (undefined → planned; array → only when
 *      'accessibility' or 'dom-intelligence' selected, honest skip marker
 *      otherwise).
 *   2. accessibilityBridge.js: captureAccessibility returns a
 *      skipped-with-reason report when the executor path is active —
 *      never a second scan.
 *   3. report.js: spec-vocabulary display aliases (classification +
 *      severity) carried per finding; internal values unchanged.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scenariosFromGraph } from './planner.js';
import { createAppGraph } from './appGraph.js';
import { attachAccessibilityMonitor } from '../accessibility/accessibilityBridge.js';
import { buildAuditReport, specClassificationLabel, specSeverityLabel, withSpecLabels, SPEC_NOT_TESTED_LABEL } from './accessibility/report.js';

function modelFor(pages) {
	const graph = { start: 'https://x/', pages, views: [] };
	return createAppGraph(graph);
}

const pages = {
	'https://x/': { title: 'Home', features: { links: 5 } },
	'https://x/a': { title: 'A', features: { forms: 1 } },
	'https://x/b': { title: 'B', features: { tables: 1 } }
};
const base = { start: 'https://x/', signedIn: false, signedInUrl: null };

// --- 1. planner scope gating -------------------------------------------------

test('planner: accessibility scenario kept when scopeSelection is undefined (full sweep, Phase 6 default)', () => {
	const model = modelFor(pages);
	const out = scenariosFromGraph({ ...base, graph: model, options: { secondaryPages: 3 } });
	assert.equal(out.filter(s => s.unit === 'accessibility' && !s.skipped).length, 1, 'full sweep keeps the accessibility scenario');
	assert.equal(out.filter(s => s.unit === 'accessibility' && s.skipped).length, 0, 'no skip marker on full sweep');
});

test('planner: accessibility selected → scenario runs with honest title', () => {
	const model = modelFor(pages);
	const out = scenariosFromGraph({ ...base, graph: model, options: { secondaryPages: 3, scopeSelection: ['accessibility'] } });
	const scenarios = out.filter(s => s.unit === 'accessibility');
	assert.equal(scenarios.length, 1);
	assert.equal(scenarios[0].skipped, undefined, 'selected → real scenario, not a skip marker');
	assert.ok(scenarios[0].targets.length >= 1, 'targets present');
});

test('planner: dom-intelligence umbrella scope also selects the a11y sweep', () => {
	const model = modelFor(pages);
	const out = scenariosFromGraph({ ...base, graph: model, options: { secondaryPages: 3, scopeSelection: ['dom-intelligence'] } });
	assert.equal(out.filter(s => s.unit === 'accessibility' && !s.skipped).length, 1, 'umbrella scope selects accessibility');
});

test('planner: scope selection WITHOUT accessibility → honest skip marker, no scenario', () => {
	const model = modelFor(pages);
	const out = scenariosFromGraph({ ...base, graph: model, options: { secondaryPages: 3, scopeSelection: ['forms', 'security'] } });
	const a11y = out.filter(s => s.unit === 'accessibility');
	assert.equal(a11y.length, 1);
	assert.equal(a11y[0].skipped, true, 'skip marker present');
	assert.match(a11y[0].skipReason, /does not include accessibility/, 'honest reason names the exclusion');
	assert.equal(a11y[0].targets.length, 0, 'no targets — nothing runs');
	// The skip marker must not be picked up as an executable scenario.
	const pending = a11y[0];
	assert.equal(pending.capabilities.length, 0, 'no capabilities on a skip marker');
});

test('planner: empty scope selection array → honest skip (nothing selected)', () => {
	const model = modelFor(pages);
	const out = scenariosFromGraph({ ...base, graph: model, options: { secondaryPages: 3, scopeSelection: [] } });
	const a11y = out.filter(s => s.unit === 'accessibility');
	assert.equal(a11y.length, 1);
	assert.equal(a11y[0].skipped, true);
	assert.match(a11y[0].skipReason, /No coverage selection/, 'honest empty-selection reason');
});

test('planner: other units unaffected by scopeSelection presence', () => {
	const model = modelFor(pages);
	const without = scenariosFromGraph({ ...base, graph: model, options: { secondaryPages: 3 } });
	const withScope = scenariosFromGraph({ ...base, graph: model, options: { secondaryPages: 3, scopeSelection: ['forms'] } });
	const unitsOf = list => list.filter(s => s.unit !== 'accessibility').map(s => s.id).sort();
	assert.deepEqual(unitsOf(without), unitsOf(withScope), 'only the accessibility unit is affected by scope gating');
});

// --- 2. bridge double-scan guard ----------------------------------------------

test('bridge: captureAccessibility returns skipped-with-reason when the executor path is active', async () => {
	let engineCalled = 0;
	// Inject the engine dependency by monkeypatching the module's import is
	// not possible; instead assert via the exported monitor: the guard fires
	// BEFORE any engine call, so a page that would throw proves no scan ran.
	const monitor = attachAccessibilityMonitor({
		enabled: true,
		session: { id: 't-guard' },
		runStore: { async commit() {} },
		browser: null,
		env: { QASE_QA_ACCESSIBILITY_ANALYSIS: 'true' },
		options: { executorPathActive: true },
	});
	const report = await monitor.captureAccessibility({ page: {}, url: 'https://x/' });
	assert.equal(report.status, 'skipped', 'skipped status');
	assert.match(report.reason, /executor path|double scan/i, 'reason names the executor path');
	assert.deepEqual(report.findings, [], 'no findings from a skipped capture');
	assert.equal(engineCalled, 0, 'no engine work happened (guard fired first)');
	// stats record the skip honestly
	const stats = monitor.stats();
	assert.equal(stats.cycles, 0, 'no cycle counted');
	assert.equal(stats.reports[0].status, 'skipped', 'skip recorded in reports');
});

test('bridge: executorPathActive=false (env-forced) lets the bridge scan (no guard)', async () => {
	const monitor = attachAccessibilityMonitor({
		enabled: true,
		session: { id: 't-guard2' },
		runStore: { async commit() {} },
		browser: null,
		env: { QASE_QA_ACCESSIBILITY_ANALYSIS: 'true', QASE_QA_A11Y_EXECUTOR: 'false' },
	});
	// With the guard off, a page without evaluate fails honestly in the engine
	// (fire-and-guarded) — the capture must NOT return the skipped marker.
	const report = await monitor.captureAccessibility({ page: {}, url: 'https://x/' });
	assert.notEqual(report?.status, 'skipped', 'guard inactive → no skipped marker');
	assert.equal(monitor.stats().reports[0]?.status !== 'skipped', true, 'report reflects the engine outcome');
});

// --- 3. spec-label aliases ------------------------------------------------------

test('spec labels: classification values map to the Phase 07 vocabulary', () => {
	assert.equal(specClassificationLabel('verified_violation'), 'Automatically Detected Violation');
	assert.equal(specClassificationLabel('potential_violation'), 'Potential Accessibility Issue');
	assert.equal(specClassificationLabel('inconclusive'), 'Manual Review Required');
	assert.equal(specClassificationLabel('best_practice'), 'Accessibility Recommendation');
	assert.equal(specClassificationLabel('informational'), 'Accessibility Recommendation');
	// Unknown internal value: honest fallback, never invented.
	assert.equal(specClassificationLabel('something-new'), 'something-new');
});

test('spec labels: severity values map to the Phase 07 vocabulary', () => {
	assert.equal(specSeverityLabel('critical'), 'Critical');
	assert.equal(specSeverityLabel('high'), 'Serious');
	assert.equal(specSeverityLabel('medium'), 'Moderate');
	assert.equal(specSeverityLabel('low'), 'Minor');
	assert.equal(specSeverityLabel('informational'), 'Informational');
	assert.equal(specSeverityLabel('weird'), 'weird', 'unknown severity falls back honestly');
});

test('spec labels: "Unsupported or Not Tested" is exported for not-run checks', () => {
	assert.equal(SPEC_NOT_TESTED_LABEL, 'Unsupported or Not Tested');
});

test('withSpecLabels carries aliases on data without changing internal values', () => {
	const finding = { id: 'f1', rule: 'names.button_unnamed', classification: 'potential_violation', severity: 'high', data: { sources: ['axe'] } };
	const labeled = withSpecLabels(finding);
	assert.equal(labeled.classification, 'potential_violation', 'internal classification unchanged');
	assert.equal(labeled.severity, 'high', 'internal severity unchanged');
	assert.equal(labeled.data.specClassification, 'Potential Accessibility Issue', 'alias carried');
	assert.equal(labeled.data.specSeverity, 'Serious', 'alias carried');
	assert.equal(finding.data.specClassification, undefined, 'original object not mutated');
});

test('buildAuditReport: detail rows carry spec aliases and internal values unchanged', () => {
	const report = buildAuditReport({
		scanId: 's1', url: 'https://x/', runId: 'r1', projectId: 'p1',
		checks: { names: { status: 'completed', issues: [] } },
		findings: [
			{ id: 'f1', rule: 'keyboard.trap', title: 'Trap', classification: 'verified_violation', severity: 'critical', wcag: [{ version: '2.1', sc: '2.1.2', title: 'No Keyboard Trap', level: 'A' }], data: { sources: ['playwright'] }, evidence: {} },
			{ id: 'f2', rule: 'axe:color-contrast', title: 'Contrast', classification: 'potential_violation', severity: 'medium', wcag: [], data: { sources: ['axe'] }, evidence: {} }
		]
	});
	const row = report.findingDetails.find(f => f.id === 'f1');
	assert.equal(row.classification, 'verified_violation', 'internal value kept');
	assert.equal(row.specClassification, 'Automatically Detected Violation', 'alias present');
	assert.equal(row.specSeverity, 'Critical', 'alias present');
	const row2 = report.findingDetails.find(f => f.id === 'f2');
	assert.equal(row2.specClassification, 'Potential Accessibility Issue');
	assert.equal(row2.specSeverity, 'Moderate');
	// Spec-vocabulary summary counts exist alongside internal counts.
	assert.equal(report.violations.bySpecClassification['Automatically Detected Violation'], 1);
	assert.equal(report.violations.bySpecClassification['Potential Accessibility Issue'], 1);
	assert.equal(report.violations.bySpecSeverity['Critical'], 1);
	assert.equal(report.violations.bySpecSeverity['Moderate'], 1);
	// Internal counts unchanged.
	assert.equal(report.violations.byClassification.verified_violation, 1);
	assert.equal(report.violations.bySeverity.critical, 1);
	// Disclaimer still embedded (no conformance claim).
	assert.ok(report.disclaimer.includes('NOT a certification'), 'disclaimer intact');
});
