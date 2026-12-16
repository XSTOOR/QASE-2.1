/**
 * A model gateway outage does not remove AI from the rest of the run: after a
 * cool-down one call probes again, and the owner is told when it goes down and
 * when it is back.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createQaModels, qaModelSettings } from './models.js';

function setup(statuses) {
	let clock = 1_000_000;
	const events = [];
	const calls = [];
	const settings = qaModelSettings({ QASE_API_KEY: 'test-key', QASE_REASONER_BASE_URL: 'https://llm.test/v1' }, {});
	settings.outageCoolDownMs = 60_000;
	const fetchImpl = async url => {
		calls.push(url);
		const status = statuses.length ? statuses.shift() : 200;
		if (status !== 200) return new Response('bad gateway', { status });
		return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 3, completion_tokens: 1 } }), { status: 200, headers: { 'content-type': 'application/json' } });
	};
	const models = createQaModels({ settings, state: {}, fetchImpl, now: () => clock, onOutage: event => events.push(event) });
	return { models, events, calls, advance: ms => { clock += ms; } };
}

test('three gateway failures pause the model, the owner is told, and it is probed again after the cool-down', async () => {
	const { models, events, calls, advance } = setup([502, 502, 502, 502]);
	// Retries are real sleeps; keep them short by stubbing setTimeout delays.
	const originalSetTimeout = globalThis.setTimeout;
	globalThis.setTimeout = (fn, _ms, ...args) => originalSetTimeout(fn, 0, ...args);
	try {
		assert.equal(await models.chat([{ role: 'user', content: 'hi' }]), undefined);
		assert.equal(calls.length, 3);
		assert.equal(models.reasonerAvailable(), false, 'paused after three failures');
		assert.equal(models.temporarilyDown('reasoner'), true);
		assert.deepEqual(events.map(event => [event.role, event.down]), [['reasoner', true]]);
		assert.match(events[0].error, /502/);

		advance(30_000);
		assert.equal(models.reasonerAvailable(), false, 'still cooling down');
		advance(30_000);
		assert.equal(models.reasonerAvailable(), true, 'probe allowed after the cool-down');
		assert.equal(await models.chat([{ role: 'user', content: 'hi' }]), undefined, 'the probe fails');
		assert.equal(calls.length, 4, 'one probe, not three retries');
		advance(60_000);
		assert.equal(models.reasonerAvailable(), false, 'the cool-down doubled');
		advance(60_000);
		const answer = await models.chat([{ role: 'user', content: 'hi' }]);
		assert.equal(answer.text, 'ok');
		assert.equal(models.temporarilyDown('reasoner'), false);
		assert.deepEqual(events.map(event => [event.role, event.down]), [['reasoner', true], ['reasoner', false]], 'one "down" and one "back" notice');
		assert.equal(models.reasonerAvailable(), true);
	} finally { globalThis.setTimeout = originalSetTimeout; }
});

test('a single failure does not pause the model', async () => {
	const { models, events } = setup([502]);
	const originalSetTimeout = globalThis.setTimeout;
	globalThis.setTimeout = (fn, _ms, ...args) => originalSetTimeout(fn, 0, ...args);
	try {
		assert.equal((await models.chat([{ role: 'user', content: 'hi' }])).text, 'ok');
		assert.deepEqual(events, []);
	} finally { globalThis.setTimeout = originalSetTimeout; }
});

test('reasoner waits only between allowed attempts, including the final budgeted call', async () => {
	const waits = [];
	const original = globalThis.setTimeout;
	globalThis.setTimeout = (fn, ms, ...args) => { waits.push(ms); return original(fn, 0, ...args); };
	try {
		const { models } = setup([503, 503, 503]);
		assert.equal(await models.chat([]), undefined);
		assert.deepEqual(waits, [1500, 3000]);
		waits.length = 0;
		const settings = qaModelSettings({ QASE_API_KEY: 'fixture', QASE_QA_REASONER_CALLS: '1' }, {});
		const limited = createQaModels({ settings, fetchImpl: async () => new Response('', { status: 503 }) });
		assert.equal(await limited.chat([]), undefined);
		assert.equal(limited.state.reasoner.calls, 1);
		assert.deepEqual(waits, []);
	} finally { globalThis.setTimeout = original; }
});

test('JEV 402 backs off at once without disabling reasoning or counting an unmade request', async () => {
	let clock = 1000;
	const events = [];
	const settings = qaModelSettings({ JEV_API_KEY: 'fixture', QASE_API_KEY: 'test', QASE_REASONER_BASE_URL: 'https://llm.test/v1' }, {});
	const models = createQaModels({ settings, now: () => clock, onOutage: event => events.push(event),
		fetchImpl: async () => models.state.jev.calls === 1 ? new Response('', { status: 402 })
			: Response.json({ answers: { tool: { choice: 'next' } } }) });
	const action = () => models.decide({}, { tool: { type: 'choice', instructions: 'Select a tool.', criteria: { next: 'Next', skip: 'Skip' } } }, { purpose: 'action' });
	assert.equal(await action(), undefined);
	assert.equal(events[0].httpStatus, 402);
	assert.equal(models.reasonerAvailable(), true);
	clock += 59999;
	assert.equal(await action(), undefined);
	assert.equal(models.state.jev.calls, 1);
	assert.equal(models.state.jev.failures, 1);
	clock++;
	assert.equal((await action()).tool.choice, 'next');
	assert.deepEqual(events.map(e => e.down), [true, false]);
});

test('JEV stops after three failures, recovers on a later action and preserves the triage reserve', async () => {
	let clock = 1000;
	const events = [];
	const settings = qaModelSettings({ JEV_API_KEY: 'fixture', QASE_QA_JEV_CALLS: '5', QASE_QA_JEV_TRIAGE_RESERVE: '1' }, {});
	const models = createQaModels({ settings, now: () => clock, onOutage: event => events.push(event),
		fetchImpl: async () => models.state.jev.calls <= 3 ? new Response('', { status: 503 })
			: Response.json({ answers: { tool: { type: 'choice', choice: 'next' } }, usage: { input_tokens: 10, output_tokens: 2 } }) });
	const action = () => models.decide({}, { tool: { type: 'choice', instructions: 'Select a tool.', criteria: { next: 'Next', skip: 'Skip' } } }, { purpose: 'action' });
	assert.equal(await action(), undefined);
	assert.equal(await action(), undefined);
	clock += 59_999;
	assert.equal(await action(), undefined);
	assert.equal(models.state.jev.calls, 3);
	assert.equal(models.state.jev.lastError, 'JEV HTTP 503');
	clock++;
	assert.equal((await action()).tool.choice, 'next');
	assert.deepEqual(events.map(event => [event.role, event.down]), [['jev', true], ['jev', false]]);
	assert.equal(models.state.jev.calls, 4);
	assert.equal(models.state.jev.failures, 3);
	assert.equal(models.state.jev.inputTokens, 10);
	assert.equal(models.state.jev.outputTokens, 2);
	assert.equal(models.jevActionsAvailable(), false);
	assert.equal(models.jevAvailable(), true);
});

test('a triage reserve that covers the whole JEV call budget disables actions before any call, and the reason says so', async () => {
	// Reproduces the 2026-12-15 drytis.com live run: QASE_QA_JEV_CALLS=25 set,
	// QASE_QA_JEV_TRIAGE_RESERVE unset (default 30) → actions disabled from the start.
	const settings = qaModelSettings({ JEV_API_KEY: 'fixture', QASE_QA_JEV_CALLS: '25' }, {});
	assert.equal(settings.jev.maxCalls, 25);
	assert.equal(settings.jev.triageReserve, 30);
	const models = createQaModels({ settings, state: {}, fetchImpl: async () => { throw new Error('must not be called'); } });
	assert.equal(models.jevActionsAvailable(), false, 'actions disabled before any call');
	assert.equal(models.jevAvailable(), true, 'triage decisions still allowed');
	assert.equal(models.jevActionsDisabled(), true);
	assert.match(models.jevActionsReason(), /TRIAGE_RESERVE \(30\).*QASE_QA_JEV_CALLS=25/);
	// With a sane reserve (validation.md's QASE_QA_JEV_TRIAGE_RESERVE=1) actions work again.
	const sane = qaModelSettings({ JEV_API_KEY: 'fixture', QASE_QA_JEV_CALLS: '25', QASE_QA_JEV_TRIAGE_RESERVE: '1' }, {});
	const ok = createQaModels({ settings: sane, state: {}, fetchImpl: async () => Response.json({ answers: { tool: { type: 'choice', choice: 'next' } } }) });
	assert.equal(ok.jevActionsAvailable(), true);
	assert.equal(ok.jevActionsDisabled(), false);
	assert.match(ok.jevActionsReason(), /budget reached/);
});
