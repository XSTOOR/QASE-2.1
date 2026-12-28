import test from 'node:test';
import assert from 'node:assert/strict';
import { inventory } from '../../../scripts/audit-player-cases.mjs';
import { PLAYER_PILOT_CASES, playerPilotCaseInput } from '../../../public/qaPlayerPilotCases.js';

test('case inventory counts unique reviewed workflows separately from rows and run stamps', () => {
	const cases = PLAYER_PILOT_CASES.map(playerPilotCaseInput);
	const rows = Array.from({ length: 2000 }, (_, i) => ({
		caseNumber: 'TC-' + (i + 1), ...cases[i % cases.length]
	}));
	rows[0].deleted = true;
	rows[1].reviewStatus = 'draft';
	rows[2].generation = { stale: true };
	rows[3].expected = 'Changed expectation';
	rows[4].lastExecution = { runId: 'example' };
	const result = inventory({ total: rows.length, testCases: rows });
	assert.deepEqual(result, inventory(rows));
	assert.deepEqual(result, {
		rows: 2000, deleted: 1, active: 1999, approved: 1998, generated: 1, withLastRunId: 1,
		matchingRecords: 1996, distinctReviewedWorkflows: 3, matchedIds: ['USER-005', 'USER-006', 'USER-020']
	});
});

test('case inventory rejects partial exports, unknown shapes and ambiguous identities', () => {
	const row = { caseNumber: 'TC-1', tags: [] };
	assert.throws(() => inventory({ total: 2, testCases: [row] }), /complete/);
	assert.throws(() => inventory({ cases: [] }), /complete/);
	assert.throws(() => inventory([row, row]), /unique/);
	assert.throws(() => inventory([{}]), /unique/);
	assert.equal(inventory([row]).distinctReviewedWorkflows, 0);
});
