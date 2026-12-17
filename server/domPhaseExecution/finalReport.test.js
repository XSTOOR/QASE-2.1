import test from 'node:test';
import assert from 'node:assert/strict';
import { buildFinalReport } from './finalReport.js';
import { PHASE_CATALOG } from './phaseCatalog.js';

function fakeRows(overrides = {}) {
	return PHASE_CATALOG.phases.map(phase => {
		const seed = phase.seedStatus;
		const row = {
			phaseNumber: phase.phaseNumber,
			phaseName: phase.phaseName,
			dependencies: phase.dependencies,
			implementationStatus: seed.implementation,
			integrationStatus: seed.integration,
			testingStatus: seed.testing,
			primaryStatus: phase.phaseNumber === 1 ? 'Completed' : 'Not Started',
			retryCount: 0,
			lastError: null,
			lastSuccessfulValidation: null,
			executionHistory: [],
			filesChanged: [],
			evidence: [],
			knownIssues: [],
			...overrides[phase.phaseNumber],
		};
		return row;
	});
}

function makeExecutions(recordsByPhase) {
	return {
		async listExecutions(phaseNumber) { return (recordsByPhase[phaseNumber] ?? []).map(r => ({ ...r })); },
	};
}

test('final report has all eight §13 sections derived from real state', async () => {
	const state = { listPhases: async () => fakeRows() };
	const executions = makeExecutions({
		1: [{
			executionId: 'a0000000-0000-4000-8000-000000000001', phaseNumber: 1, requestedAction: 'execute',
			status: 'Completed', requestedBy: 'dev@example', startedAt: '2026-12-07T10:00:00Z', endedAt: '2026-12-07T10:00:02Z',
			durationMs: 2000, previousExecutionId: null, error: null,
			tests: { summary: { tests: 3, pass: 3, fail: 0, skipped: 0 } },
		}],
	});
	const generate = buildFinalReport({ state, executions, catalog: PHASE_CATALOG, environmentOptions: { env: {}, platform: 'linux', fileResolver: () => ({ present: true }) } });
	const report = await generate();
	const keys = Object.keys(report.sections);
	assert.deepEqual(keys, ['executionSummary', 'implementationSummary', 'codeChangeSummary', 'dependencySummary', 'testingSummary', 'evidenceSummary', 'outstandingIssues', 'nextRecommendedAction']);
	assert.equal(report.reportType, 'dom-phase-execution-final');
	assert.equal(report.sections.executionSummary.totalExecutions, 1);
	assert.equal(report.sections.executionSummary.byStatus.Completed, 1);
	assert.equal(report.sections.executionSummary.records[0].executionId.slice(0, 8), 'a0000000');
});

test('unexecuted phases report zero counts and an honest note — never passes', async () => {
	const state = { listPhases: async () => fakeRows() };
	const executions = makeExecutions({});
	const generate = buildFinalReport({ state, executions, catalog: PHASE_CATALOG, environmentOptions: { env: {}, platform: 'linux', fileResolver: () => ({ present: true }) } });
	const report = await generate();
	const testing = report.sections.testingSummary;
	assert.equal(testing['2'].tests, 0);
	assert.equal(testing['2'].pass, 0);
	assert.match(testing['2'].note, /Not executed/);
	assert.match(testing['2'].note, /none are reported as passed/);
	// Executed phase aggregates real counts.
	assert.equal(testing['1'].tests, 0); // no executions either in this harness — also honest
});

test('code-change summary: controller executions never write source', async () => {
	const state = { listPhases: async () => fakeRows({ 2: { filesChanged: ['server/safari/webDriverManager.js'] } }) };
	const executions = makeExecutions({});
	const generate = buildFinalReport({ state, executions, catalog: PHASE_CATALOG, environmentOptions: { env: {}, platform: 'linux', fileResolver: () => ({ present: true }) } });
	const report = await generate();
	const p2 = report.sections.codeChangeSummary.find(entry => entry.phaseNumber === 2);
	assert.equal(p2.filesChangedByControllerExecutions, 0);
	assert.equal(p2.filesChangedRecorded, 1);
	assert.match(p2.note, /never write application source/);
});

test('evidence summary distinguishes stored artifacts from honest absences', async () => {
	const state = { listPhases: async () => fakeRows({
		1: { evidence: [
			{ executionId: 'e1', artifactId: 'ART-00000001', fileName: 'phase1.txt' },
			{ executionId: 'e2', stored: false, reason: 'No evidence store is configured — real test output retained in the execution record only.' },
		] },
	}) };
	const executions = makeExecutions({});
	const generate = buildFinalReport({ state, executions, catalog: PHASE_CATALOG, environmentOptions: { env: {}, platform: 'linux', fileResolver: () => ({ present: true }) } });
	const report = await generate();
	const p1 = report.sections.evidenceSummary.find(entry => entry.phaseNumber === 1);
	assert.equal(p1.stored, 1);
	assert.equal(p1.honestAbsences.length, 1);
	assert.match(p1.honestAbsences[0].reason, /No evidence store/);
	// Phases with no evidence record say so honestly.
	const p2 = report.sections.evidenceSummary.find(entry => entry.phaseNumber === 2);
	assert.equal(p2.stored, 0);
	assert.match(p2.note, /No evidence recorded/);
});

