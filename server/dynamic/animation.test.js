/**
 * Unit tests for Phase 8.4 animation lifecycle + monitor.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { ANIMATION_SCRIPT, CSS_DECLARED_SCRIPT } from './animationScripts.js';
import { fromWaapiAnimation, fromCdpEvent, fromCompletionEvent, detectNeverStarted, mergeAnimationRecords, deriveAnimationLifecycle, ANIMATION_LIFECYCLE, DEFAULT_ANIMATION_LIMITS } from './animationLifecycle.js';
import { createAnimationMonitor, PASSIVE_FORBIDDEN_CDP } from './animation.js';

// ---- script hygiene ----

test('ANIMATION_SCRIPT is self-contained, __qase-prefixed, double-install guarded', () => {
	assert.ok(!/\bimport\s*\(/.test(ANIMATION_SCRIPT));
	assert.ok(!/\brequire\s*\(/.test(ANIMATION_SCRIPT));
	assert.match(ANIMATION_SCRIPT, /window\.__qaseAnimWatch/);
	assert.match(ANIMATION_SCRIPT, /already:\s*true/);
	assert.match(ANIMATION_SCRIPT, /getAnimations/);
	assert.match(ANIMATION_SCRIPT, /transitionend/);
	assert.match(ANIMATION_SCRIPT, /animationend/);
	assert.match(ANIMATION_SCRIPT, /animationcancel/);
	new Function(ANIMATION_SCRIPT);
});

test('ANIMATION_SCRIPT never mutates animations (no pause/cancel/seek/finish calls)', () => {
	// Reads (currentTime: typeof anim.currentTime === 'number') are passive;
	// mutations assign TO animation properties.
	const stripped = ANIMATION_SCRIPT
		.replace(/currentTime: typeof anim\.currentTime === 'number' \? anim\.currentTime : null/, '')
		.replace(/startTime: typeof anim\.startTime === 'number' \? anim\.startTime : null/, '')
		.replace(/playbackRate: typeof anim\.playbackRate === 'number' \? anim\.playbackRate : null/, '');
	for (const verb of ['\\.pause\\(', '\\.cancel\\(', '\\.finish\\(', 'currentTime\\s*=', 'playbackRate\\s*=', 'seek']) {
		assert.ok(!new RegExp(verb).test(stripped), `forbidden: ${verb}`);
	}
});

test('CSS_DECLARED_SCRIPT is self-contained and reads only computed styles', () => {
	assert.ok(!/\bimport\s*\(/.test(CSS_DECLARED_SCRIPT));
	assert.ok(!/\\.style\\./.test(CSS_DECLARED_SCRIPT.replace(/getComputedStyle/g, '')), 'no direct style writes');
	assert.match(CSS_DECLARED_SCRIPT, /animation-name/);
	assert.match(CSS_DECLARED_SCRIPT, /transition-property/);
	new Function(CSS_DECLARED_SCRIPT);
});

// ---- record derivation ----

test('fromWaapiAnimation: finite animation → running; infinite → running-indefinitely; finished → finished', () => {
	const target = { fingerprint: 'div#spin|spinner', tag: 'div', id: 'spin' };
	const finite = fromWaapiAnimation({ type: 'waapi', playState: 'running', currentTime: 100, target, timing: { duration: 300, iterations: 1 } }, { runId: 'r1' });
	assert.equal(finite.animationState, 'running');
	assert.equal(finite.animationType, 'waapi');
	assert.equal(finite.runId, 'r1');
	const infinite = fromWaapiAnimation({ type: 'waapi', playState: 'running', target, timing: { duration: 1200, iterations: Infinity } }, {});
	assert.equal(infinite.animationState, 'running-indefinitely');
	const finished = fromWaapiAnimation({ type: 'waapi', playState: 'finished', target, timing: { duration: 300 } }, {});
	assert.equal(finished.animationState, 'finished');
});

test('fromCdpEvent maps payload + resolved target; id preserved', () => {
	const record = fromCdpEvent(
		{ id: 'anim-1', type: 'animationStarted', name: 'spin', source: { backendNodeId: 7, duration: 300, iterations: Infinity } },
		{ resolvedTarget: { fingerprint: 'div#spin|spinner' }, runId: 'r1' },
	);
	assert.equal(record.animationId, 'cdp:anim-1');
	assert.equal(record.animationType, 'cdp');
	assert.equal(record.targetFingerprint, 'div#spin|spinner');
	assert.equal(record.timing.iterations, 'Infinity', 'infinite normalized to a serializable string');
});

test('fromCompletionEvent maps transitionend→finished, animationcancel→canceled-by-app', () => {
	const target = { fingerprint: 'div#panel|panel' };
	const transition = fromCompletionEvent({ kind: 'transitionend', propertyName: 'opacity', target, timestamp: 1000 }, {});
	assert.equal(transition.animationState, 'finished');
	assert.equal(transition.animationType, 'css-transition');
	assert.equal(transition.propertyName, 'opacity');
	const canceled = fromCompletionEvent({ kind: 'animationcancel', animationName: 'slide-in', target, timestamp: 1200 }, {});
	assert.equal(canceled.animationState, 'canceled-by-app');
});

test('detectNeverStarted flags declared-but-never-running animations past the grace window', () => {
	const declared = [
		{ fingerprint: 'div#spin|spinner', animationName: 'spin', transitionProperty: null, declared: {} },
		{ fingerprint: 'div#dead|dead-zone', animationName: 'fancy-entrance', transitionProperty: null, declared: {} },
	];
	const observed = [{ targetFingerprint: 'div#spin|spinner' }];
	const flags = detectNeverStarted({ declared, observed, timeoutMs: 1000, declaredAt: 5000, now: 8000 });
	assert.equal(flags.length, 1, 'spinner observed; dead-zone flagged');
	assert.equal(flags[0].animationState, 'never-started');
	assert.match(flags[0].reason, /not observed running within 1000ms/);
	// Inside the grace window → no flags.
	assert.equal(detectNeverStarted({ declared, observed, timeoutMs: 10000, declaredAt: 5000, now: 6000 }).length, 0);
});

test('mergeAnimationRecords: last observation wins per animation id', () => {
	const records = [
		{ animationId: 'a', animationState: 'running', observedAt: 1000 },
		{ animationId: 'a', animationState: 'finished', observedAt: 2000 },
		{ animationId: 'b', animationState: 'running', observedAt: 1500 },
	];
	const merged = mergeAnimationRecords(records);
	assert.equal(merged.length, 2);
	assert.equal(merged.find(r => r.animationId === 'a').animationState, 'finished');
});

test('deriveAnimationLifecycle unions sources with an honest summary', () => {
	const { records, neverStarted, summary } = deriveAnimationLifecycle({
		waapiPolls: [{ supported: true, animations: [{ type: 'waapi', playState: 'running', target: { fingerprint: 'f1' }, timing: { duration: 100, iterations: Infinity } }] }],
		cdpEvents: [{ id: 'x', type: 'animationStarted', source: {}, resolvedTarget: { fingerprint: 'f2' } }],
		completionEvents: [{ kind: 'transitionend', propertyName: 'opacity', target: { fingerprint: 'f3' }, timestamp: 1 }],
		declaredNodes: [{ fingerprint: 'f4', animationName: 'ghost', transitionProperty: null }],
		limits: { neverStartedTimeoutMs: 100, maxAnimationRecords: 500 },
		context: { declaredAt: 0, runId: 'r1' },
	});
	assert.ok(records.length >= 3, `waapi + cdp + completion records (got ${records.length})`);
	assert.equal(summary.cdpEvents, 1);
	assert.equal(summary.completionEvents, 1);
	assert.equal(summary.runningIndefinitely, 1);
});

test('enums frozen; forbidden CDP mutations listed', () => {
	assert.equal(Object.isFrozen(ANIMATION_LIFECYCLE), true);
	assert.ok(ANIMATION_LIFECYCLE.includes('never-started'));
	assert.ok(ANIMATION_LIFECYCLE.includes('running-indefinitely'));
	assert.equal(Object.isFrozen(DEFAULT_ANIMATION_LIMITS), true);
	assert.ok(PASSIVE_FORBIDDEN_CDP.includes('Animation.setPaused'));
	assert.ok(PASSIVE_FORBIDDEN_CDP.includes('Animation.seekAnimations'));
});

// ---- monitor ----

function stubCdpManager({ subscribeOk = true, events = [] } = {}) {
	const calls = { subscribe: 0, unsubscribe: 0, withDomain: 0 };
	const handlers = [];
	return {
		calls,
		available: () => true,
		subscribe: (page, event, handler) => {
			calls.subscribe += 1;
			handlers.push({ event, handler });
			for (const evt of events) handler(evt);
			return subscribeOk;
		},
		unsubscribe: (page, event, handler) => { calls.unsubscribe += 1; },
		withDomain: async () => { calls.withDomain += 1; return { status: 'completed', result: 'ok' }; },
		__fire: (event, payload) => { for (const h of handlers.filter(h => h.event === event)) h.handler(payload); },
	};
}

function stubAnimationPage({ pollResult, completions = [], declared = { nodes: [] } } = {}) {
	return {
		url: () => 'https://x.test/',
		evaluate: async (fn) => {
			if (typeof fn !== 'function') return fn;
			const source = fn.toString();
			if (source.includes('__qaseAnimWatch')) {
				const window = { __qaseAnimWatch: { poll: () => pollResult, read: () => ({ completed: completions }), state: () => ({}) } };
				return (new Function('window', `return (${source})()`))(window);
			}
			return declared;
		},
	};
}

test('monitor: start installs watch, enables CDP domain, harvest unions sources, dispose unsubscribes', async () => {
	const cdp = stubCdpManager();
	const page = stubAnimationPage({
		pollResult: { supported: true, animations: [{ type: 'waapi', playState: 'running', target: { fingerprint: 'f1' }, timing: { duration: 100, iterations: Infinity } }] },
	});
	const monitor = createAnimationMonitor({ page, session: { runId: 'r1' }, cdp });
	const startResult = await monitor.start();
	assert.equal(startResult.status, 'completed');
	assert.equal(startResult.cdpStatus, 'completed');
	// animationWatchInstalled/waapiSupported reflect the STUB install result,
	// not the real script (the stub page returns the watch object directly).
	cdp.__fire('Animation.animationStarted', { id: 'anim-9', type: 'animationStarted', source: {} });
	const harvest = await monitor.harvest();
	assert.equal(harvest.status, 'completed');
	assert.ok(harvest.records.length >= 2, 'waapi + cdp records');
	assert.equal(harvest.summary.cdpEvents, 1);
	monitor.dispose();
	assert.equal(cdp.calls.unsubscribe, 3, 'all three CDP subscriptions removed on dispose');
	// After dispose, harvest is skipped honestly.
	assert.equal((await monitor.harvest()).status, 'skipped');
});

test('monitor without CDP manager: honest skip reason, WAAPI still works', async () => {
	const page = stubAnimationPage({ pollResult: { supported: false, animations: [] } });
	const monitor = createAnimationMonitor({ page });
	const startResult = await monitor.start();
	assert.equal(startResult.status, 'completed');
	assert.equal(startResult.cdpStatus, 'skipped');
	assert.match(startResult.cdpReason, /No CDP manager/);
	const harvest = await monitor.harvest();
	assert.equal(harvest.status, 'completed');
	assert.ok(harvest.summary.waapiSources === 0, 'unsupported WAAPI → zero polls counted');
});

test('monitor: page errors surface as failed, never a throw', async () => {
	const page = { url: () => 'x', evaluate: async () => { throw new Error('browser gone'); } };
	const monitor = createAnimationMonitor({ page });
	assert.equal((await monitor.start()).status, 'failed');
	assert.equal((await monitor.harvest()).status, 'failed');
});
