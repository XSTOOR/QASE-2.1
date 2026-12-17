/**
 * Tests for edgeConsolidatedReport (PROMPT A · O8, ticket #24977).
 * Spec: .drytis/specs/prompt-a-o8-reporting.md
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildConsolidatedReport, renderConsolidatedReportMarkdown, EDGE_CONSOLIDATED_REPORT_SECTIONS } from './edgeConsolidatedReport.js';

const BASE_CTX = {
	executionId: 'edge-orch-test1',
	runId: 'run-1',
	mode: 'hybrid',
	targetUrl: 'https://example.test/',
	overall: 'Completed',
	overallState: 'Completed',
	startedAt: '2026-12-16T10:00:00Z',
	endedAt: '2026-12-16T10:02:30Z',
	durationMs: 150000,
	registryVersion: '1.0.0',
	registryEnv: { QASE_EDGE_ENABLED: 'true' },
	gates: [{ name: 'QASE_EDGE_ENABLED', enabled: true }],
	registryRows: [
		{ id: 'EDGE-01', name: 'Browser Connection', readiness: 'Ready for Integration', enabled: true, gateName: 'QASE_EDGE_ENABLED' },
		{ id: 'EDGE-02', name: 'DOM Inspection', readiness: 'Ready for Integration', enabled: true, gateName: 'QASE_EDGE_ENABLED' },
		{ id: 'EDGE-07', name: 'Interaction Validation', readiness: 'Partially Implemented', enabled: true, gateName: 'QASE_EDGE_INTERACTION_ENABLED' },
		{ id: 'EDGE-10', name: 'AI Test Generation', readiness: 'Integration Validated', enabled: true, gateName: 'QASE_EDGE_ENABLED' },
		{ id: 'EDGE-11', name: 'Bug Detection', readiness: 'Partially Implemented', enabled: true, gateName: 'QASE_BUG_DETECTION' },
	],
	plan: { requested: ['EDGE-11'], willExecute: ['EDGE-01', 'EDGE-02', 'EDGE-10', 'EDGE-11'], waves: [{ mode: 'serial', moduleIds: ['EDGE-01'] }, { mode: 'concurrent', moduleIds: ['EDGE-02'] }] },
	moduleResults: [
		{ moduleId: 'EDGE-01', status: 'Passed', summary: 'connected', findingsCount: 0, evidenceCount: 1 },
		{ moduleId: 'EDGE-02', status: 'Passed', summary: '132 elements', findingsCount: 2, evidenceCount: 3 },
		{ moduleId: 'EDGE-10', status: 'Passed', summary: 'Generated 5 staged case(s)', findingsCount: 0, evidenceCount: 0, generated: 5, executed: 0 },
		{ moduleId: 'EDGE-11', status: 'Passed', summary: '3 findings, 1 confirmed', findingsCount: 3, confirmed: 1, evidenceCount: 0 },
	],
	correlation: {
		version: '1.0.0',
		groups: [
			{ id: 'CG-1', kind: 'direct', title: 'CSS+visual defect', modules: ['EDGE-02', 'EDGE-05'], findings: ['F1', 'F2'] },
			{ id: 'CG-2', kind: 'probable', title: 'interaction+network', modules: ['EDGE-07', 'EDGE-09'], findings: ['F3'] },
			{ id: 'CG-3', kind: 'direct', title: 'dup', modules: ['EDGE-02'], findings: ['F1'], dedupe: true },
		],
		direct: 2,
		probable: 1,
		preserved: 5,
		summary: '5 findings correlated',
		duplicates: 1,
	},
	aiSummary: { rootCauseHints: [{ hint: 'the button handler throws', confidence: 'probable' }] },
	evidence: [
		{ artifactId: 'ART-aaaa1111', kind: 'screenshot', masked: true },
		{ artifactId: 'ART-missing01', kind: 'screenshot', missing: true },
	],
	bugDetection: { findings: 3, confirmed: 1, drafts: 2 },
	sessionProvenance: { browserName: 'Microsoft Edge', engineId: 'edge' },
};

test('O8-001 full fixture: 22 sections, ordered, titles correct', () => {
	const report = buildConsolidatedReport(BASE_CTX);
	assert.equal(report.sectionCount, 22);
	assert.equal(report.sections.length, 22);
	assert.deepEqual(report.sections.map(s => s.number), Array.from({ length: 22 }, (_, i) => i + 1));
	assert.equal(report.sections[0].title, 'Execution Overview');
	assert.equal(report.sections[13].title, 'AI-Generated Test Cases');
	assert.equal(report.sections[14].title, 'Bug Detection Results');
	assert.equal(report.sections[15].title, 'Root Cause Analysis');
	assert.equal(report.sections[16].title, 'Duplicate Findings');
	assert.equal(report.sections[17].title, 'Screenshot and Evidence References');
	assert.equal(report.sections[18].title, 'Failed and Blocked Modules');
	assert.equal(report.sections[19].title, 'Unsupported Capabilities');
	assert.equal(report.sections[20].title, 'Execution Errors and Warnings');
	assert.equal(report.sections[21].title, 'Final Execution Summary');
});

test('O8-002 metrics: exact counts from actual outcomes', () => {
	const report = buildConsolidatedReport(BASE_CTX);
	const m = report.metrics;
	assert.equal(m.registered, 5);
	assert.equal(m.selected, 1);
	assert.equal(m.executed, 4);
	assert.equal(m.succeeded, 4);
	assert.equal(m.failed, 0);
	assert.equal(m.testsGenerated, 5);
	assert.equal(m.testsExecuted, 0); // generated ≠ executed
	assert.equal(m.evidenceFiles, 4); // 1+3 from modules
	assert.equal(m.duplicateFindings, 1);
});

test('O8-003 generated ≠ executed: staged counts separate, executed 0, note present', () => {
	const report = buildConsolidatedReport(BASE_CTX);
	const s14 = report.sections[13].body;
	assert.equal(s14.generated, 5);
	assert.equal(s14.executed, 0);
	assert.match(s14.staging, /staged-for-review/);
	assert.match(s14.note, /generated ≠ executed|generation never implies execution/);
});

test('O8-004 findings vs confirmed separated (bug detection)', () => {
	const report = buildConsolidatedReport(BASE_CTX);
	const s15 = report.sections[14].body;
	assert.equal(s15.findings, 3);
	assert.equal(s15.confirmed, 1);
	assert.equal(s15.drafts, 2);
	assert.match(s15.optionA, /no automatic bug creation/);
	assert.equal(report.metrics.confirmedDefects, 1);
	assert.equal(report.metrics.suspectedDefects, 2);
});

test('O8-005 evidence: real ART- ids with renderable URLs; missing flagged', () => {
	const report = buildConsolidatedReport(BASE_CTX);
	const s18 = report.sections[17].body;
	assert.equal(s18.artifacts.length, 2);
	assert.equal(s18.artifacts[0].artifactId, 'ART-aaaa1111');
	assert.match(s18.artifacts[0].url, /^\/api\/sessions\/edge-orch-test1\/artifacts\/ART-aaaa1111$/);
	assert.equal(s18.artifacts[1].missing, true);
	assert.match(s18.note, /broken references/);
});

test('O8-006 partial fixture: EDGE-07 fails + EDGE-11 blocked → Partially Completed; section 19 names reasons', () => {
	const ctx = {
		...BASE_CTX,
		overall: 'Completed',
		moduleResults: [
			{ moduleId: 'EDGE-01', status: 'Passed', summary: 'ok' },
			{ moduleId: 'EDGE-02', status: 'Passed', summary: 'ok' },
			{ moduleId: 'EDGE-07', status: 'Failed', summary: 'click timeout', error: 'timeout waiting for selector' },
			{ moduleId: 'EDGE-11', status: 'Blocked', summary: 'blocked by EDGE-07 failure', reason: 'required dependency EDGE-07 failed' },
		],
	};
	const report = buildConsolidatedReport(ctx);
	assert.equal(report.overallStatus, 'Partially Completed');
	const s19 = report.sections[18].body;
	assert.equal(s19.count, 2);
	const failed = s19.modules.find(m => m.moduleId === 'EDGE-07');
	assert.ok(failed, 'EDGE-07 in section 19');
	assert.match(failed.reason, /timeout waiting for selector/);
	const blocked = s19.modules.find(m => m.moduleId === 'EDGE-11');
	assert.match(blocked.reason, /EDGE-07 failed/);
	assert.match(report.sections[21].body.reason, /Partially Completed|rerun/);
});

test('O8-007 never "Completed" when a required module failed', () => {
	const ctx = {
		...BASE_CTX,
		overall: 'Completed',
		moduleResults: [
			{ moduleId: 'EDGE-01', status: 'Passed' },
			{ moduleId: 'EDGE-02', status: 'Failed', error: 'boom' },
		],
	};
	const report = buildConsolidatedReport(ctx);
	assert.notEqual(report.overallStatus, 'Completed');
	assert.equal(report.overallStatus, 'Partially Completed');
});

test('O8-008 all modules failed → Failed (not Partially Completed)', () => {
	const ctx = {
		...BASE_CTX,
		moduleResults: [
			{ moduleId: 'EDGE-01', status: 'Failed', error: 'x' },
			{ moduleId: 'EDGE-02', status: 'Errored', error: 'y' },
		],
	};
	assert.equal(buildConsolidatedReport(ctx).overallStatus, 'Failed');
});

test('O8-009 cancelled execution → honest Cancelled', () => {
	const ctx = { ...BASE_CTX, overall: 'Cancelled', overallState: 'Cancelled', moduleResults: [] };
	const report = buildConsolidatedReport(ctx);
	assert.equal(report.overallStatus, 'Cancelled');
	assert.match(report.sections[21].body.reason, /cancelled by an operator/);
});

test('O8-010 empty execution: Inconclusive (never a fabricated success), honest empty sections', () => {
	const report = buildConsolidatedReport({ executionId: 'e-empty', runId: 'r', overall: 'Completed', overallState: 'Completed', moduleResults: [] });
	assert.equal(report.overallStatus, 'Inconclusive');
	const s14 = report.sections[13].body;
	assert.equal(s14.ran, false);
	assert.match(s14.staging, /not executed/);
	const s15 = report.sections[14].body;
	assert.equal(s15.ran, false);
	assert.equal(s15.findings, 0);
	const s18 = report.sections[17].body;
	assert.equal(s18.count, 0);
	assert.equal(report.metrics.executed, 0);
});

test('O8-011 hard execution failure with no module results → Failed', () => {
	const ctx = { ...BASE_CTX, overall: 'Failed', overallState: 'Failed', error: 'Invalid URL', moduleResults: [] };
	const report = buildConsolidatedReport(ctx);
	assert.equal(report.overallStatus, 'Failed');
	const s21 = report.sections[20].body;
	assert.match(s21.executionError, /Invalid URL/);
});

test('O8-012 unsupported capabilities: Not Supported rows + gated-off registry entries listed', () => {
	const ctx = {
		...BASE_CTX,
		registryRows: [...BASE_CTX.registryRows, { id: 'EDGE-09', name: 'Network Runtime', enabled: false, gateName: 'QASE_NETWORK_RUNTIME_VALIDATION' }],
		moduleResults: [...BASE_CTX.moduleResults, { moduleId: 'EDGE-09', status: 'Not Supported', error: 'gate QASE_NETWORK_RUNTIME_VALIDATION is off' }],
	};
	const report = buildConsolidatedReport(ctx);
	const s20 = report.sections[19].body;
	assert.equal(s20.notSupported.length, 1);
	assert.match(s20.notSupported[0].reason, /gate.*off/);
	assert.equal(s20.gatedOff.length, 1);
	assert.equal(s20.gatedOff[0].gate, 'QASE_NETWORK_RUNTIME_VALIDATION');
	// Not Supported is NOT a hard failure → overall stays non-Failed for the rest
	assert.equal(report.metrics.blocked, 1);
});

test('O8-013 markdown rendering bounded and complete', () => {
	const report = buildConsolidatedReport(BASE_CTX);
	const md = renderConsolidatedReportMarkdown(report);
	assert.match(md, /# Edge Orchestration Report — edge-orch-test1/);
	assert.match(md, /Overall: \*\*Completed\*\*/);
	const headingCount = (md.match(/^## /gm) ?? []).length;
	assert.equal(headingCount, 22);
	assert.match(md, /1\. Execution Overview/);
	assert.match(md, /22\. Final Execution Summary/);
});

