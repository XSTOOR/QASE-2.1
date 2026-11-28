import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDomEngineOrchestrator, createSharedResults, resolveOrder, DOM_MODULE_STATUSES } from './orchestrator.js';

const done = () => ({ status: 'completed' });

test('resolveOrder orders dependencies first and preserves insertion order', () => {
	const { order, unrunnable } = resolveOrder([
		{ id: 'cssLayout', requires: ['inspection'] },
		{ id: 'inspection', requires: [] },
		{ id: 'changeDetection', requires: ['inspection'] }
	]);
	assert.deepEqual(order, ['inspection', 'cssLayout', 'changeDetection']);
	assert.deepEqual(unrunnable, []);
});

test('resolveOrder flags cycles as unrunnable instead of ordering them', () => {
	const { order, unrunnable } = resolveOrder([
		{ id: 'a', requires: ['b'] },
		{ id: 'b', requires: ['a'] },
		{ id: 'c', requires: [] }
	]);
	assert.ok(order.includes('c'));
	const ids = unrunnable.map(u => u.id);
	assert.ok(ids.includes('a') && ids.includes('b'), `both cycle members flagged, got ${JSON.stringify(unrunnable)}`);
});

test('optional module failure does not terminate unrelated checks (S1)', async () => {
	const events = [];
	const orch = createDomEngineOrchestrator({ log: e => events.push(e) });
	const context = { signal: new AbortController().signal };
	const result = await orch.run([
		{ id: 'a', requires: [], run: () => done() },
		{ id: 'b', requires: [], run: () => { throw new Error('boom'); } },
		{ id: 'c', requires: ['a'], run: () => done() }
	], context);
	assert.equal(result.modules.a, 'completed');
	assert.equal(result.modules.b, 'failed');
	assert.match(result.reasons.b, /boom/);
	assert.equal(result.modules.c, 'completed');
	assert.notEqual(result.status, 'failed');
	assert.equal(result.status, 'partially-completed');
	assert.ok(events.some(e => e.type === 'dom.module.failed' && e.module === 'b'));
});

test('dependency on a failed module is SKIPPED with a reason, never failed twice (S2 + skip cascade)', async () => {
	const orch = createDomEngineOrchestrator({});
	const context = { signal: new AbortController().signal };
	const result = await orch.run([
		{ id: 'a', requires: [], run: () => { throw new Error('root cause'); } },
		{ id: 'b', requires: ['a'], run: () => done() },
		{ id: 'c', requires: ['b'], run: () => done() }
	], context);
	assert.equal(result.modules.a, 'failed');
	assert.equal(result.modules.b, 'skipped');
	assert.match(result.reasons.b, /a is failed/);
	assert.equal(result.modules.c, 'skipped');
	assert.match(result.reasons.c, /b is skipped/);
	assert.equal(result.status, 'partially-completed');
});

test('shared result is computed exactly once and reused (S3)', async () => {
	let invocations = 0;
	const shared = createSharedResults();
	const compute = async () => { invocations++; return { elements: 42 }; };
	const first = await shared.provide('inspectionResult', compute);
	const second = await shared.provide('inspectionResult', compute);
	assert.equal(invocations, 1, 'provider invoked once');
	assert.equal(second, first, 'same object identity — no duplicate processing');
});

test('cancellation marks remaining modules cancelled, never completed (S4)', async () => {
	const controller = new AbortController();
	const sawRun = [];
	const orch = createDomEngineOrchestrator({});
	const context = { signal: controller.signal };
	const result = await orch.run([
		{ id: 'a', requires: [], run: () => { controller.abort(); return done(); } },
		{ id: 'b', requires: [], run: ctx => { sawRun.push('b'); return done(); } },
		{ id: 'c', requires: [], run: ctx => { sawRun.push('c'); return done(); } }
	], context);
	assert.ok(!sawRun.includes('b') && !sawRun.includes('c'), 'modules after abort never ran');
	assert.equal(result.modules.b, 'cancelled');
	assert.match(result.reasons.b, /cancelled before this module started/);
	assert.equal(result.modules.c, 'cancelled');
	// a completed before the abort took effect (its own finish), but the run is cancelled
	assert.equal(result.status, 'cancelled');
});

test('module finishing with completed AFTER the abort is marked cancelled, not completed', async () => {
	const controller = new AbortController();
	const orch = createDomEngineOrchestrator({});
	const context = { signal: controller.signal };
	const result = await orch.run([
		{ id: 'a', requires: [], run: async ctx => { controller.abort(); await new Promise(r => setTimeout(r, 5)); return { status: 'completed' }; } },
		{ id: 'b', requires: [], run: () => done() }
	], context);
	assert.equal(result.modules.a, 'cancelled');
	assert.match(result.reasons.a, /after cancellation/);
	assert.equal(result.status, 'cancelled');
});

test('time budget: module starting past the deadline is skipped with a reason', async () => {
	let t = 1000;
	const orch = createDomEngineOrchestrator({ now: () => t });
	const context = { signal: new AbortController().signal, deadline: 5000 };
	const result = await orch.run([
		{ id: 'a', requires: [], run: () => { t = 9000; return done(); } },
		{ id: 'b', requires: [], run: () => done() }
	], context);
	assert.equal(result.modules.a, 'completed');
	assert.equal(result.modules.b, 'skipped');
	assert.match(result.reasons.b, /time budget exhausted/);
});

test('a module reporting skipped/cancelled from inside is normalized, not trusted', async () => {
	const orch = createDomEngineOrchestrator({});
	const context = { signal: new AbortController().signal };
	const result = await orch.run([
		{ id: 'a', requires: [], run: () => ({ status: 'skipped', reason: 'self-declared' }) }
	], context);
	// The orchestrator owns skip/cancel decisions; a self-declared skip is recorded as completed
	assert.equal(result.modules.a, 'completed');
	assert.equal(result.reasons.a, 'self-declared');
});

