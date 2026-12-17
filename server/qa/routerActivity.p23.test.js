/**
 * Phase 2.3 (#24825) — routing-decision activity mirror, unit level.
 *
 * createRoutedActivityFeed wraps the engine router so explicit decide()
 * calls ALSO surface as activity records (which model — JEV, the reasoner
 * or deterministic fallback — was selected for each task). Additive: a
 * router wrapped without a callback is the exact same object.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRouter, createRoutedActivityFeed } from './router.js';

const stubModels = () => ({
	state: { reasoner: { inputTokens: 0, outputTokens: 0, calls: 0, lastError: null }, jev: { inputTokens: 0, outputTokens: 0, calls: 0, lastError: null } },
	reasonerAvailable: () => true,
	jevAvailable: () => true,
	visionAvailable: () => true,
	async chat() { return { text: 'ok', toolCalls: [] }; },
	async decide() { return { next: { type: 'choice', choice: 'step0' } }; }
});

test('createRoutedActivityFeed mirrors each explicit decide() as an activity callback', () => {
	const seen = [];
	const router = createRouter({ models: stubModels() });
	const wrapped = createRoutedActivityFeed(router, decision => seen.push(decision));
	const choice = wrapped.decide('verification');
	assert.equal(choice.model, 'jev', 'verification prefers JEV');
	assert.deepEqual(seen, [{ task: 'verification', model: 'jev', fallback: undefined, reason: choice.reason }]);
	const planning = wrapped.decide('planning');
	assert.equal(planning.model, 'reasoner');
	assert.equal(seen.length, 2);
	assert.equal(seen[1].task, 'planning');
	// The router's own decision log is intact (the mirror never replaces it).
	assert.equal(router.state().decisions.length, 2);
});

test('createRoutedActivityFeed reports the honest fallback when the preferred model is unavailable', () => {
	const seen = [];
	const models = stubModels();
	models.jevAvailable = () => false; // JEV down → verification falls back
	const router = createRouter({ models });
	const wrapped = createRoutedActivityFeed(router, decision => seen.push(decision));
	const choice = wrapped.decide('verification');
	assert.equal(choice.model, 'reasoner', 'fallback to the reasoner');
	assert.equal(seen[0].model, 'reasoner');
	assert.equal(seen[0].fallback, true, 'fallback flagged in the mirror');
});

test('createRoutedActivityFeed without a callback is a no-op passthrough', () => {
	const router = createRouter({ models: stubModels() });
	const wrapped = createRoutedActivityFeed(router, undefined);
	const choice = wrapped.decide('verification');
	assert.equal(choice.model, 'jev');
	assert.equal(router.state().decisions.length, 1, 'decision still recorded');
	// Non-function callback → identity wrapper, no crash.
	const wrapped2 = createRoutedActivityFeed(router, null);
	assert.equal(wrapped2.decide('planning').model, 'reasoner');
});

test('the mirror callback throwing never breaks the routing decision', () => {
	const router = createRouter({ models: stubModels() });
	const wrapped = createRoutedActivityFeed(router, () => { throw new Error('activity feed down'); });
	const choice = wrapped.decide('verification');
	assert.equal(choice.model, 'jev', 'routing decision still returned');
	assert.equal(router.state().decisions.length, 1);
});