test('O8-014 markdown: empty report → empty string (honest)', () => {
	assert.equal(renderConsolidatedReportMarkdown(null), '');
	assert.equal(renderConsolidatedReportMarkdown({}), '');
});

test('O8-015 large module outputs bounded per section (MAX_ROWS), counts exact', () => {
	const many = Array.from({ length: 500 }, (_, i) => ({ moduleId: 'EDGE-02', status: 'Passed', findingsCount: 1, evidenceCount: 0 }));
	const ctx = { ...BASE_CTX, moduleResults: many };
	const report = buildConsolidatedReport(ctx);
	// sections carry bounded module rows; metrics stay exact
	const s6 = report.sections[5].body;
	assert.ok(s6.modules.length <= 50, `section rows bounded (got ${s6.modules.length})`);
	assert.equal(report.metrics.executed, 500);
	// per-module findingsCount still aggregates EXACTLY (bugDetection family excluded)
	assert.equal(report.metrics.findings, 3); // only the bugDetection block counts
});

test('O8-016 probable correlation groups labeled, never root-cause', () => {
	const report = buildConsolidatedReport(BASE_CTX);
	const s16 = report.sections[15].body;
	const probable = s16.correlation.groups.find(g => g.kind === 'probable');
	assert.ok(probable, 'probable group present');
	assert.match(probable.claim, /NOT a root-cause claim/);
	assert.match(s16.note, /never presented as root-cause/);
	assert.ok(Array.isArray(s16.aiRootCauseHints) && s16.aiRootCauseHints.length === 1);
	assert.match(s16.aiRootCauseHints[0].note, /advisory/);
});