test('outstanding issues aggregate knownIssues and lastError without duplication', async () => {
	const state = { listPhases: async () => fakeRows({
		3: {
			primaryStatus: 'Blocked',
			lastError: 'Phase 3 is Blocked. Dependency Incomplete: phase 2.',
			knownIssues: [{ description: 'Blocked: Environment Unavailable — remote macOS WebDriver endpoint required.', severity: 'high', status: 'open' }],
		},
	}) };
	const executions = makeExecutions({});
	const generate = buildFinalReport({ state, executions, catalog: PHASE_CATALOG, environmentOptions: { env: {}, platform: 'linux', fileResolver: () => ({ present: true }) } });
	const report = await generate();
	const issues = report.sections.outstandingIssues.filter(issue => issue.phaseNumber === 3);
	assert.equal(issues.length, 2); // knownIssue + lastError
	assert.match(issues[0].description, /Blocked: Environment Unavailable/);
	assert.match(issues[1].description, /lastError:/);
});

test('next recommended action is a recommendation only — autoExecute false', async () => {
	const state = { listPhases: async () => fakeRows() };
	const executions = makeExecutions({});
	const generate = buildFinalReport({ state, executions, catalog: PHASE_CATALOG, environmentOptions: { env: { QASE_SAFARI_WEBDRIVER_URL: 'http://mac:4444' }, platform: 'linux', fileResolver: () => ({ present: true }) } });
	const report = await generate();
	const recommendation = report.sections.nextRecommendedAction;
	assert.equal(recommendation.autoExecute, false);
	assert.match(recommendation.note, /explicit human authorization/);
	// With the endpoint configured, phase 2's deps are satisfied → recommended.
	assert.equal(recommendation.recommendedPhase, 2);
	// Without the endpoint: blocked → recommendation names the blocker.
	const generate2 = buildFinalReport({ state, executions, catalog: PHASE_CATALOG, environmentOptions: { env: {}, platform: 'linux', fileResolver: () => ({ present: true }) } });
	const report2 = await generate2();
	assert.equal(report2.sections.nextRecommendedAction.recommendedPhase, 2);
	assert.match(report2.sections.nextRecommendedAction.reason, /Blocked|Unavailable|Incomplete/);
});

test('dependency summary carries computed statuses and the environment probe', async () => {
	const state = { listPhases: async () => fakeRows() };
	const executions = makeExecutions({});
	const generate = buildFinalReport({ state, executions, catalog: PHASE_CATALOG, environmentOptions: { env: {}, platform: 'linux', fileResolver: () => ({ present: true }) } });
	const report = await generate();
	const p2 = report.sections.dependencySummary.find(entry => entry.phaseNumber === 2);
	assert.equal(p2.overallDependencyStatus, 'Environment Unavailable');
	assert.equal(p2.dependencies[0].phaseNumber, 1);
	assert.ok(['Satisfied', 'Dependency Satisfied'].includes(p2.dependencies[0].dependencyStatus));
	assert.equal(p2.environment.available, false);
});

test('testing summary aggregates REAL counts from records with non-zero tests (regression: tests must flow through)', async () => {
	const state = { listPhases: async () => fakeRows() };
	const executions = makeExecutions({
		2: [
			{ executionId: 'b0000000-0000-4000-8000-000000000001', phaseNumber: 2, requestedAction: 'execute', status: 'Completed', requestedBy: 'dev', startedAt: '2026-12-07T11:00:00Z', endedAt: '2026-12-07T11:00:05Z', durationMs: 5000, previousExecutionId: null, error: null, tests: { summary: { tests: 12, pass: 10, fail: 2, skipped: 0 } } },
			{ executionId: 'b0000000-0000-4000-8000-000000000002', phaseNumber: 2, requestedAction: 'retry', status: 'Completed', requestedBy: 'dev', startedAt: '2026-12-07T12:00:00Z', endedAt: '2026-12-07T12:00:04Z', durationMs: 4000, previousExecutionId: 'b0000000-0000-4000-8000-000000000001', error: null, tests: { summary: { tests: 12, pass: 12, fail: 0, skipped: 0 } } },
		],
	});
	const generate = buildFinalReport({ state, executions, catalog: PHASE_CATALOG, environmentOptions: { env: {}, platform: 'linux', fileResolver: () => ({ present: true }) } });
	const report = await generate();
	const testing = report.sections.testingSummary['2'];
	// Real aggregation across both records — never zeros.
	assert.equal(testing.executions, 2);
	assert.equal(testing.tests, 24);
	assert.equal(testing.pass, 22);
	assert.equal(testing.fail, 2);
	assert.equal(testing.suitesRun, 2);
	// Honest per-execution note from a no-suites record flows through too.
	const executions2 = makeExecutions({
		1: [{ executionId: 'c0000000-0000-4000-8000-000000000001', phaseNumber: 1, requestedAction: 'execute', status: 'Completed', requestedBy: 'dev', startedAt: '2026-12-07T13:00:00Z', endedAt: '2026-12-07T13:00:01Z', durationMs: 1000, previousExecutionId: null, error: null, tests: { tests: 0, pass: 0, fail: 0, skipped: 0, note: 'No test suites are defined for this phase.' } }],
	});
	const generate2 = buildFinalReport({ state, executions: executions2, catalog: PHASE_CATALOG, environmentOptions: { env: {}, platform: 'linux', fileResolver: () => ({ present: true }) } });
	const report2 = await generate2();
	const testing1 = report2.sections.testingSummary['1'];
	assert.equal(testing1.executions, 1);
	assert.equal(testing1.tests, 0);
	assert.equal(testing1.executionsDetail.length, 0, 'record with a tests object must not be flagged as no-summary');
});

test('constructor rejects missing seams', () => {
	assert.throws(() => buildFinalReport({ state: null, executions: {}, catalog: PHASE_CATALOG }), /phase state/);
	assert.throws(() => buildFinalReport({ state: { listPhases: () => {} }, executions: null, catalog: PHASE_CATALOG }), /execution log/);
	assert.throws(() => buildFinalReport({ state: { listPhases: () => {} }, executions: { listExecutions: () => {} }, catalog: null }), /catalog/);
});
