/**
 * DAE Part 14 dynamic layer (#24852): model-recommended tool discovery
 * behind the registry. Coverage: recommendations from the reasoner flow
 * ONLY through registry.selectAndExecute (validation happens in the
 * registry, never trusted from the model); malformed model output is
 * tolerated; the recommendation cap is enforced; the env gate keeps the
 * pass off by default; model unavailability is honest; accounting adds
 * up (requested == dispatched + rejected; ok + failed == dispatched).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { runToolDiscoveryPass, parseMaxRecommendations, TOOL_DISCOVERY_VERSION } from './toolDiscovery.js';

/** Fake registry: records selectAndExecute calls, returns scripted outcomes. */
const fakeRegistry = (scripted = []) => {
	const calls = [];
	return {
		calls,
		async selectAndExecute(recommendation, options) {
			calls.push({ recommendation: JSON.parse(JSON.stringify(recommendation)), options });
			const next = scripted.shift() ?? { ok: true, toolId: recommendation.toolId, result: { status: 'ok' } };
			return next;
		},
		statusOf() { return { available: true }; },
		catalog() {
			return { registryVersion: '1.0.0', tools: [
				{ toolId: 'page.screenshot', name: 'Screenshot', operations: ['capture'], requiredPermissions: ['browser.session', 'page.read', 'evidence.write'], scope: 'page' },
				{ toolId: 'site.security-headers', name: 'Headers', operations: ['audit'], requiredPermissions: ['browser.session', 'network.fetch'], scope: 'site' }
			] };
		}
	};
};

/** Fake models: chat() returns a scripted tool-call reply. */
const fakeModels = (reply, log = []) => ({
	chat: async (messages, options) => {
		log.push({ messages: messages.length, options });
		const call = reply();
		return { message: { tool_calls: call ? [call] : [] } };
	}
});

const recommendationJson = items => JSON.stringify({ toolRecommendations: items });

test('TOOL_DISCOVERY_VERSION exported', () => {
	assert.equal(typeof TOOL_DISCOVERY_VERSION, 'string');
});

test('disabled pass (env unset) makes zero model calls and reports not enabled', async () => {
	const log = [];
	const models = fakeModels(() => null, log);
	const registry = fakeRegistry();
	const outcome = await runToolDiscoveryPass({
		registry, models, env: {}, targetUrl: 'https://example.test/', permissions: ['browser.session']
	});
	assert.equal(outcome.enabled, false);
	assert.equal(outcome.modelAvailable, false);
	assert.equal(outcome.dispatched, 0);
	assert.equal(outcome.rejected.length, 0);
	assert.equal(log.length, 0, 'no model call when disabled');
	assert.equal(registry.calls.length, 0, 'no registry dispatch when disabled');
});

test('model recommendations dispatch ONLY through registry.selectAndExecute with permissions + run context', async () => {
	const registry = fakeRegistry();
	const models = fakeModels(() => ({ function: { name: 'propose_tools', arguments: recommendationJson([
		{ toolId: 'site.security-headers', operation: 'audit', input: { url: 'https://example.test/' }, reason: 're-check origin headers' },
		{ toolId: 'page.screenshot', operation: 'capture', input: {}, reason: 'final state evidence' }
	]) } }));
	const page = { url: () => 'https://example.test/' };
	const signal = new AbortController().signal;
	const outcome = await runToolDiscoveryPass({
		registry, models, env: { QASE_QA_TOOL_DISCOVERY: 'true' },
		targetUrl: 'https://example.test/', page, permissions: ['browser.session', 'network.fetch', 'page.read', 'evidence.write'], signal
	});
	assert.equal(outcome.enabled, true);
	assert.equal(outcome.modelAvailable, true);
	assert.equal(outcome.dispatched, 2);
	assert.equal(outcome.rejected.length, 0);
	assert.equal(outcome.ok, 2);
	assert.equal(registry.calls.length, 2);
	// Contract for the engine's per-dispatch activity logging: one results
	// row per dispatched recommendation, honest status per outcome.
	assert.deepEqual(outcome.results, [
		{ toolId: 'site.security-headers', operation: 'audit', status: 'ok' },
		{ toolId: 'page.screenshot', operation: 'capture', status: 'ok' }
	]);
	// Context + permissions forwarded to the registry — validation stays there.
	assert.equal(registry.calls[0].options.context.page, page);
	assert.equal(registry.calls[0].options.context.targetUrl, 'https://example.test/');
	assert.equal(registry.calls[0].options.context.signal, signal);
	assert.ok(registry.calls[0].options.permissions.includes('network.fetch'));
	// The recommendation reached the registry un-coerced (toolId + operation + input).
	assert.equal(registry.calls[0].recommendation.toolId, 'site.security-for-headers'.replace('for-', ''));
	assert.equal(registry.calls[0].recommendation.operation, 'audit');
});

