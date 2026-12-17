import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	classifySubExecution,
	compatFindingsToCandidates,
	crossBrowserCapabilitySummary,
} from './safariCompatDefects.js';

test('S4: sub-execution six-way classification never blames the application', () => {
	assert.equal(classifySubExecution({ status: 'failed', reason: 'launch timeout' }).outcome, 'browser_environment_issue');
	assert.equal(classifySubExecution({ status: 'blocked', reason: 'engine not installed' }).outcome, 'browser_environment_issue');
	assert.equal(classifySubExecution({ status: 'skipped' }).outcome, 'inspection_limitation');
	assert.equal(classifySubExecution({ status: 'completed' }).outcome, 'expected_behavior');
	assert.equal(classifySubExecution({}).outcome, 'insufficient_evidence');
});

test('S4: capability summary separates executed/blocked/failed engines', () => {
	const summary = crossBrowserCapabilitySummary({
		crossBrowser: { subExecutions: [
			{ engineId: 'webkit', status: 'completed' },
			{ engineId: 'chromium', status: 'blocked', reason: 'not installed' },
			{ engineId: 'firefox', status: 'failed', reason: 'crash' },
		] },
	});
	assert.deepEqual(summary.engines.executed, ['webkit']);
	assert.deepEqual(summary.engines.blocked, ['chromium']);
	assert.deepEqual(summary.engines.failed, ['firefox']);
	assert.equal(summary.limitations.length, 2);
	assert.equal(summary.limitations[0].outcome, 'browser_environment_issue');
});

test('S4: engine-scoped verified finding absent on another engine becomes a compat candidate', () => {
	const { candidates, observations } = compatFindingsToCandidates([
		{
			id: 'f-scoped', title: 'Menu opens then closes', severity: 'high', engine: 'webkit',
			reviewRouting: { verification: { outcome: 'verified_defect' } },
		},
	], { executedEngines: ['webkit', 'chromium'], blockedEngines: [] });
	assert.equal(candidates.length, 1);
	assert.equal(candidates[0].data.defectKind, 'safari-compatibility');
	assert.deepEqual(candidates[0].data.absentOn, ['chromium']);
});

test('S4: issue on ALL engines is not a compat candidate', () => {
	const { candidates, observations } = compatFindingsToCandidates([
		{ id: 'f-all', title: 'Broken everywhere', severity: 'high', engines: ['webkit', 'chromium'], reviewRouting: { verification: { outcome: 'verified_defect' } } },
	], { executedEngines: ['webkit', 'chromium'] });
	assert.equal(candidates.length, 0);
	assert.match(observations[0].reason, /engine-insensitive/);
});

test('S4: unverified engine-scoped finding stays an observation, never a candidate', () => {
	const { candidates, observations } = compatFindingsToCandidates([
		{ id: 'f-unv', title: 'Maybe', severity: 'low', engine: 'webkit' },
	], { executedEngines: ['webkit', 'chromium'] });
	assert.equal(candidates.length, 0);
	assert.match(observations[0].reason, /Unverified/);
});

test('S4: blocked engines never count as "not seen"', () => {
	const { candidates } = compatFindingsToCandidates([
		{ id: 'f-b', title: 'Scoped', severity: 'high', engine: 'webkit', reviewRouting: { verification: { outcome: 'verified_defect' } } },
	], { executedEngines: ['webkit'], blockedEngines: ['chromium'] });
	assert.equal(candidates.length, 0, 'chromium was blocked — absence is not evidence');
});

test('S4: finding without engine scope is never guessed into compat', () => {
	const { candidates, observations } = compatFindingsToCandidates([
		{ id: 'f-nos', title: 'No scope', severity: 'low', reviewRouting: { verification: { outcome: 'verified_defect' } } },
	], { executedEngines: ['webkit', 'chromium'] });
	assert.equal(candidates.length, 0);
	assert.match(observations[0].reason, /no engine scope/);
});
