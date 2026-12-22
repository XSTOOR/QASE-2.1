import { test } from 'node:test';
import assert from 'node:assert/strict';
import { overviewData, testedViews } from './runOverview.js';

test('run overview keeps check outcomes separate from verified finding counts', () => {
	const session = {
		status: 'done', report: { verdict: 'pass_with_issues' },
		findings: [{ severity: 'low', scenarioId: 'a' }, { severity: 'medium', scenarioId: 'a' }],
		hybrid: {
			coverage: { pages: 5, interactions: 12, forms: 0 }, views: [{ label: 'Chrome · Desktop' }],
			plan: { scenarios: [
				{ id: 'a', state: 'failed' }, { id: 'b', state: 'passed' },
				{ id: 'c', state: 'inconclusive' }, { id: 'd', state: 'not_executed' }
			] }
		}
	};
	const model = overviewData(session);
	assert.equal(model.total, 2);
	assert.deepEqual([model.checks, model.passed, model.failed, model.other], [4, 1, 1, 2]);
	assert.deepEqual(model.metrics.map(([, , n]) => n), [5, 12, 0, 1]);
});

test('run overview keeps a missing journey visible and distinguishes informational notes', () => {
	const report = { verdict: 'partial', notCovered: ['Privacy policy'], notes: ['Read only'] };
	const run = { status: 'done', report };
	assert.deepEqual(overviewData(run).gaps, ['Privacy policy']);
	report.coverageGaps = false;
	assert.deepEqual(overviewData(run).gaps, []);
	assert.deepEqual(overviewData(run).notes, ['Privacy policy', 'Read only']);
});

test('blocked runs without scenarios have no invented coverage', () => {
	const model = overviewData({ status: 'done', report: { verdict: 'blocked' } });
	assert.equal(model.checks, 0);
	assert.equal(model.total, 0);
	assert.deepEqual(model.metrics, []);
	assert.equal(model.tone, 'blocked');
});

test('the header only groups screens actually tested with each browser', () => {
	const labels = ['Chrome · Desktop 1440×900', 'Chrome · Tablet 820×1180', 'Firefox · Mobile 390×844'];
	assert.equal(testedViews(labels.map(label => ({ label }))), 'Chrome · Desktop, Tablet / Firefox · Mobile');
});
