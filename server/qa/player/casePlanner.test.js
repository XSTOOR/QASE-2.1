import test from 'node:test';
import assert from 'node:assert/strict';
import { playerModelSettings } from './models.js';
import { planOptionalCases } from './casePlanner.js';

const selection = {
	status: 'selected', requiredChecks: ['navigation', 'search', 'forms'], requiredCase: 'TC-6',
	candidates: ['USER-005', 'USER-020'].map((pilotId, index) => ({
		pilotId, caseNumber: 'TC-' + index, recordRevision: 'rev-1', pageId: 'page-0', viewKey: 'desktop'
	}))
};
const settings = playerModelSettings({ QASE_API_KEY: 'private-test-key' });
const options = { selection, settings, deadline: () => Date.now() + 30_000, stopped: () => false, checkpoint: async () => true };
const item = { candidateId: 'c2', reason: 'boundary' };
const response = (ranked, extra = {}) => Response.json({
	choices: [{ message: { content: JSON.stringify({ version: 1, ranked, ...extra }) }, finish_reason: 'stop' }],
	usage: { prompt_tokens: 120, completion_tokens: 24 }
});

test('one isolated text call ranks only the optional cases and keeps the remaining rules order', async () => {
	const before = structuredClone(selection);
	const requests = [];
	const usage = [];
	let claim;
	const result = await planOptionalCases({ ...options,
		checkpoint: async value => { claim = value; return true; },
		onUsage: entry => usage.push(entry),
		fetchImpl: async (url, { body }) => { requests.push(JSON.parse(body)); return response([item]); }
	});
	assert.equal(claim.status, 'pending');
	assert.equal(requests.length, 1);
	assert.deepEqual(Object.keys(requests[0]).sort(), ['max_tokens', 'messages', 'model', 'reasoning_effort', 'temperature', 'thinking']);
	assert.equal(requests[0].reasoning_effort, 'none');
	const prompt = JSON.stringify(requests[0].messages);
	assert.doesNotMatch(prompt, /USER-|TC-|private-test-key|page-0|desktop|rev-1|image_url/);
	assert.deepEqual(result.rules, selection.candidates);
	assert.deepEqual(result.order, ['USER-020', 'USER-005']);
	assert.equal(result.ranked[0].recordRevision, 'rev-1');
	assert.equal(result.calls, 1);
	assert.equal(result.inputTokens + result.outputTokens, 144);
	assert.equal(usage.length, 1);
	assert.deepEqual(selection, before);
	assert.equal(settings.reasoner.maxCalls, 300);
});

test('invalid or unsafe answers have no authority and leave no model text in Results', async () => {
	for (const reply of [
		response([{ ...item, candidateId: 'c3' }]), response([item, item]), response([{ ...item, action: 'submit' }]),
		response([item], { version: 2 }), response([item], { url: 'private' }), response([]),
		response([{ ...item, reason: 'private-test-key' }]), response([{ ...item, reason: 'x'.repeat(121) }]),
		Response.json({ choices: [{ message: { content: 'invalid JSON' } }] }),
		Response.json({ choices: [{ message: { content: '{}', tool_calls: [{}] } }] })
	]) {
		const result = await planOptionalCases({ ...options, fetchImpl: async () => reply });
		assert.equal(result.status, 'invalid');
		assert.equal(result.ranked, undefined);
		assert.doesNotMatch(JSON.stringify(result), /private-test-key|submit|invalid JSON/);
	}
});

test('no call on resume, failed checkpoint, missing candidates, disabled model or exhausted budget', async () => {
	let calls = 0;
	for (const [overrides, expected] of [
		[{ previous: { status: 'pending' } }, 'interrupted'],
		[{ previous: { status: 'ranked' } }, 'ranked'],
		[{ checkpoint: async () => false }, 'checkpoint_failed'],
		[{ selection: { ...selection, candidates: [] } }, 'not_applicable'],
		[{ stopped: () => true }, 'cancelled'],
		[{ deadline: () => Date.now() }, 'insufficient_budget'],
		[{ settings: { ...settings, reasoner: { ...settings.reasoner, maxCalls: 1 } } }, 'insufficient_budget'],
		[{ settings: { ...settings, reasoner: { ...settings.reasoner, enabled: false } } }, 'unavailable']
	]) {
		const result = await planOptionalCases({ ...options, ...overrides, fetchImpl: async () => { calls++; } });
		assert.equal(result.status, expected);
	}
	assert.equal(calls, 0);
});

test('outages, cancellation and a hung provider never retry or accept late proposals', async () => {
	let calls = 0;
	const controller = new AbortController();
	const outage = await planOptionalCases({ ...options, fetchImpl: async () => {
		calls++;
		return new Response(null, { status: 503 });
	} });
	assert.equal(outage.status, 'unavailable');
	assert.equal(outage.failure, 'HTTP 503');
	assert.equal(calls, 1);
	const truncated = await planOptionalCases({ ...options, fetchImpl: async () => Response.json({
		choices: [{ message: { content: '{}' }, finish_reason: 'length' }],
		usage: { prompt_tokens: 50, completion_tokens: 256 }
	}) });
	assert.equal(truncated.status, 'truncated');
	assert.equal(truncated.outputTokens, 256);
	assert.equal(truncated.ranked, undefined);
	const cancelled = await planOptionalCases({ ...options, signal: controller.signal, stopped: () => controller.signal.aborted,
		fetchImpl: async () => { controller.abort(); return response([item]); } });
	assert.equal(cancelled.status, 'cancelled');
	let finish;
	const timeout = await planOptionalCases({ ...options, settings: { ...settings, reasoner: { ...settings.reasoner, timeoutMs: 30 } },
		fetchImpl: () => new Promise(resolve => { finish = resolve; }) });
	assert.equal(timeout.status, 'timeout');
	finish(response([item]));
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(timeout.ranked, undefined);
	assert.equal(timeout.calls, 1);
});
