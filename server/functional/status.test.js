import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STEP_STATUS, SCENARIO_STATUS, aggregateScenarioStatus, isStepStatus, isScenarioStatus, FINDING_CLASS, SEVERITY, PRIORITY } from './status.js';

test('step status taxonomy is frozen and complete', () => {
	assert.equal(STEP_STATUS.PASSED, 'passed');
	assert.equal(STEP_STATUS.FAILED, 'failed');
	assert.equal(STEP_STATUS.BLOCKED, 'blocked');
	assert.equal(STEP_STATUS.SKIPPED, 'skipped');
	assert.equal(STEP_STATUS.INCONCLUSIVE, 'inconclusive');
	assert.ok(Object.isFrozen(STEP_STATUS));
});

test('scenario statuses use the repo space convention', () => {
	assert.equal(SCENARIO_STATUS.PARTIAL, 'partially completed');
	assert.ok(Object.isFrozen(SCENARIO_STATUS));
});

test('aggregate: all passed → completed', () => {
	const { scenarioStatus, counts } = aggregateScenarioStatus(['passed', 'passed']);
	assert.equal(scenarioStatus, 'completed');
	assert.deepEqual(counts, { passed: 2, failed: 0, blocked: 0, skipped: 0, inconclusive: 0 });
});

test('aggregate: any failed → failed', () => {
	assert.equal(aggregateScenarioStatus(['passed', 'failed', 'skipped']).scenarioStatus, 'failed');
});

test('aggregate: blocked-only remainder → blocked', () => {
	assert.equal(aggregateScenarioStatus(['passed', 'blocked']).scenarioStatus, 'blocked');
});

test('aggregate: skips/inconclusive mixed with passes → partially completed', () => {
	assert.equal(aggregateScenarioStatus(['passed', 'skipped']).scenarioStatus, 'partially completed');
	assert.equal(aggregateScenarioStatus(['passed', 'inconclusive']).scenarioStatus, 'partially completed');
});

test('aggregate: empty → blocked (nothing verified)', () => {
	assert.equal(aggregateScenarioStatus([]).scenarioStatus, 'blocked');
});

test('aggregate rejects unknown step status', () => {
	assert.throws(() => aggregateScenarioStatus(['green']), { code: 'FUNCTIONAL_INVALID_STATUS' });
});

test('finding and severity taxonomies present', () => {
	assert.equal(FINDING_CLASS.VERIFIED_DEFECT, 'Verified Functional Defect');
	assert.deepEqual(SEVERITY, ['Critical', 'High', 'Medium', 'Low']);
	assert.equal(isStepStatus('passed'), true);
	assert.equal(isScenarioStatus('partially completed'), true);
	assert.equal(isScenarioStatus('partially-completed'), false);
	assert.deepEqual(PRIORITY, ['urgent', 'high', 'normal', 'low']);
});
