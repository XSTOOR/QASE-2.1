import assert from 'node:assert/strict';
import test from 'node:test';
import { qaModelSettings } from '../models.js';
import { createPlayerModels } from './models.js';

const settings = qaModelSettings({ QASE_API_KEY: 'fixture-key', JEV_API_KEY: 'fixture-key' }, {});
const question = { test: { type: 'choice', instructions: 'Select a check.', criteria: { run: 'Run', skip: 'Skip' } } };

test('execution retains no reasoning access after final review begins', async () => {
	const trace = [];
	let stage = 'pages';
	const { execution, beginFinalReview } = createPlayerModels({ sessionId: 'player-model-boundary', settings, phase: () => stage, trace,
		fetchImpl: async (_url, init) => {
			const request = JSON.parse(init.body);
			return request.questions
				? Response.json({ answers: { test: { choice: 'run' } }, usage: { input_tokens: 14, output_tokens: 2 } })
				: Response.json({ choices: [{ message: { content: '{"summary":"Reviewed."}' } }], usage: { prompt_tokens: 23, completion_tokens: 4 } });
		}
	});
	const messages = [{ role: 'user', content: 'Review the browser evidence.' }];
	assert.equal(await execution.json(messages, { purpose: 'intermediate' }), undefined);
	assert.equal((await execution.decide({}, question, { purpose: 'tool selection' })).test.choice, 'run');
	stage = 'publish';
	const review = beginFinalReview();
	assert.equal(await execution.chat(messages), undefined);
	assert.equal(await execution.decide({}, question), undefined);
	assert.equal(execution.visionAvailable(), false);
	assert.equal((await review.json(messages, { purpose: 'report' })).summary, 'Reviewed.');
	assert.deepEqual(trace.map(call => [call.role, call.stage, call.purpose, call.inputTokens, call.outputTokens]),
		[['jev', 'pages', 'tool selection', 14, 2], ['reasoner', 'publish', 'report', 23, 4]]);
});

test('player model outages do not retry or give the reasoner execution access', async () => {
	const trace = [];
	const { execution, beginFinalReview } = createPlayerModels({ sessionId: 'player-model-outage', settings, phase: () => 'test', trace,
		fetchImpl: async () => new Response('Unavailable', { status: 503 })
	});
	assert.equal(await execution.decide({}, question), undefined);
	assert.equal(await execution.decide({}, question), undefined);
	assert.equal(await execution.chat([]), undefined);
	const review = beginFinalReview();
	assert.equal(await review.chat([]), undefined);
	assert.equal(await review.chat([]), undefined);
	assert.deepEqual(trace.map(({ role, attempt, failure }) => [role, attempt, failure]),
		[['jev', 1, 'HTTP 503'], ['reasoner', 1, 'HTTP 503']]);
});