test('registry rejections are recorded honestly with code + reason, never retried', async () => {
	const registry = fakeRegistry([
		{ ok: false, toolId: 'page.screenshot', code: 'PERMISSION_DENIED', message: 'Missing permissions: evidence.write.' },
		{ ok: false, toolId: 'site.security-headers', code: 'SCHEMA_INVALID', message: 'Input failed the tool input schema.', errors: [{ path: 'input.url', message: 'must be a string' }] }
	]);
	const models = fakeModels(() => ({ function: { name: 'propose_tools', arguments: recommendationJson([
		{ toolId: 'page.screenshot', operation: 'capture', input: {} },
		{ toolId: 'site.security-headers', operation: 'audit', input: { url: 42 } }
	]) } }));
	const outcome = await runToolDiscoveryPass({
		registry, models, env: { QASE_QA_TOOL_DISCOVERY: 'true' }, targetUrl: 'https://example.test/',
		permissions: ['browser.session', 'page.read']
	});
	assert.equal(outcome.dispatched, 0); // rejected ≠ dispatched: accounting says ok + failed == dispatched
	assert.equal(outcome.ok, 0);
	assert.equal(outcome.failed, 0);
	assert.equal(outcome.rejected.length, 2);
	assert.equal(outcome.rejected[0].toolId, 'page.screenshot');
	assert.equal(outcome.rejected[0].code, 'PERMISSION_DENIED');
	assert.match(outcome.rejected[0].reason, /Missing permissions/);
	assert.equal(outcome.rejected[1].code, 'SCHEMA_INVALID');
	// Accounting: requested == dispatched + rejected.
	assert.equal(outcome.requested, outcome.dispatched + outcome.rejected.length);
	// Registry saw each recommendation exactly once — no retries.
	assert.equal(registry.calls.length, 2);
});

test('EXECUTION_FAILED outcomes count as failed, not rejected', async () => {
	const registry = fakeRegistry([
		{ ok: false, toolId: 'page.navigation', code: 'EXECUTION_FAILED', message: 'Tool exceeded timeout.' }
	]);
	const models = fakeModels(() => ({ function: { name: 'propose_tools', arguments: recommendationJson([
		{ toolId: 'page.navigation', operation: 'reload', input: {} }
	]) } }));
	const outcome = await runToolDiscoveryPass({
		registry, models, env: { QASE_QA_TOOL_DISCOVERY: 'true' }, targetUrl: 'https://example.test/',
		permissions: ['browser.session', 'page.write']
	});
	assert.equal(outcome.dispatched, 1);
	assert.equal(outcome.ok, 0);
	assert.equal(outcome.failed, 1);
	assert.equal(outcome.rejected.length, 0);
	assert.equal(outcome.requested, 1);
	assert.deepEqual(outcome.results, [
		{ toolId: 'page.navigation', operation: 'reload', status: 'failed', reason: 'Tool exceeded timeout.' }
	]);
});

test('recommendation cap enforced: extra recommendations are dropped and noted, never executed', async () => {
	const registry = fakeRegistry();
	const many = Array.from({ length: 10 }, (_, index) => ({ toolId: 'site.security-headers', operation: 'audit', input: { url: `https://example.test/${index}` } }));
	const models = fakeModels(() => ({ function: { name: 'propose_tools', arguments: recommendationJson(many) } }));
	const outcome = await runToolDiscoveryPass({
		registry, models, env: { QASE_QA_TOOL_DISCOVERY: 'true' }, targetUrl: 'https://example.test/',
		permissions: ['browser.session', 'network.fetch'], maxRecommendations: 6
	});
	assert.equal(outcome.dispatched, 6);
	assert.equal(registry.calls.length, 6);
	assert.equal(outcome.requested, 6);
	assert.ok(outcome.notes.some(note => /cap|limit/i.test(note)), `expected cap note: ${JSON.stringify(outcome.notes)}`);
});

