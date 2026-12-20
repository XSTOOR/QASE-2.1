import assert from 'node:assert/strict';
import test from 'node:test';
import { observeJourneyOutcome, playerJourneyRequest } from './workflowEvidence.js';

test('an owner journey only passes with an explicit expectation and a saved fresh observation', async () => {
	let opened = 0, closed = 0;
	const url = 'https://fixture.test/done';
	const page = {
		url: () => url,
		getByRole(role, { name, exact }) {
			assert.deepEqual([role, name, exact], ['heading', 'Order complete', true]);
			const heading = { isVisible: async () => true, waitFor: async () => {}, scrollIntoViewIfNeeded: async () => {} };
			return { filter: () => ({ first: () => heading }) };
		},
		screenshot: async () => Buffer.from('evidence'),
		close: async () => { closed++; }
	};
	const browser = {
		inScope: () => true,
		openPage: async (_profile, options) => { assert.equal(options.isolated, true); opened++; return { page }; },
		goto: async (_page, location, _log, options) => {
			assert.equal(location, url);
			assert.equal(options.restoringLinks, true);
			assert.ok(options.timeoutMs > 0 && options.timeoutMs <= 20000);
			return { ok: () => true, status: () => 200 };
		}
	};
	const input = { steps: 2, finalUrl: url, browser, expected: 'Show completion', save: async () => 'artifact' };
	assert.equal((await observeJourneyOutcome(input)).outcome, 'inconclusive');
	assert.equal(opened, 0);
	const fromLaunch = playerJourneyRequest('Open the receipt. Visible heading: "Order complete"');
	assert.equal(fromLaunch.goal, 'Open the receipt.');
	assert.equal(playerJourneyRequest('Test navigation').expected, undefined);
	assert.equal(playerJourneyRequest('Check the receipt. Visible heading: "Other"', 'Visible heading: "Order complete"').expected, 'Visible heading: "Order complete"');
	input.expected = fromLaunch.expected;
	const result = await observeJourneyOutcome(input);
	assert.equal(result.outcome, 'passed');
	assert.equal(result.artifactId, 'artifact');
	assert.match(result.evidence.join(' '), /Observed the same heading/);
	assert.equal(closed, 1);
	assert.equal((await observeJourneyOutcome({ ...input, save: async () => undefined })).outcome, 'inconclusive');
	const timedOut = await observeJourneyOutcome({ ...input, browser: { ...browser,
		goto: async () => { throw Object.assign(new Error('Source timeout'), { name: 'TimeoutError' }); }
	} });
	assert.equal(timedOut.outcome, 'inconclusive');
	assert.match(timedOut.reason, /reopen the final page within the time limit/);
	assert.match(timedOut.evidence[0], /Expected the heading/);
	assert.equal((await observeJourneyOutcome({ ...input, saving: true, blockedWrites: 1 })).outcome, 'blocked');
});
