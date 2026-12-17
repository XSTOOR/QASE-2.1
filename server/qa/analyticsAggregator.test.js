import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	buildTrendModel,
	browserTrends,
	defectRate,
	runTrends,
	unifiedRunStatus
} from './analyticsAggregator.js';
import { toExecutionStatus } from './executionStatus.js';

const DAY = 86_400_000;

test('unifiedRunStatus maps run lifecycle words through the shared legacy map', () => {
	assert.equal(unifiedRunStatus({ status: 'running' }), 'In Progress');
	assert.equal(unifiedRunStatus({ status: 'paused' }), 'In Progress');
	assert.equal(unifiedRunStatus({ status: 'completed' }), 'Passed');
	assert.equal(unifiedRunStatus({ status: 'failed' }), 'Failed');
	assert.equal(unifiedRunStatus({ status: 'error' }), 'Failed');
	assert.equal(unifiedRunStatus({ status: 'blocked' }), 'Blocked');
	assert.equal(unifiedRunStatus({ status: 'cancelled' }), 'Skipped');
	assert.equal(unifiedRunStatus({ status: 'stopped' }), 'Skipped');
});

test('run lifecycle words are resolvable by toExecutionStatus (single source of truth)', () => {
	for (const word of ['running', 'paused', 'completed', 'failed', 'error', 'blocked', 'cancelled', 'stopped']) {
		assert.ok(toExecutionStatus(word), `expected ${word} to map`);
	}
});

test('unifiedRunStatus returns null for unknown/absent status', () => {
	assert.equal(unifiedRunStatus(null), null);
	assert.equal(unifiedRunStatus({}), null);
	assert.equal(unifiedRunStatus({ status: '  ' }), null);
	assert.equal(unifiedRunStatus({ status: 'utterly-unknown-word' }), null);
});

test('runTrends buckets by day, omits empty days, keeps engine and finding counts', () => {
	const now = Date.now();
	const runs = [
		{ status: 'completed', engine: 'chromium', findingCount: 2, criticalCount: 1, updatedAt: now },
		{ status: 'failed', engine: 'edge', findingCount: 0, criticalCount: 0, updatedAt: now - 5000 },
		{ status: 'running', engine: 'firefox', findingCount: 1, criticalCount: 0, updatedAt: now - DAY }
	];
	const { days, trend } = runTrends(runs, { days: 14 });
	assert.equal(days, 14);
	assert.equal(trend.length, 2); // two distinct days, empty days omitted
	const today = trend[trend.length - 1];
	assert.equal(today.total, 2);
	assert.equal(today.byStatus.Passed, 1);
	assert.equal(today.byStatus.Failed, 1);
	assert.equal(today.findings, 2);
	assert.equal(today.criticalFindings, 1);
	const yesterday = trend[0];
	assert.equal(yesterday.byStatus['In Progress'], 1);
	assert.equal(yesterday.byEngine.firefox, 1);
});

test('runTrends clamps days and filters outside the window', () => {
	const now = Date.now();
	const old = { status: 'completed', engine: 'chromium', updatedAt: now - 40 * DAY };
	const fresh = { status: 'completed', engine: 'chromium', updatedAt: now };
	assert.equal(runTrends([old, fresh], { days: 100 }).trend.length, 2); // 100 → clamped 90
	const { days, trend } = runTrends([old, fresh], { days: 14 });
	assert.equal(days, 14);
	assert.equal(trend.length, 1); // the 40-day-old run excluded
});

test('runTrends tolerates empty and junk input', () => {
	assert.deepEqual(runTrends([], {}).trend, []);
	assert.deepEqual(runTrends(null).trend, []);
	assert.deepEqual(runTrends([null, {}, { status: 5 }]).trend, []);
});

test('browserTrends groups per engine per day', () => {
	const now = Date.now();
	const runs = [
		{ engine: 'edge', updatedAt: now },
		{ engine: 'edge', updatedAt: now },
		{ engine: 'chromium', updatedAt: now - DAY }
	];
	const browsers = browserTrends(runs, { days: 14 });
	assert.equal(browsers.edge.length, 1);
	assert.equal(browsers.edge[0].total, 2);
	assert.equal(browsers.chromium.length, 1);
	assert.equal(browsers.chromium[0].total, 1);
});

test('defectRate is honest: null with no completed runs, fraction otherwise', () => {
	assert.equal(defectRate([]), null);
	assert.equal(defectRate([{ status: 'running', findingCount: 3 }]), null);
	assert.equal(defectRate([
		{ status: 'completed', findingCount: 0 },
		{ status: 'completed', findingCount: 2 }
	]), 0.5);
	assert.equal(defectRate([{ status: 'completed', findingCount: 0 }]), 0);
});

test('buildTrendModel composes trend, browsers, summary, defect rate', () => {
	const now = Date.now();
	const runs = [
		{ status: 'completed', engine: 'chromium', findingCount: 2, criticalCount: 1, updatedAt: now },
		{ status: 'cancelled', engine: 'edge', findingCount: 0, criticalCount: 0, updatedAt: now },
		{ status: 'completed', engine: 'firefox', findingCount: 0, criticalCount: 0, updatedAt: now }
	];
	const model = buildTrendModel(runs, { days: 14 });
	assert.equal(model.days, 14);
	assert.equal(model.runCount, 3);
	assert.equal(model.trend.length, 1);
	// Skipped is counted explicitly, never folded into Passed.
	assert.equal(model.summary.counts.Passed, 2);
	assert.equal(model.summary.counts.Skipped, 1);
	assert.equal(model.summary.unmapped, 0);
	assert.equal(model.defectRate, 0.5);
	assert.ok(model.generatedAt <= Date.now());
});

test('buildTrendModel sends unknown status words to unmapped, not a guess', () => {
	const model = buildTrendModel([{ status: 'mystery', updatedAt: Date.now() }], { days: 7 });
	assert.equal(model.summary.counts.unmapped, 1);
	assert.equal(model.summary.counts.Passed, 0);
});