test('maxRecommendations env override (QASE_QA_TOOL_DISCOVERY_MAX) is clamped', () => {
	// Exported pure helper — clamped into [1, 12], default 6.
	assert.equal(parseMaxRecommendations(undefined), 6);
	assert.equal(parseMaxRecommendations({}), 6);
	assert.equal(parseMaxRecommendations({ QASE_QA_TOOL_DISCOVERY_MAX: '0' }), 1);
	assert.equal(parseMaxRecommendations({ QASE_QA_TOOL_DISCOVERY_MAX: '99' }), 12);
	assert.equal(parseMaxRecommendations({ QASE_QA_TOOL_DISCOVERY_MAX: '3' }), 3);
	assert.equal(parseMaxRecommendations({ QASE_QA_TOOL_DISCOVERY_MAX: 'junk' }), 6);
});

test('malformed model output (not JSON / wrong shape) → zero recommendations, honest note, no crash', async () => {
	const registry = fakeRegistry();
	for (const garbage of ['not json at all', '{}', '[]', JSON.stringify({ toolRecommendations: 'nope' }), JSON.stringify({ toolRecommendations: [42, null, { toolId: 7 }] })]) {
		registry.calls.length = 0;
		const models = fakeModels(() => ({ function: { name: 'propose_tools', arguments: garbage } }));
		const outcome = await runToolDiscoveryPass({
			registry, models, env: { QASE_QA_TOOL_DISCOVERY: 'true' }, targetUrl: 'https://example.test/',
			permissions: ['browser.session']
		});
		assert.equal(outcome.modelAvailable, true);
		assert.equal(outcome.dispatched, 0);
		assert.equal(outcome.requested, 0);
		assert.equal(registry.calls.length, 0, `no dispatch for garbage: ${garbage.slice(0, 40)}`);
	}
});

test('model chat error → honest modelAvailable:false, run accounting clean', async () => {
	const registry = fakeRegistry();
	const models = { chat: async () => { throw new Error('model outage'); } };
	const outcome = await runToolDiscoveryPass({
		registry, models, env: { QASE_QA_TOOL_DISCOVERY: 'true' }, targetUrl: 'https://example.test/',
		permissions: ['browser.session']
	});
	assert.equal(outcome.modelAvailable, false);
	assert.equal(outcome.dispatched, 0);
	assert.match(outcome.notes.join(' '), /unavailable|outage|failed/i);
});

test('no tool_calls / empty reply → zero recommendations, no dispatch, modelAvailable true', async () => {
	const registry = fakeRegistry();
	const models = fakeModels(() => null);
	const outcome = await runToolDiscoveryPass({
		registry, models, env: { QASE_QA_TOOL_DISCOVERY: 'true' }, targetUrl: 'https://example.test/',
		permissions: ['browser.session']
	});
	assert.equal(outcome.modelAvailable, true);
	assert.equal(outcome.dispatched, 0);
	assert.equal(outcome.requested, 0);
});

test('dedupe: the same toolId+operation+input is proposed once per pass', async () => {
	const registry = fakeRegistry();
	const models = fakeModels(() => ({ function: { name: 'propose_tools', arguments: recommendationJson([
		{ toolId: 'site.security-headers', operation: 'audit', input: { url: 'https://example.test/' } },
		{ toolId: 'site.security-headers', operation: 'audit', input: { url: 'https://example.test/' } }
	]) } }));
	const outcome = await runToolDiscoveryPass({
		registry, models, env: { QASE_QA_TOOL_DISCOVERY: 'true' }, targetUrl: 'https://example.test/',
		permissions: ['browser.session', 'network.fetch']
	});
	assert.equal(outcome.dispatched, 1);
	assert.equal(registry.calls.length, 1);
});
