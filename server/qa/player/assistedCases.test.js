import assert from 'node:assert/strict';
import test from 'node:test';
import { PLAYER_PILOT_CASES, playerPilotCaseInput } from '../../../public/qaPlayerPilotCases.js';
import { assistedOrder, runAssistedCases } from './assistedCases.js';
import { selectReviewedCases } from './caseSelection.js';

const records = PLAYER_PILOT_CASES.map((definition, index) => ({
	...playerPilotCaseInput(definition), caseNumber: 'TC-' + index, id: String(index), updatedAt: 1, environmentIds: ['desktop']
}));
const view = { key: 'desktop' };
const page = { pageId: 'page-0', viewKey: view.key, url: 'https://example.test/catalog/', status: 200,
	public: true, blocked: false, features: PLAYER_PILOT_CASES.map(item => item.feature) };

async function fixture() {
	const launchPlan = { checks: ['navigation', 'search'], views: [view] };
	const session = { targetUrl: page.url, environmentId: 'desktop', testCaseId: records[1].caseNumber,
		testCaseSnapshot: records[1], hybrid: { launchPlan } };
	const observations = [page];
	const selection = await selectReviewedCases({ session, launchPlan, observations, cases: { list: async () => records } });
	const planning = { mode: 'assisted', status: 'ranked', rules: structuredClone(selection.candidates), order: ['USER-020', 'USER-005'] };
	Object.assign(session.hybrid, { caseSelection: selection, planning });
	const cases = { get: async id => records.find(item => item.caseNumber === id) };
	return { session, observations, view, runStore: { testCases: () => cases }, stopped: () => false,
		deadline: () => Date.now() + 30_000, checkpoint: async () => true };
}

test('only a valid permutation of the same approved bindings can change the optional queue', async () => {
	const { session: { hybrid: { caseSelection, planning } } } = await fixture();
	const { source, queue } = assistedOrder(caseSelection, planning);
	assert.equal(source, 'ai');
	assert.deepEqual(queue.map(item => item.pilotId), ['USER-020', 'USER-005']);
	assert.deepEqual(caseSelection.candidates.map(item => item.pilotId), ['USER-005', 'USER-020']);
	for (const patch of [
		{ mode: 'shadow' }, { status: 'invalid' }, { status: 'timeout' },
		{ order: ['USER-006', 'USER-005'] }, { order: ['USER-020', 'USER-020'] },
		{ rules: planning.rules.map(item => ({ ...item, recordRevision: 'old' })) },
		{ rules: planning.rules.map(item => ({ ...item, viewKey: 'phone' })) },
		{ rules: planning.rules.map(item => ({ ...item, pageId: 'page-1' })) }
	]) {
		assert.deepEqual(assistedOrder(caseSelection, { ...planning, ...patch }), { source: 'rules', queue: caseSelection.candidates });
	}
});

test('stale approvals, scope changes, missing observations and an expired budget never open a browser', async () => {
	for (const change of [
		args => { args.runStore.testCases = () => ({ get: async id => ({ ...records.find(item => item.caseNumber === id), updatedAt: 2 }) }); },
		args => { args.session.hybrid.launchPlan.checks = ['navigation']; },
		args => { args.session.hybrid.allowWrites = true; },
		args => { args.session.hybrid.signedIn = true; },
		args => { args.session.environmentId = 'phone'; },
		args => { args.observations = [{ ...page, blocked: true }]; },
		args => { args.observations = [{ ...page, url: 'https://elsewhere.test/' }]; },
		args => { args.view = { key: 'mobile' }; },
		args => { args.deadline = () => 0; },
		args => { args.stopped = () => true; },
		args => { args.checkpoint = async () => false; }
	]) {
		const args = await fixture();
		let opens = 0;
		args.browser = { inScope: () => true, openPage: async () => { opens++; } };
		change(args);
		await runAssistedCases(args);
		assert.equal(opens, 0);
		assert.equal(args.session.hybrid.optionalCases.length, 2);
		assert.ok(args.session.hybrid.optionalCases.every(item => ['blocked', 'not_executed'].includes(item.state)));
		assert.deepEqual(args.session.hybrid.planning.execution.started, []);
	}
});

test('resume preserves the completed case and does not repeat an interrupted action', async () => {
	const args = await fixture();
	const state = args.session.hybrid;
	state.optionalCases = [{ pilotId: 'USER-020', state: 'passed', view }, { pilotId: 'USER-005', state: 'running', view }];
	await runAssistedCases(args);
	assert.deepEqual(state.optionalCases.map(item => item.state), ['passed', 'inconclusive']);
	assert.deepEqual(state.planning.execution.started, ['USER-020', 'USER-005']);
});
