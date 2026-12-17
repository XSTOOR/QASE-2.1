/**
 * Prompt A O5 (#23625): consolidated orchestration report + history tests
 * (ORCH-020 actual values, ORCH-021 history, partial failure honesty,
 * unstamped-run null regression).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildOrchestrationReport, renderOrchestrationReportMarkdown, orchestrationHistoryEntry, listOrchestrationHistory } from './orchestrationReport.js';

function stampedSession(overrides = {}) {
	const base = 1700000000000;
	return {
		id: 'run-42',
		projectId: 'proj-7',
		targetUrl: 'https://app.test/login',
		domIntelligence: {
			version: '1.0.0',
			status: 'partially completed',
			executionId: 'domexec-abc123def456',
			startedAt: base,
			completedAt: base + 15000,
			modules: [
				{ id: 'inspection', status: 'completed', startedAt: base, completedAt: base + 800, durationMs: 800, findings: 2, checks: { total: 12, passed: 10, failed: 2 } },
				{ id: 'layout', status: 'failed', startedAt: base + 900, completedAt: base + 2000, durationMs: 1100, findings: 0, reason: 'module timeout after 4000ms' },
				{ id: 'accessibility', status: 'completed', startedAt: base + 900, completedAt: base + 1600, durationMs: 700, findings: 3, checks: { total: 9, passed: 6, failed: 3 } },
				{ id: 'dynamic', status: 'skipped', reason: 'dependency inspection not completed' },
				{ id: 'snapshot', status: 'skipped', reason: 'flag not set (default OFF)' },
			],
			findings: { total: 5, occurrences: 7, duplicatesMerged: 2, bySeverity: { high: 2, medium: 3 } },
			evidence: ['art-1', 'art-2'],
			performance: { totalModuleMs: 2600, perModule: [{ moduleId: 'inspection', durationMs: 800 }, { moduleId: 'layout', durationMs: 1100 }, { moduleId: 'accessibility', durationMs: 700 }] },
		},
		...overrides,
	};
}

test('O5: report shows actual runtime values from the run', () => {
	const report = buildOrchestrationReport(stampedSession());
	assert.ok(report);
	assert.equal(report.executionId, 'domexec-abc123def456');
	assert.equal(report.targetUrl, 'https://app.test/login');
	assert.equal(report.overallStatus, 'Partially Completed');
	assert.equal(report.moduleCounts.total, 5);
	assert.equal(report.moduleCounts.completed, 2);
	assert.equal(report.moduleCounts.failed, 1);
	assert.equal(report.moduleCounts.skipped, 2);
	assert.equal(report.totalDurationMs, 2600, 'from the performance manager — actual');
	const layout = report.modules.find(m => m.moduleId === 'layout');
	assert.equal(layout.status, 'Failed');
	assert.equal(layout.durationMs, 1100);
	assert.match(layout.reason, /module timeout after 4000ms/);
	const inspection = report.modules.find(m => m.moduleId === 'inspection');
	assert.equal(inspection.findings, 2);
	assert.equal(report.findings.total, 5);
	assert.equal(report.findings.duplicatesMerged, 2);
	assert.deepEqual(report.evidenceIds, ['art-1', 'art-2']);
});

test('O5: partial failure reflected honestly (failed + blocked/skipped counts)', () => {
	const report = buildOrchestrationReport(stampedSession());
	assert.equal(report.overallStatus, 'Partially Completed');
	assert.ok(report.dependencyNotes.some(n => n.moduleId === 'dynamic' && /dependency inspection/.test(n.reason)));
	assert.ok(report.warnings.some(w => w.startsWith('layout:')));
});

test('O5: unstamped run (no domIntelligence) returns null — additive-only', () => {
	assert.equal(buildOrchestrationReport({ id: 'legacy-1' }), null);
	assert.equal(buildOrchestrationReport({ id: 'x', domIntelligence: { modules: [] } }), null);
	assert.equal(renderOrchestrationReportMarkdown(null), null);
});

test('O5: markdown rendering contains the real per-module table', () => {
	const report = buildOrchestrationReport(stampedSession());
	const md = renderOrchestrationReportMarkdown(report);
	assert.match(md, /## DOM Orchestration Report/);
	assert.match(md, /domexec-abc123def456/);
	assert.match(md, /\| DOM Inspection \|/);
	assert.match(md, /Partially Completed/);
	assert.match(md, /module timeout after 4000ms/);
	assert.match(md, /Dependency \/ skip notes/);
});

test('O5: execution history entry from a session, queryable + sorted', () => {
	const sessions = [
		stampedSession(),
		stampedSession({ id: 'run-older', domIntelligence: { ...stampedSession().domIntelligence, startedAt: 1 } }),
		{ id: 'no-orchestration' },
	];
	const history = listOrchestrationHistory(sessions, { limit: 10 });
	assert.equal(history.length, 2, 'unstamped session excluded');
	assert.equal(history[0].runId, 'run-42', 'sorted newest-first');
	assert.equal(history[0].moduleCounts.completed, 2);
	const entry = orchestrationHistoryEntry(stampedSession());
	assert.equal(entry.executionId, 'domexec-abc123def456');
	assert.equal(entry.evidenceCount, 2);
});

test('O5: history filtered by project', () => {
	const sessions = [stampedSession(), stampedSession({ id: 'other-project', projectId: 'proj-99' })];
	const history = listOrchestrationHistory(sessions, { projectId: 'proj-7' });
	assert.equal(history.length, 1);
	assert.equal(history[0].projectId, 'proj-7');
});

test('O5: null durations stay honest (unavailable, never 0/fabricated)', () => {
	const session = stampedSession();
	session.domIntelligence.performance = null;
	const report = buildOrchestrationReport(session);
	// derived from module durations when performance manager absent
	assert.equal(report.totalDurationMs, 2600);
	const session2 = stampedSession();
	session2.domIntelligence.performance = null;
	for (const m of session2.domIntelligence.modules) delete m.durationMs;
	const report2 = buildOrchestrationReport(session2);
	assert.equal(report2.totalDurationMs, 0);
	for (const m of report2.modules) assert.equal(m.durationMs, null, `${m.moduleId} duration unavailable`);
});
