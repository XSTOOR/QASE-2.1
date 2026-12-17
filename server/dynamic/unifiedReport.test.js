/**
 * Phase 09 Stage 2 (#23931): unified Dynamic Behavior Report consolidation.
 *
 * buildUnifiedDynamicBehaviorReport reads ONLY real cycle reports (the shape
 * runDynamicTests produces, stashed by engine.js as
 * session.domIntelPhaseReports.dynamic). Tests prove:
 *   - null for zero cycles (honest empty, never fabricated)
 *   - the 13 prompt summary stats aggregate across cycles
 *   - findings dedupe by fingerprint with occurrence merge
 *   - overall status is honest (any failed → failed)
 *   - class/severity/lifecycle counts come from real cycle summaries
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildUnifiedDynamicBehaviorReport } from './safDynRunner.js';

function cycle(overrides = {}) {
	return {
		version: '1.0.0',
		runId: 'run-1',
		projectId: 'proj-1',
		pageUrl: 'https://qa.example/start',
		status: 'completed',
		startedAt: '2026-12-09T10:00:00.000Z',
		completedAt: '2026-12-09T10:00:05.000Z',
		summary: {
			events: 6, mutations: 12, lifecycleEvents: 2, animationEvents: 4,
			spNavigations: 1, componentsDetected: 3, renderingObservations: 2,
			stuckStates: 1, findings: 2, droppedRecords: 0,
			classCounts: { 'Expected Dynamic Change': 3, 'Stuck Loading Indicator': 1 },
			findingLifecycleCounts: { Detected: 2, 'Verified Defect': 1 },
		},
		findings: [
			{ fingerprint: 'fp-1', title: 'Loading indicator stuck', severity: 'High', occurrences: 1 },
			{ fingerprint: 'fp-2', title: 'Animation never started', severity: 'Medium', occurrences: 1 },
		],
		...overrides,
	};
}

const SESSION = {
	id: 'sess-1',
	projectId: 'proj-1',
	targetUrl: 'https://qa.example/start',
	runtimeFacts: { browser: 'chromium', browserVersion: '156.0', engine: 'chromium', viewport: '1280x720' },
};

test('buildUnifiedDynamicBehaviorReport: no cycles → null (honest empty state)', () => {
	assert.equal(buildUnifiedDynamicBehaviorReport({ cycles: [] }), null);
	assert.equal(buildUnifiedDynamicBehaviorReport({ cycles: [null, undefined] }), null);
	assert.equal(buildUnifiedDynamicBehaviorReport({}), null);
});

test('summary stats aggregate across real cycles (13 prompt stats)', () => {
	const report = buildUnifiedDynamicBehaviorReport({ cycles: [cycle(), cycle({ summary: { events: 4, mutations: 8, findings: 1 }, findings: [{ fingerprint: 'fp-3', title: 'Lazy content missing', severity: 'Low' }] })], session: SESSION });
	assert.ok(report);
	assert.equal(report.title, 'Dynamic Behavior Report');
	assert.equal(report.cycles, 2);
	assert.equal(report.summary.totalDomChanges, 20); // 12 + 8
	assert.equal(report.summary.totalEvents, 10); // 6 + 4
	assert.equal(report.summary.loadingFailures, 1); // stuckStates only in cycle 1
	assert.equal(report.summary.findings, 3); // 2 + 1
	assert.equal(report.overallStatus, 'completed');
	assert.equal(report.runId, 'sess-1');
	assert.equal(report.runtimeFacts.browser, 'chromium');
});

test('findings dedupe by fingerprint; occurrences merge; severity counts honest', () => {
	const report = buildUnifiedDynamicBehaviorReport({
		cycles: [cycle(), cycle()],
		session: SESSION,
	});
	assert.equal(report.findings.length, 2, 'fp-1/fp-2 deduped across cycles');
	const fp1 = report.findings.find(f => f.fingerprint === 'fp-1');
	assert.equal(fp1.occurrences, 2, 'occurrence merged across the two cycles');
	assert.equal(report.severityCounts.High, 1);
	assert.equal(report.severityCounts.Medium, 1);
	assert.ok(!report.severityCounts.Critical);
});

test('overall status is honest: any failed cycle → failed; partial → partially completed', () => {
	const failed = buildUnifiedDynamicBehaviorReport({ cycles: [cycle(), cycle({ status: 'failed', summary: {} })], session: SESSION });
	assert.equal(failed.overallStatus, 'failed');
	const partial = buildUnifiedDynamicBehaviorReport({ cycles: [cycle(), cycle({ status: 'partially completed' })], session: SESSION });
	assert.equal(partial.overallStatus, 'partially completed');
});

test('class + lifecycle counts sum from cycle summaries; layout capability latest-wins', () => {
	const report = buildUnifiedDynamicBehaviorReport({
		cycles: [
			cycle({ summary: { classCounts: { 'Expected Dynamic Change': 3, 'Stuck Loading Indicator': 1 }, findingLifecycleCounts: { Detected: 2 }, layoutShiftCapability: 'not-supported', layoutStability: { samples: 8 } } }),
			cycle({ summary: { classCounts: { 'Animation Defect': 2 }, layoutShiftCapability: 'layout-instability-api', layoutStability: { samples: 5 } } }),
		],
		session: SESSION,
	});
	assert.equal(report.classCounts['Expected Dynamic Change'], 3);
	assert.equal(report.classCounts['Stuck Loading Indicator'], 1);
	assert.equal(report.classCounts['Animation Defect'], 2);
	assert.deepEqual(report.findingLifecycleCounts, { Detected: 2 });
	assert.equal(report.layout.shiftCapability, 'layout-instability-api');
	assert.equal(report.layout.stability.samples, 5);
});

test('cycles_ projection keeps bounded per-cycle facts (status/urls/summary only)', () => {
	const report = buildUnifiedDynamicBehaviorReport({ cycles: [cycle()], session: SESSION });
	assert.equal(report.cycles_.length, 1);
	const entry = report.cycles_[0];
	assert.equal(entry.status, 'completed');
	assert.equal(entry.pageUrl, 'https://qa.example/start');
	assert.ok(entry.summary);
	assert.equal(entry.findings, undefined, 'full findings live at the top level, not per-cycle projection');
});