test('O8-017 duplicate findings section reflects correlation dedupe count', () => {
	const report = buildConsolidatedReport(BASE_CTX);
	const s17 = report.sections[16].body;
	assert.equal(s17.count, 1);
	assert.equal(s17.groups[0].id, 'CG-3');
	assert.match(s17.note, /originals are always preserved/);
});

test('O8-018 dependency summary reflects the real plan', () => {
	const report = buildConsolidatedReport(BASE_CTX);
	const s5 = report.sections[4].body;
	assert.deepEqual(s5.requested, ['EDGE-11']);
	assert.deepEqual(s5.willExecute, ['EDGE-01', 'EDGE-02', 'EDGE-10', 'EDGE-11']);
	assert.equal(s5.waves.length, 2);
	assert.equal(s5.waves[0].mode, 'serial');
});

test('O8-019 browser connection details carry session provenance when present', () => {
	const report = buildConsolidatedReport(BASE_CTX);
	const s3 = report.sections[2].body;
	assert.equal(s3.session.browserName, 'Microsoft Edge');
	assert.equal(s3.session.engineId, 'edge');
});

test('O8-020 zero-findings full-pass run → honest zeros, not fabricated', () => {
	const ctx = {
		...BASE_CTX,
		moduleResults: [{ moduleId: 'EDGE-01', status: 'Passed', summary: 'ok', findingsCount: 0, evidenceCount: 0 }],
		correlation: null,
		aiSummary: null,
		evidence: [],
		bugDetection: { findings: 0, confirmed: 0, drafts: 0 },
	};
	const report = buildConsolidatedReport(ctx);
	assert.equal(report.overallStatus, 'Completed');
	assert.equal(report.metrics.findings, 0);
	assert.equal(report.sections[17].body.count, 0);
	const s17 = report.sections[16].body;
	assert.equal(s17.count, 0);
	assert.equal(s17.groups.length, 0);
});

test('O8-021 constants: EDGE_CONSOLIDATED_REPORT_SECTIONS = 22', () => {
	assert.equal(EDGE_CONSOLIDATED_REPORT_SECTIONS, 22);
});
