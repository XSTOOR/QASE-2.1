import assert from 'node:assert/strict';
import test from 'node:test';
import { PLAYER_PILOT_CASES, playerPilotCaseInput } from '../../../public/qaPlayerPilotCases.js';
import { pilotCaseFor, runPilotCase } from './pilotCases.js';

const record = { id: 'sample', caseNumber: 'TC-0010', updatedAt: 42, environmentIds: [],
	...playerPilotCaseInput(PLAYER_PILOT_CASES[0]) };

test('only a matching approved definition binds to the ordered runner', () => {
	assert.equal(pilotCaseFor({ ...record, tags: [] }), undefined);
	const { result } = pilotCaseFor(record);
	assert.equal(result.pilotId, 'USER-005');
	assert.equal(result.definitionRevision, 1);
	assert.equal(result.steps.length, 3);
	assert.notEqual(result.recordRevision, pilotCaseFor({ ...record, updatedAt: 43 }).result.recordRevision);
	for (const patch of [
		{ reviewStatus: 'draft' }, { reviewStatus: 'rejected' }, { deleted: true },
		{ steps: [...record.steps].reverse() }, { expected: 'A different expectation' },
		{ tags: [...record.tags, 'qa-player-pilot:user-006'] }, { generation: {} }
	]) assert.equal(pilotCaseFor({ ...record, ...patch }).result.state, 'unsupported');
});

test('scope, authorization, stale case and expiry stop before opening a page', async () => {
	for (const overrides of [
		{ launchPlan: { checks: ['navigation'] } },
		{ session: { hybrid: { allowWrites: true } } },
		{ session: { hybrid: {}, qaAuth: { authorized: true } } },
		{ runStore: { testCases: () => ({ get: async () => ({ ...record, updatedAt: 43 }) }) } },
		{ deadline: 0 }
	]) {
		let opens = 0;
		const result = await runPilotCase({
			pilot: pilotCaseFor(record), launchPlan: { checks: ['search'] }, session: { hybrid: {} },
			runStore: { testCases: () => ({ get: async () => record }) },
			stopped: () => false, deadline: Date.now() + 5000, target: 'https://example.test/',
			browser: { inScope: () => true, openPage: async () => { opens++; } }, ...overrides
		});
		assert.equal(opens, 0);
		assert.equal(result.state, overrides.deadline === 0 ? 'not_executed' : 'blocked');
		assert.ok(result.steps.every(step => step.state === 'not_executed' && !step.actual));
	}
});
