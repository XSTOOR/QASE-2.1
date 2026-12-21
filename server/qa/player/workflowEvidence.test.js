import assert from 'node:assert/strict';
import test from 'node:test';
import { journeyHeading, observeJourneyOutcome, playerJourneyRequest } from './workflowEvidence.js';

test('natural-language launcher goals isolate explicit heading expectations', () => {
	const examples = [
		['Open About and verify the About heading.', 'Open About', 'About'],
		['Open the receipt. Confirm that the heading reads “Order complete”.', 'Open the receipt', 'Order complete'],
		['Click Contact, and check the "Contact us" heading is visible.', 'Click Contact', 'Contact us']
	];
	for (const [input, action, heading] of examples) {
		const request = playerJourneyRequest(input);
		assert.equal(request.goal, action);
		assert.equal(journeyHeading(request.expected), heading);
	}
	for (const input of ['Open About', 'Open About and verify the correct heading.', 'Open About and verify the About heading is missing.',
		'Open About and verify that the heading is About or Contact.', 'Open About and verify a heading appears.']) {
		assert.deepEqual(playerJourneyRequest(input), { goal: input, expected: undefined });
	}
	assert.equal(journeyHeading('The heading reads “About”'), 'About');
});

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
	input.expected = playerJourneyRequest('Open the receipt and verify the Order complete heading.').expected;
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
	const missingHeading = await observeJourneyOutcome({ ...input, browser: { ...browser, openPage: async () => ({
		page: { ...page, getByRole: () => ({ filter: () => ({ first: () => ({
			waitFor: async () => { throw Object.assign(new Error('Wrong heading'), { name: 'TimeoutError' }); }
		}) }) }) }
	}) } });
	assert.equal(missingHeading.outcome, 'inconclusive');
	assert.equal(missingHeading.artifactId, undefined);
	assert.equal((await observeJourneyOutcome({ ...input, saving: true, blockedWrites: 1 })).outcome, 'blocked');
});
