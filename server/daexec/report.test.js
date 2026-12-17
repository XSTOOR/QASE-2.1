import test from 'node:test';
import assert from 'node:assert/strict';
import { buildUnifiedExecutionReport } from './report.js';

/** DAE F14 (#24694): consolidated parent report — F3-validated + honest. */

const baseChild = {
	mode: 'qa', runId: 'run-1', status: 'completed',
	engine: 'chromium', device: 'desktop', siteOrigin: 'https://a.test',
	durationMs: 1200
};

const baseExecution = {
	id: 'uexec-123', status: 'passed', modes: ['qa'],
	targets: [{ url: 'https://a.test/', siteOrigin: 'https://a.test', status: 'passed' }],
	children: [baseChild],
	timeline: { kind: 'staged-timeline', version: 1, sites: [] },
	durationMs: 5000,
	createdAt: '2026-12-15T10:00:00.000Z',
	updatedAt: '2026-12-15T10:00:05.000Z',
	options: { browsers: ['chromium'], devices: ['desktop'] }
};

test('report: happy path — F3-validated fields, per-child report links, zero fabricated findings (DAE F14 #24694)', () => {
	const outcome = buildUnifiedExecutionReport(baseExecution);
	assert.ok(outcome.ok, JSON.stringify(outcome.errors));
	const { value } = outcome;
	assert.equal(value.schemaVersion, '1.0.0');
	// F3 contract fields: the shared validator normalizes/passes these.
	assert.equal(value.executionId, 'uexec-123');
	assert.equal(value.mode, 'qa', 'F3 vocabulary has no multi mode — parent coordination record is qa');
	assert.equal(value.status, 'passed');
	assert.equal(value.target, 'https://a.test');
	assert.equal(typeof value.createdAt, 'number');
	assert.deepEqual(value.findings, []);
	assert.equal(value.counts.total, 0, 'counts.total honestly matches the (empty) findings array');
	assert.equal(value.counts.childrenTotal, 1);
	assert.equal(value.counts.childrenCompleted, 1);
	assert.equal(value.counts.childrenFailed, 0);
	// reports[] carry the per-child links (F3 shape: type + link).
	assert.equal(value.reports.length, 1);
	assert.equal(value.reports[0].type, 'child-session');
	assert.equal(value.reports[0].link, '/api/sessions/run-1/report.json');
	assert.equal(value.reports[0].mode, 'qa');
	assert.equal(value.reports[0].engine, 'chromium');
	assert.equal(value.reports[0].device, 'desktop');
	assert.equal(value.reports[0].durationMs, 1200);
	// unified block: the execution-level facts only the parent knows.
	assert.equal(value.unified.sites.length, 1);
	assert.equal(value.unified.sites[0].siteOrigin, 'https://a.test');
	assert.ok(value.unified.timeline);
	assert.equal(value.unified.durationMs, 5000);
	assert.deepEqual(value.unified.options.browsers, ['chromium']);
	assert.deepEqual(value.unified.options.devices, ['desktop']);
	assert.equal(value.coverage.pages, 1);
});

test('report: 8-ladder status mapped into the F3 RUN_STATUSES vocabulary', () => {
	const cases = [['pending', 'not_started'], ['running', 'in_progress'], ['failed', 'failed'], ['blocked', 'blocked'], ['cancelled', 'cancelled'], ['skipped', 'skipped'], ['error', 'error']];
	for (const [parentStatus, f3Status] of cases) {
		const outcome = buildUnifiedExecutionReport({ ...baseExecution, status: parentStatus });
		assert.ok(outcome.ok, parentStatus);
		assert.equal(outcome.value.status, f3Status, `${parentStatus} → ${f3Status}`);
	}
});

test('report: fan-out parent — one report link per combo child (DAE F14 #24694)', () => {
	const child = (engine, device, runId) => ({ ...baseChild, engine, device, runId, siteOrigin: 'https://a.test' });
	const execution = {
		...baseExecution,
		children: [
			child('chromium', 'desktop', 'run-a'),
			child('firefox', 'iphone-15-pro', 'run-b'),
			child('webkit', 'pixel-8', 'run-c')
		],
		consolidatedReport: { budget: { targetMs: 420000, sumAllocatedMs: 420000, overcommitted: false, perChild: [] } }
	};
	const { ok, value } = buildUnifiedExecutionReport(execution);
	assert.ok(ok);
	assert.equal(value.reports.length, 3);
	assert.deepEqual(value.reports.map(r => r.link).sort(), [
		'/api/sessions/run-a/report.json',
		'/api/sessions/run-b/report.json',
		'/api/sessions/run-c/report.json'
	].sort());
	assert.equal(value.counts.childrenTotal, 3);
	assert.equal(value.unified.budget.targetMs, 420000, 'budget block passed through, not recomputed');
});

test('report: child without runId refused — never a fabricated report link (DAE F14 #24694)', () => {
	const execution = { ...baseExecution, children: [{ ...baseChild, runId: undefined }] };
	const outcome = buildUnifiedExecutionReport(execution);
	assert.equal(outcome.ok, false);
	assert.match(outcome.errors[0].path, /runId/);
	assert.match(outcome.errors[0].message, /not executed|missing runId/);
});

test('report: unknown child mode refused honestly (DAE F14 #24694)', () => {
	const execution = { ...baseExecution, children: [{ ...baseChild, mode: 'godmode' }] };
	const outcome = buildUnifiedExecutionReport(execution);
	assert.equal(outcome.ok, false);
	assert.match(outcome.errors[0].path, /mode/);
});

test('report: no executed children → refused, never an empty "passed" export (DAE F14 #24694)', () => {
	const outcome = buildUnifiedExecutionReport({ ...baseExecution, children: [] });
	assert.equal(outcome.ok, false);
	assert.match(outcome.errors[0].message, /no executed children/);
});

test('report: malformed parent shape refused before the F3 validator (DAE F14 #24694)', () => {
	assert.equal(buildUnifiedExecutionReport(null).ok, false);
	assert.equal(buildUnifiedExecutionReport({ ...baseExecution, modes: [] }).ok, false);
	assert.equal(buildUnifiedExecutionReport({ ...baseExecution, targets: [] }).ok, false);
	assert.equal(buildUnifiedExecutionReport({ ...baseExecution, targets: 'https://a.test' }).ok, false);
});

test('report: budget absent → null, optional child fields omitted when missing (DAE F14 #24694)', () => {
	const execution = {
		...baseExecution,
		consolidatedReport: null,
		children: [{ mode: 'qa', runId: 'run-min', status: 'completed', siteOrigin: 'https://a.test' }]
	};
	const { ok, value } = buildUnifiedExecutionReport(execution);
	assert.ok(ok);
	assert.equal(value.unified.budget, null);
	assert.equal(value.reports[0].engine, undefined);
	assert.equal(value.reports[0].device, undefined);
	assert.equal(value.reports[0].durationMs, undefined);
	assert.equal(value.reports[0].error, undefined);
	assert.equal(value.reports[0].continuations, undefined);
});
