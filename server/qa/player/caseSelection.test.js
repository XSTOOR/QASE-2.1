import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createLocalTestCaseBackend, createTestCaseService } from '../../testCaseService.js';
import { PLAYER_PILOT_CASES, playerPilotCaseInput } from '../../../public/qaPlayerPilotCases.js';
import { selectReviewedCases } from './caseSelection.js';

const record = (definition, n) => ({ ...playerPilotCaseInput(definition), caseNumber: 'TC-' + n, id: String(n),
	environmentIds: ['desktop'], updatedAt: 1 });
const records = PLAYER_PILOT_CASES.map((definition, index) => record(definition, index + 1));
const page = { pageId: 'page-0', viewKey: 'desktop', status: 200, public: true, blocked: false,
	features: ['clear-search', 'filter-back', 'date-range'] };
const inputs = {
	launchPlan: { checks: ['search', 'navigation', 'forms', 'responsive'], views: [{ key: 'desktop' }] },
	session: { environmentId: 'desktop', hybrid: {} },
	observations: [page], cases: { list: async () => records }
};

test('required selections survive duplicate records and missing or invalid candidates', async () => {
	const chosen = record(PLAYER_PILOT_CASES[0], 99);
	const session = { ...inputs.session, testCaseId: chosen.caseNumber, testCaseSnapshot: chosen };
	const selection = await selectReviewedCases({ ...inputs, session, cases: { list: async () => [
		...records, chosen, record(PLAYER_PILOT_CASES[2], 12), record(PLAYER_PILOT_CASES[2], 99 + 1)
	] } });
	assert.deepEqual(selection.requiredChecks, inputs.launchPlan.checks);
	assert.equal(selection.requiredBinding.caseNumber, chosen.caseNumber);
	assert.deepEqual(selection.candidates.map(item => item.pilotId), ['USER-006', 'USER-020']);
	const stale = await selectReviewedCases({ ...inputs, session, cases: { list: async () => [{ ...chosen, updatedAt: 2 }] } });
	assert.equal(stale.requiredCase, chosen.caseNumber);
	assert.equal(stale.requiredBinding, undefined);
	assert.deepEqual(stale.candidates, []);
});

test('scope and page evidence gate each candidate independently', async () => {
	const run = (checks, observations) => selectReviewedCases({ ...inputs, observations, launchPlan: { ...inputs.launchPlan, checks } });
	assert.deepEqual((await run(['navigation'], [page])).candidates, []);
	assert.deepEqual((await run(['search'], [page])).candidates.map(item => item.pilotId), ['USER-005', 'USER-020']);
	const late = await run(['search', 'navigation'], [
		{ ...page, features: ['clear-search'] }, { ...page, pageId: 'page-1', features: ['filter-back'] },
		{ ...page, pageId: 'page-2', features: ['clear-search', 'date-range'] }
	]);
	assert.deepEqual(late.candidates.map(item => item.pageId), ['page-0', 'page-1', 'page-2']);
	for (const patch of [{ blocked: true }, { public: false }, { status: 403 }, { viewKey: 'other' }, { features: [] }]) {
		assert.deepEqual((await run(['search'], [{ ...page, ...patch }])).candidates, []);
	}
});

test('reject unreviewed, changed, unavailable and unsupported cases even when returned by a store', async () => {
	const patches = [{ deleted: true }, { reviewStatus: 'draft' }, { reviewStatus: 'rejected' },
		{ generation: { stale: true } }, { environmentIds: ['mobile'] }, { environmentIds: [] },
		{ expected: 'different' }, { steps: [...records[0].steps].reverse() }, { tags: ['unsupported'] }];
	const selection = await selectReviewedCases({ ...inputs, cases: { list: async () => patches.map(patch => ({ ...records[0], ...patch })) } });
	assert.deepEqual(selection.candidates, []);
	for (const hybrid of [{ allowWrites: true }, { signedIn: true }, { loginWall: true }]) {
		assert.equal((await selectReviewedCases({ ...inputs, session: { ...inputs.session, hybrid } })).status, 'outside_pilot');
	}
	assert.equal((await selectReviewedCases({ ...inputs, stopped: () => true })).status, 'stopped');
});

test('local tag lookup reflects additions, edits, review changes and removals', async t => {
	const dir = await mkdtemp(path.join(tmpdir(), 'qa-tag-index-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const service = createTestCaseService(createLocalTestCaseBackend({ stateDir: dir }));
	const lookup = () => service.list({ anyTags: ['one', 'two'], reviewStatus: 'approved' });
	assert.deepEqual(await lookup(), []);
	const saved = await service.create({ title: 'catalog', tags: ['one', 'two'] });
	assert.equal((await lookup()).length, 1);
	await service.update(saved.caseNumber, { tags: ['other'] });
	assert.deepEqual(await lookup(), []);
	await service.update(saved.caseNumber, { tags: ['one'] });
	assert.equal((await lookup()).length, 1);
	await service.remove(saved.caseNumber);
	assert.deepEqual(await lookup(), []);
});