test('status vocabulary is exactly the honest set', () => {
	assert.deepEqual(DOM_MODULE_STATUSES, ['pending', 'initializing', 'running', 'completed', 'partially-completed', 'failed', 'skipped', 'cancelled']);
});

test('all-green run aggregates to completed and collects candidates, artifacts and metrics', async () => {
	const orch = createDomEngineOrchestrator({});
	const context = { signal: new AbortController().signal };
	const result = await orch.run([
		{ id: 'a', requires: [], run: () => ({ status: 'completed', candidates: [{ detector: 'x' }], artifacts: ['art-1'], metrics: { elements: 10 } }) },
		{ id: 'b', requires: ['a'], run: () => ({ status: 'partially-completed', reason: 'axe failed', candidates: [{ detector: 'y' }] }) }
	], context);
	assert.equal(result.status, 'partially-completed'); // one module partial → run partial, honest
	assert.deepEqual(result.candidates, [{ detector: 'x' }, { detector: 'y' }]);
	assert.deepEqual(result.artifacts, ['art-1']);
	assert.deepEqual(result.metrics, { a: { elements: 10 } });
});

test('activity sink receives real lifecycle events only — initializing, running, terminal per module', async () => {
	const seen = [];
	const orch = createDomEngineOrchestrator({ activity: name => seen.push(name) });
	const context = { signal: new AbortController().signal };
	await orch.run([
		{ id: 'a', requires: [], run: () => done() }
	], context);
	assert.deepEqual(seen, ['dom:a:initializing', 'dom:a:running', 'dom:a:completed']);
});

test('unknown dependency ids are not phantom entries in result.modules (review WARN 2)', async () => {
	const orch = createDomEngineOrchestrator({});
	const context = { signal: new AbortController().signal };
	const result = await orch.run([
		{ id: 'a', requires: ['ghost'], run: () => done() }
	], context);
	assert.deepEqual(Object.keys(result.modules), ['a']);
	assert.equal(result.modules.a, 'skipped');
	assert.match(result.reasons.a, /unresolvable dependency: ghost/);
});

test('all modules skipped (budget) aggregates to partially-completed, empty run to skipped (review WARN 1, pinned)', async () => {
	let t = 1000;
	const orch = createDomEngineOrchestrator({ now: () => t });
	const context = { signal: new AbortController().signal, deadline: 5000 };
	const allSkipped = await orch.run([
		{ id: 'a', requires: [], run: () => { t = 9000; return done(); } },
		{ id: 'b', requires: [], run: () => done() }
	], context);
	assert.equal(allSkipped.modules.b, 'skipped');
	assert.equal(allSkipped.status, 'partially-completed', 'real modules existed but did not all complete');
	const empty = await orch.run([], context);
	assert.equal(empty.status, 'skipped', 'no modules selected at all');
	assert.deepEqual(empty.modules, {});
});

test('cycle members are reported once each, no duplicate unrunnable entries (review WARN 3a)', () => {
	const { order, unrunnable } = resolveOrder([
		{ id: 'a', requires: ['b', 'a'] }, // self + mutual: a→b, b→a
		{ id: 'b', requires: ['a'] },
		{ id: 'c', requires: [] }
	]);
	const ids = unrunnable.map(u => u.id);
	assert.equal(ids.filter(id => id === 'a').length, 1, `a reported once, got ${JSON.stringify(unrunnable)}`);
	assert.equal(ids.filter(id => id === 'b').length, 1, `b reported once, got ${JSON.stringify(unrunnable)}`);
	assert.ok(order.includes('c'));
});

test('shared-results rejection propagates the same error to every later provide, no retry (review WARN 4)', async () => {
	const shared = createSharedResults();
	const failure = new Error('inspection unavailable');
	await assert.rejects(shared.provide('inspectionResult', () => { throw failure; }), /inspection unavailable/);
	// Same error object identity: the first failure is the truth for the run.
	let caught = null;
	try { await shared.provide('inspectionResult', () => ({ elements: 42 })); } catch (e) { caught = e; }
	assert.equal(caught, failure);
});

test('concurrent provide() for the same name computes once (review WARN 4)', async () => {
	let invocations = 0;
	const shared = createSharedResults();
	const compute = async () => { invocations++; await new Promise(r => setTimeout(r, 5)); return { elements: 7 }; };
	const [first, second] = await Promise.all([
		shared.provide('inspectionResult', compute),
		shared.provide('inspectionResult', compute)
	]);
	assert.equal(invocations, 1);
	assert.equal(second, first);
});

test('latest() mutable slot: first read is undefined, later reads return the previous write (T3 snapshot slot)', () => {
	const shared = createSharedResults();
	const key = 'dom:snapshot-latest:https://x/p';
	assert.equal(shared.latest(key, { digest: 'a' }), undefined, 'first write returns no previous value');
	assert.equal(shared.latest(key, { digest: 'b' }).digest, 'a', 'second write returns the FIRST snapshot');
	assert.equal(shared.latest(key).digest, 'b', 'read without write returns the current latest');
	assert.equal(shared.latest(key, { digest: 'c' }).digest, 'b', 'third write returns the second');
	// Independent keys do not interfere.
	assert.equal(shared.latest('other', 1), undefined);
	// provide() cache and latest() slots are separate concerns.
	assert.equal(shared.provide('computed', () => 42) instanceof Promise, true);
	assert.equal(shared.latest('computed'), undefined, 'latest() does not see the provide() cache');
});
