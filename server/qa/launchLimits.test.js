import test from 'node:test';
import assert from 'node:assert/strict';
import { qaLaunchLimits } from './launchLimits.js';
import { qaModelSettings } from './models.js';

test('a short demo cannot change the following standard run or exceed server policy', () => {
	const env = { QASE_API_KEY: 'test' };
	const models = qaModelSettings(env, {});
	assert.deepEqual(qaLaunchLimits(env, models, 'demo'), { pages: 3, scenarios: 6, journeys: 1, minutes: 7, reasonerCalls: 8, jevCalls: 3 });
	assert.deepEqual(qaLaunchLimits(env, models), { pages: 12, scenarios: 80, journeys: 6, minutes: 25, reasonerCalls: 300, jevCalls: 40 });
	env.QASE_QA_MAX_PAGES = '2';
	env.QASE_QA_REASONER_CALLS = '4';
	env.QASE_QA_JEV = 'false';
	const restricted = qaLaunchLimits(env, qaModelSettings(env, {}), 'demo');
	assert.equal(restricted.pages, 2);
	assert.equal(restricted.reasonerCalls, 4);
	assert.equal(restricted.jevCalls, 0);
});
