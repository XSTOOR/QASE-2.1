import assert from 'node:assert/strict';
import test from 'node:test';
import { observeJourneyOutcome } from './workflowEvidence.js';

test('an owner journey only passes with an explicit expectation and a saved fresh observation', async () => {
	let opened = 0, closed = 0;
	const url = 'https://fixture.test/done';
	const page = {
		url: () => url,
		getByRole(role, { name, exact }) {
			assert.deepEqual([role, name, exact], ['heading', 'Order complete', true]);
			return { first: () => ({ isVisible: async () => true }) };
		},
		screenshot: async () => Buffer.from('evidence'),
		close: async () => { closed++; }
	};
	const browser = {
		inScope: () => true,
		openPage: async (_profile, options) => { assert.equal(options.isolated, true); opened++; return { page }; },
		goto: async () => ({ ok: () => true, status: () => 200 })
	};
	const input = { steps: 2, finalUrl: url, browser, expected: 'Show completion', save: async () => 'artifact' };
	assert.equal((await observeJourneyOutcome(input)).outcome, 'inconclusive');
	assert.equal(opened, 0);
	input.expected = 'Visible heading: "Order complete"';
	const result = await observeJourneyOutcome(input);
	assert.equal(result.outcome, 'passed');
	assert.equal(result.artifactId, 'artifact');
	assert.match(result.evidence.join(' '), /Observed the same heading/);
	assert.equal(closed, 1);
	assert.equal((await observeJourneyOutcome({ ...input, save: async () => undefined })).outcome, 'inconclusive');
	assert.equal((await observeJourneyOutcome({ ...input, saving: true, blockedWrites: 1 })).outcome, 'blocked');
});
