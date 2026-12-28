import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_REASONER_MODEL, qaModelSettings } from '../models.js';
import { candidate } from '../findings.js';
import { refineWithReasoner } from '../report.js';
import { triage } from '../triage.js';
import { createPlayerModels, playerModelSettings } from './models.js';

const settings = qaModelSettings({ QASE_API_KEY: 'fixture-key', JEV_API_KEY: 'fixture-key' }, {});
const question = { test: { type: 'choice', instructions: 'Select a check.', criteria: { run: 'Run', skip: 'Skip' } } };

test('GLM-5.2 is the player final-review default and other QA settings keep their default', () => {
	assert.equal(playerModelSettings({}).reasoner.model, 'z-ai/glm-5.2');
	assert.equal(playerModelSettings({ QASE_REASONER_MODEL: 'custom-review' }).reasoner.model, 'custom-review');
	assert.equal(qaModelSettings({}, {}).reasoner.model, DEFAULT_REASONER_MODEL);
});

test('structured GLM-5.2 review reserves its output budget for the actual answer', async () => {
	const requests = [];
	const trace = [];
	const models = createPlayerModels({
		sessionId: 'bounded-glm-review', phase: () => 'publish', trace,
		settings: playerModelSettings({ QASE_API_KEY: 'fixture-key' }),
		fetchImpl: async (_url, init) => {
			const request = JSON.parse(init.body);
			requests.push(request);
			return Response.json({ choices: [{
				finish_reason: request.thinking?.type === 'disabled' && request.reasoning_effort === 'none' ? 'stop' : 'length',
				message: { content: '{"summary":"Verified in the browser."}' }
			}] });
		}
	}).beginFinalReview();
	const result = await models.json([{ role: 'user', content: 'Summarize the recorded outcome.' }], { purpose: 'report', maxTokens: 500 });
	assert.deepEqual(result, { summary: 'Verified in the browser.' });
	assert.equal(requests.length, 1);
	assert.equal(requests[0].max_tokens, 500);
	assert.equal(trace[0].failure, undefined);
});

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

test('page tool selection preserves navigation, owner journey and triage calls within the configured total', async () => {
	const trace = [];
	let stage = 'pages';
	let remainingPages = 8;
	const restricted = playerModelSettings({ QASE_API_KEY: 'fixture-key', QASE_QA_JEV_CALLS: '12', QASE_QA_JEV_TRIAGE_RESERVE: '2' });
	const { execution, beginFinalReview } = createPlayerModels({ sessionId: 'player-budget', settings: restricted,
		phase: () => stage, trace, ownerJourney: true, navigationRemaining: () => remainingPages,
		fetchImpl: async () => Response.json({ answers: { test: { choice: 'run' } } }) });
	for (let page = 0; page < 8; page++) {
		assert.equal(execution.jevAvailable('tool selection'), false);
		assert.equal(await execution.decide({}, question, { purpose: 'tool selection' }), undefined);
		assert.equal((await execution.decide({}, question, { purpose: 'navigation match' })).test.choice, 'run');
		remainingPages--;
	}
	assert.equal(execution.jevAvailable('navigation match'), false);
	stage = 'journey';
	for (let step = 0; step < 2; step++) assert.ok(await execution.decide({}, question, { purpose: 'action' }));
	assert.equal(execution.jevActionsAvailable(), false);
	stage = 'triage';
	const review = beginFinalReview();
	for (let call = 0; call < 2; call++) assert.ok(await review.decide({}, question));
	assert.equal(review.jevAvailable(), false);
	assert.equal(trace.length, 12);
});

test('a length-limited finding review cannot promote a candidate or consume the final report call', async () => {
	const trace = [];
	let stage = 'triage';
	const restricted = playerModelSettings({ QASE_API_KEY: 'test-key', JEV_API_KEY: 'test-key', QASE_QA_REASONER_CALLS: '2' });
	const { beginFinalReview } = createPlayerModels({ sessionId: 'player-response-limit', settings: restricted,
		phase: () => stage, trace, fetchImpl: async (_url, init) => {
			if (JSON.parse(init.body).questions) return Response.json({ answers: { g0: { noul: 0.6 }, s0: { score: 2 } } });
			const content = stage === 'triage'
				? '{"results":[{"index":0,"probability":1,"severity":"high"}]}'
				: '{"summary":"The browser recorded the requested check.","recommendations":["Review the recorded navigation evidence."]}';
			return Response.json({ choices: [{ finish_reason: stage === 'triage' ? 'length' : 'stop', message: { content } }] });
		} });
	const models = beginFinalReview();
	const target = 'https://fixture.invalid/';
	const coverage = { pages: 1, viewports: ['Desktop'] };
	const result = await triage({ models, context: { target, ...coverage }, candidates: [candidate({
		url: target, detector: 'fixture.uncertain', source: 'detector', category: 'functional', severity: 'medium',
		title: 'Uncertain candidate', confidence: 0.6
	})] });
	assert.equal(result.findings.length, 0);
	assert.equal(result.stats.escalated, 0);
	assert.equal(models.reasonerAvailable(), false);
	assert.equal(await models.chat([], { purpose: 'escalation' }), undefined);
	stage = 'publish';
	const refined = await refineWithReasoner({ models, target, findings: result.findings, coverage,
		checks: [{ id: 'navigation', unit: 'navigation', state: 'passed' }] });
	assert.equal(refined.summary, 'The browser recorded the requested check.');
	assert.deepEqual(refined.recommendations, ['Review the recorded navigation evidence.']);
	assert.deepEqual(trace.filter(call => call.role === 'reasoner').map(({ purpose, failure }) => [purpose, failure]), [
		['escalation', 'Response limit reached'], ['report', undefined]
	]);
});

test('the player keeps image inputs off both transports and can still use text review', async () => {
	const trace = [];
	const requests = [];
	const { execution, beginFinalReview } = createPlayerModels({ sessionId: 'player-image-boundary', settings,
		phase: () => 'test', trace, fetchImpl: async (_url, init) => {
			const request = JSON.parse(init.body);
			requests.push(request);
			return request.questions
				? Response.json({ answers: { test: { choice: 'run' } } })
				: Response.json({ choices: [{ message: { content: '{"summary":"Reviewed."}' } }] });
		}
	});
	const image = { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,YWJj' } };
	const imageMessage = [{ role: 'user', content: [{ type: 'text', text: 'Review this image' }, image] }];
	assert.equal(await execution.decide({ content: imageMessage }, question), undefined);
	assert.equal((await execution.decide({ heading: 'About' }, question)).test.choice, 'run');
	const review = beginFinalReview();
	assert.equal(review.visionAvailable(), false);
	assert.equal(await review.chat(imageMessage), undefined);
	assert.equal(await review.chat([{ role: 'user', content: image.image_url.url }]), undefined);
	assert.equal(requests.length, 1);
	assert.equal((await review.json([{ role: 'user', content: 'Review the collected measurements.' }], { purpose: 'report' })).summary, 'Reviewed.');
	assert.equal(requests.length, 2);
	assert.equal(trace[1].purpose, 'report');
});
