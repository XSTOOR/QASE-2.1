/**
 * Unit tests for Phase 8.5: components, network correlation, rendering
 * defects, stuck states. Pure-function tests only; browser-gated tests live
 * in componentsNetwork.browser.test.js.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	COMPONENT_ARCHETYPES, COMPONENT_STATUSES, matchesArchetype, classifyComponents,
	validateComponent, getArchetype, DEFAULT_VISIBLE_WITHIN_MS,
} from './components.js';
import {
	correlateDelayedContent, plausibleRenderFor, isContentResponse,
	evaluateLoadingHealth, CORRELATION_WINDOW_MS,
} from './network.js';
import {
	detectFlicker, detectDisappearance, detectLayoutShift, detectPositionJump,
	detectEndState, detectPartialVisibility, analyzeRenderSamples,
} from './renderingDefects.js';
import {
	checkStuckLoading, checkRemainsHidden, checkRemainsDisabled,
	checkDetachedWhileObserved, checkIncompleteAnimation, deriveStuckStates,
} from './stuckStates.js';

function el(overrides = {}) {
	return {
		tag: 'div', id: null, classes: [], role: null, attributes: [],
		accessibleName: null, text: null, fingerprint: 'div||', ...overrides,
	};
}

test('components: registry is data-only, frozen, and every archetype carries trigger/closes', () => {
	assert.ok(COMPONENT_ARCHETYPES.length >= 10);
	for (const archetype of COMPONENT_ARCHETYPES) {
		assert.ok(archetype.id, 'id');
		assert.ok(archetype.detect, 'detect');
		assert.ok(archetype.trigger, 'trigger');
		assert.ok(archetype.closes, 'closes');
		assert.ok(['opens', 'passive'].includes(archetype.validatorKind));
		assert.ok(Object.isFrozen(archetype));
	}
	assert.equal(getArchetype('dropdown').id, 'dropdown');
	assert.equal(getArchetype('nope'), null);
});

test('components: matchesArchetype by role, aria, and class pattern', () => {
	assert.equal(matchesArchetype(el({ role: 'menu' }), getArchetype('menu')), true);
	assert.equal(matchesArchetype(el({ role: 'alert' }), getArchetype('menu')), false);
	assert.equal(matchesArchetype(el({ role: 'alert' }), getArchetype('notification')), true);
	const withExpanded = el({ attributes: [['aria-expanded', 'true']] });
	assert.equal(matchesArchetype(withExpanded, getArchetype('dropdown')), true);
	const byClass = el({ classes: ['options-list'] });
	assert.equal(matchesArchetype(byClass, getArchetype('dropdown')), true);
	const spinner = el({ classes: ['skeleton'] });
	assert.equal(matchesArchetype(spinner, getArchetype('loading-indicator')), true);
	// aria-busy is the loading archetype's aria token.
	assert.equal(matchesArchetype(el({ attributes: [['aria-busy', 'true']] }), getArchetype('loading-indicator')), true);
	// Pattern false-positives guard: 'menu' inside another word.
	assert.equal(matchesArchetype(el({ classes: ['document-menu-item'] }), getArchetype('menu')), true); // contains hyphen-bounded menu
	assert.equal(matchesArchetype(el({ classes: ['documentary'] }), getArchetype('menu')), false);
});

test('components: classifyComponents groups by archetype and records element→archetypes', () => {
	const elements = [
		el({ role: 'menu', fingerprint: 'f-menu' }),
		el({ role: 'dialog', fingerprint: 'f-modal' }),
		el({ tag: 'button', fingerprint: 'f-plain' }),
	];
	const result = classifyComponents(elements);
	assert.equal(result.matchedCount, 2);
	assert.equal(result.byArchetype.menu.length, 1);
	assert.equal(result.byArchetype.modal.length, 1);
	assert.equal(result.byArchetype.tab.length, 0);
	assert.equal(result.elementArchetypes['f-menu'][0], 'menu');
	// The plain button is honestly unmatched — nothing is invented.
	assert.equal(result.elementArchetypes['f-plain'], undefined);
});

test('components: validateComponent — in-time pass', () => {
	const record = validateComponent({
		archetype: getArchetype('dropdown'),
		element: el({ fingerprint: 'f-dd' }),
		outcome: { triggeredAtMs: 1000, appeared: true, appearedAtMs: 1250, triggerDispatched: true, contentPresent: true, closed: true },
		context: { sequence: 1, runId: 'r1' },
	});
	assert.equal(record.status, COMPONENT_STATUSES.VISIBLE_IN_TIME);
	assert.equal(record.responseLatencyMs, 250);
	assert.equal(record.runId, 'r1');
});

test('components: validateComponent — late beyond the window', () => {
	const late = validateComponent({
		archetype: getArchetype('dropdown'), element: el({}),
		outcome: { triggeredAtMs: 0, appeared: true, appearedAtMs: 5000, triggerDispatched: true, contentPresent: true },
		limits: { visibleWithinMs: 1500 },
	});
	assert.equal(late.status, 'late');
	assert.ok(late.reason.includes('beyond the expected'));
	assert.equal(late.responseLatencyMs, 5000);
});

test('components: statuses — never-appeared takes precedence when appeared=false', () => {
	const never = validateComponent({
		archetype: getArchetype('modal'), element: el({}),
		outcome: { appeared: false, appearedAtMs: null, triggerDispatched: true, contentPresent: null },
	});
	assert.equal(never.status, 'never-appeared');
	assert.ok(never.reason.includes('never appeared'));

	const missing = validateComponent({
		archetype: getArchetype('modal'), element: el({}),
		outcome: { appeared: true, appearedAtMs: 100, triggeredAtMs: 100, triggerDispatched: true, contentPresent: false },
	});
	assert.equal(missing.status, 'content-missing');

	const notInteractive = validateComponent({
		archetype: getArchetype('menu'), element: el({}),
		outcome: { triggerDispatched: false, triggerError: 'covered by overlay', appeared: false, appearedAtMs: null },
	});
	assert.equal(notInteractive.status, 'not-interactive');
	assert.ok(notInteractive.reason.includes('covered by overlay'));

	const neverClosed = validateComponent({
		archetype: getArchetype('modal'), element: el({}),
		outcome: { appeared: true, appearedAtMs: 100, triggeredAtMs: 100, triggerDispatched: true, contentPresent: true, closed: false },
		limits: { visibleWithinMs: 2000 },
	});
	assert.equal(neverClosed.status, 'never-closed');
});

test('components: default visible window constant exposed', () => {
	assert.equal(typeof DEFAULT_VISIBLE_WITHIN_MS, 'number');
	assert.ok(DEFAULT_VISIBLE_WITHIN_MS > 0);
});

// ---------------------------------------------------------------- network

function responseEntry(overrides = {}) {
	return { url: '/api/data', status: 200, method: 'GET', resourceType: 'xhr', ts: 1000, ...overrides };
}

test('network: isContentResponse filters status and resource type', () => {
	assert.equal(isContentResponse(responseEntry()), true);
	assert.equal(isContentResponse(responseEntry({ status: 500 })), false);
	assert.equal(isContentResponse(responseEntry({ resourceType: 'image' })), false);
	assert.equal(isContentResponse(responseEntry({ resourceType: 'fetch' })), true);
});

test('network: plausibleRenderFor finds the next group and honors the window', () => {
	const groups = [
		{ groupId: 'g1', startedAt: 900, container: 'A' },
		{ groupId: 'g2', startedAt: 1400, container: 'B' },
		{ groupId: 'g3', startedAt: 9000, container: 'B' },
	];
	const hit = plausibleRenderFor(1000, groups, { windowMs: 5000 });
	assert.equal(hit.group.groupId, 'g2');
	const expired = plausibleRenderFor(1000, groups.filter(g => g.groupId !== 'g2'), { windowMs: 2000 });
	assert.equal(expired.group, null);
	assert.equal(expired.reason, 'window-expired');
	const none = plausibleRenderFor(9500, groups, { windowMs: 1000 });
	assert.equal(none.group, null);
	assert.equal(none.reason, 'no-render-after-response');
});

test('network: plausibleRenderFor container matching with ambiguity recording', () => {
	const groups = [
		{ groupId: 'g1', startedAt: 1400, container: 'B' },
		{ groupId: 'g2', startedAt: 1600, container: null },
	];
	const mismatch = plausibleRenderFor(1000, groups, { containers: ['A'] });
	assert.equal(mismatch.group, null);
	assert.equal(mismatch.reason, 'container-mismatch');
	const unknown = plausibleRenderFor(1000, [{ groupId: 'g9', startedAt: 1400, container: null }], { containers: ['A'] });
	assert.equal(unknown.group.groupId, 'g9');
	assert.equal(unknown.ambiguous, true);
	const candidates = [{ groupId: 'g0', startedAt: 1400, container: 'B' }, { groupId: 'g3', startedAt: 1500, container: 'A' }];
	const matched = plausibleRenderFor(1000, candidates, { containers: ['A'] });
	assert.equal(matched.group.groupId, 'g3');
	assert.equal(matched.ambiguous, false);
});

test('network: correlateDelayedContent separates server-slow, frontend-slow, stuck, no-correlation', () => {
	const groups = [
		{ groupId: 'fast', startedAt: 1050, container: null },
		{ groupId: 'lag', startedAt: 3000, container: null },
	];
	const events = [
		responseEntry({ url: '/api/a', ts: 1000, requestStartedAt: 500 }), // server 500ms, render 50ms → correlated
		responseEntry({ url: '/api/slowserver', ts: 2500, requestStartedAt: 0 }), // response 2500ms → server-slow
	];
	const result = correlateDelayedContent({ logEvents: events, groups, thresholds: { slowResponseMs: 1000, slowRenderMs: 600 } });
	const byUrl = Object.fromEntries(result.correlations.map(c => [c.url, c]));
	assert.equal(byUrl['/api/a'].classification, 'correlated');
	assert.equal(byUrl['/api/a'].render.groupId, 'fast');
	assert.equal(byUrl['/api/slowserver'].classification, 'server-slow');
	assert.equal(result.summary.correlated, 2);
	assert.equal(result.summary.serverSlow, 1);
	assert.equal(result.summary.frontendSlow, 0);
});

test('network: frontend-slow when response fast but render late', () => {
	const groups = [{ groupId: 'lag', startedAt: 3000, container: null }];
	const events = [responseEntry({ url: '/api/c', ts: 1000, requestStartedAt: 800 })];
	const result = correlateDelayedContent({ logEvents: events, groups, thresholds: { slowResponseMs: 1000, slowRenderMs: 600 } });
	assert.equal(result.correlations[0].classification, 'frontend-slow');
	assert.equal(result.summary.frontendSlow, 1);
	assert.equal(result.correlations[0].renderLatencyMs, 2000);
});

test('network: stuck when response ok but no render follows', () => {
	const events = [responseEntry({ url: '/api/d', ts: 1000 })];
	const result = correlateDelayedContent({ logEvents: events, groups: [], windowMs: 4000 });
	assert.equal(result.correlations[0].classification, 'stuck');
	assert.equal(result.summary.stuck, 1);
	assert.ok(result.correlations[0].reason.includes('no UI update followed'));
});

test('network: container-mismatch is honest no-correlation, not stuck', () => {
	const groups = [{ groupId: 'other', startedAt: 1200, container: 'OTHER' }];
	const events = [responseEntry({ url: '/api/e', ts: 1000, containers: ['TARGET'] })];
	const result = correlateDelayedContent({ logEvents: events, groups, windowMs: 4000 });
	assert.equal(result.correlations[0].classification, 'no-correlation');
	assert.ok(result.correlations[0].reason.includes('later interaction'));
});

test('network: failed responses are recorded as response-failed', () => {
	const events = [responseEntry({ url: '/api/fail', status: 500, ts: 1000 })];
	const result = correlateDelayedContent({ logEvents: events, groups: [] });
	assert.equal(result.correlations[0].classification, 'response-failed');
	assert.equal(result.summary.failedResponses, 1);
});

test('network: bad input returns a zeroed honest summary', () => {
	const result = correlateDelayedContent({});
	assert.deepEqual(result.summary, { correlated: 0, serverSlow: 0, frontendSlow: 0, stuck: 0, noCorrelation: 0, failedResponses: 0, skipped: 0 });
	assert.equal(CORRELATION_WINDOW_MS, 5000);
});

test('network: evaluateLoadingHealth — legitimate wait vs stuck vs waiting', () => {
	const now = 20_000;
	const legit = evaluateLoadingHealth({
		loadingObservation: { presentSince: 10_000, busyAria: 'true', classes: ['spinner'] },
		inflight: { count: 2, oldestTs: 19_500 },
		now,
	});
	assert.equal(legit.classification, 'legitimate-wait');
	assert.ok(legit.reason.includes('request(s) in flight'));

	const waiting = evaluateLoadingHealth({ loadingObservation: { presentSince: 18_000 }, inflight: null, now });
	assert.equal(waiting.classification, 'waiting');

	const stuck = evaluateLoadingHealth({ loadingObservation: { presentSince: 10_000 }, inflight: { count: 0 }, now, thresholds: { stuckMs: 8000 } });
	assert.equal(stuck.classification, 'stuck-no-request');
	assert.ok(stuck.reason.includes('stuck'));

	const afterFailure = evaluateLoadingHealth({ loadingObservation: { presentSince: 10_000 }, inflight: { count: 0 }, failedResponses: [{ url: '/api/x', ts: 11_000 }], now });
	assert.equal(afterFailure.classification, 'stuck-after-failure');
});

// ------------------------------------------------------- rendering defects

function sample(t, visible, extra = {}) {
	return { t, visible, opacity: visible ? 1 : 0, visibility: 'visible', rect: { x: 10, y: 100, width: 50, height: 20 }, ...extra };
}

test('rendering: flicker detection counts sustained toggles honestly', () => {
	const stable = [sample(0, true), sample(150, true), sample(300, true)];
	assert.equal(detectFlicker(stable).flicker, false);
	const flicker = [sample(0, true), sample(150, false), sample(300, true), sample(450, false)];
	const result = detectFlicker(flicker);
	assert.equal(result.flicker, true);
	assert.equal(result.toggles, 3);
	assert.ok(result.reason.includes('flicker'));
	assert.equal(detectFlicker([]).flicker, false);
});

test('rendering: disappearance detected only when sustained, with animation id', () => {
	const gone = [sample(0, true), sample(150, true), sample(300, false), sample(450, false)];
	const result = detectDisappearance(gone, [{ animationId: 'cdp:42', animationState: 'running' }]);
	assert.equal(result.type, 'unexpected-disappearance');
	assert.equal(result.animationId, 'cdp:42');
	// One transient toggle is not a disappearance.
	const transient = [sample(0, true), sample(150, false), sample(300, true)];
	assert.equal(detectDisappearance(transient, []), null);
	// Never visible at all → not "disappeared".
	const never = [sample(0, false), sample(150, false)];
	assert.equal(detectDisappearance(never, []), null);
});

test('rendering: layout shift from rect drift, wrong position only without transition', () => {
	const shift = [sample(0, true), sample(150, true, { rect: { x: 10, y: 160, width: 50, height: 20 } }), sample(300, true, { rect: { x: 10, y: 160, width: 50, height: 20 } })];
	assert.equal(detectLayoutShift(shift).type, 'layout-shift');
	assert.ok(detectLayoutShift(shift).driftPx >= 60);
	const noShift = [sample(0, true), sample(150, true, { rect: { x: 10, y: 112, width: 50, height: 20 } })];
	assert.equal(detectLayoutShift(noShift, { layoutShiftPx: 24 }), null);

	const jump = [sample(0, true), sample(150, true, { rect: { x: 200, y: 100, width: 50, height: 20 } })];
	assert.equal(detectPositionJump(jump, [], { positionJumpPx: 80 }).type, 'wrong-position');
	const withTransition = [{ transitionProperty: 'left', transitionDuration: '0.2s' }];
	assert.equal(detectPositionJump(jump, withTransition, { positionJumpPx: 80 }), null);
});

test('rendering: end-state and partial visibility checks', () => {
	const ok = detectEndState({ declaredProperty: 'opacity', declaredEndValue: '1', computedValue: '1' });
	assert.equal(ok, null);
	const numeric = detectEndState({ declaredProperty: 'opacity', declaredEndValue: '1', computedValue: '0.999999' });
	assert.equal(numeric, null);
	const bad = detectEndState({ declaredProperty: 'opacity', declaredEndValue: '1', computedValue: '0.4' });
	assert.equal(bad.type, 'partially-transitioned-end-state');
	assert.ok(bad.reason.includes('0.4'));

	const hidden = detectPartialVisibility(sample(0, true, { opacity: 0.8, visibility: 'hidden' }));
	assert.equal(hidden.type, 'element-partially-visible');
	assert.ok(hidden.reason.includes('visibility:hidden'));
	const clipped = detectPartialVisibility(sample(0, true, { rect: { x: 0, y: 0, width: 2000, height: 20 } }));
	assert.ok(clipped.reason.includes('exceeds viewport'));
	const fine = detectPartialVisibility(sample(0, true));
	assert.equal(fine, null);
});

test('rendering: analyzeRenderSamples combines detectors and honors noise exclusion', () => {
	const excluded = analyzeRenderSamples({ samples: [sample(0, true)], excludedByNoise: true });
	assert.equal(excluded.status, 'skipped');
	assert.ok(excluded.reason.includes('noise filter'));

	const clean = analyzeRenderSamples({ samples: [sample(0, true), sample(150, true)] });
	assert.equal(clean.defects.length, 0);
	assert.ok(clean.reason.includes('No rendering defects'));

	const messy = analyzeRenderSamples({
		samples: [sample(0, true), sample(150, false), sample(300, true), sample(450, false), sample(600, false)],
		animationEvents: [{ animationId: 'a:1', animationState: 'running' }],
		context: { runId: 'r1', elementFingerprint: 'f-el' },
	});
	assert.ok(messy.defects.some(d => d.type === 'flicker'));
	assert.ok(messy.defects.some(d => d.type === 'unexpected-disappearance'));
	assert.equal(messy.sampleCount, 5);
});

// ------------------------------------------------------------ stuck states

test('stuck: stuck-loading derived from loading health, legitimate waits not flagged', () => {
	const stuck = checkStuckLoading({ observation: { presentSince: 0 }, inflight: { count: 0 }, now: 20_000, limits: { stuckLoadingMs: 8000 } });
	assert.equal(stuck.type, 'stuck-loading');
	const legit = checkStuckLoading({ observation: { presentSince: 0 }, inflight: { count: 1, oldestTs: 19_000 }, now: 20_000 });
	assert.equal(legit, null);
	const waiting = checkStuckLoading({ observation: { presentSince: 19_000 }, inflight: null, now: 20_000 });
	assert.equal(waiting, null);
});

test('stuck: remains-hidden after successful response, honors grace window', () => {
	const responses = [{ url: '/api/data', status: 200, ts: 1000 }];
	const flagged = checkRemainsHidden({ observation: { visible: false, hiddenSince: 500 }, responses, now: 3000 });
	assert.equal(flagged.type, 'remains-hidden-after-successful-response');
	const grace = checkRemainsHidden({ observation: { visible: false, hiddenSince: 500 }, responses, now: 1200 });
	assert.equal(grace, null);
	const noResponse = checkRemainsHidden({ observation: { visible: false, hiddenSince: 500 }, responses: [], now: 5000 });
	assert.equal(noResponse, null);
});

test('stuck: remains-disabled after response', () => {
	const responses = [{ url: '/api/data', status: 200, ts: 1000 }];
	const flagged = checkRemainsDisabled({ observation: { enabled: false, disabledSince: 500 }, responses, now: 4000 });
	assert.equal(flagged.type, 'remains-disabled-after-response');
	const notDisabled = checkRemainsDisabled({ observation: { enabled: true }, responses, now: 4000 });
	assert.equal(notDisabled, null);
});

test('stuck: detached-while-observed from lifecycle records', () => {
	const lifecycle = [
		{ elementFingerprint: 'f-observed', events: [{ type: 'removed' }], timestamp: 1000 },
		{ elementFingerprint: 'f-other', events: [{ type: 'removed' }], timestamp: 1000 },
		{ elementFingerprint: 'f-observed-2', events: [{ type: 'became-visible' }], timestamp: 1000 },
	];
	const records = checkDetachedWhileObserved({ lifecycleRecords: lifecycle, observedFingerprints: ['f-observed', 'f-observed-2'] });
	assert.equal(records.length, 1);
	assert.equal(records[0].elementFingerprint, 'f-observed');
});

test('stuck: incomplete animation from records, never-started and end-state checks', () => {
	const records = checkIncompleteAnimation({
		animationRecords: [{ targetFingerprint: 'f-a', animationId: 'a:1', animationState: 'never-started' }],
		neverStarted: [{ targetFingerprint: 'f-b', animationId: 'never:f-b', reason: 'Declared animation not observed.' }],
		observedFingerprints: ['f-a', 'f-b'],
		endStateChecks: [{ elementFingerprint: 'f-c', property: 'opacity', reached: false, reason: 'opacity computed 0.4' }],
	});
	assert.equal(records.length, 3);
	assert.equal(records[0].animationState, 'never-started');
	assert.equal(records[2].animationState, 'end-state-not-reached');
});

test('stuck: deriveStuckStates aggregates every check with evidence', () => {
	const records = deriveStuckStates({
		loadingObservations: [{ presentSince: 0 }],
		inflight: { count: 0 },
		responses: [{ url: '/api/x', status: 200, ts: 1000 }],
		lifecycleRecords: [{ elementFingerprint: 'f-1', events: [{ type: 'removed' }] }],
		animationRecords: [{ targetFingerprint: 'f-1', animationId: 'a:9', animationState: 'never-started' }],
		observedFingerprints: ['f-1'],
		now: 20_000,
	});
	const types = records.map(r => r.type);
	assert.ok(types.includes('stuck-loading'));
	assert.ok(types.includes('detached-while-observed'));
	assert.ok(types.includes('incomplete-animation-state'));
	// Empty input → no invented records.
	assert.deepEqual(deriveStuckStates({}), []);
});

test('network: short observation window is pending (no-correlation), never fabricated stuck', () => {
	// #22500 review finding: "no update within 5000ms" requires actually
	// observing ~stuckMs after the response. A 1100ms observation after the
	// response must NOT be classified stuck.
	const events = [responseEntry({ url: '/api/short-window', ts: 1000 })];
	const short = correlateDelayedContent({ logEvents: events, groups: [], windowMs: 5000, observedUntil: 2100 });
	assert.equal(short.correlations[0].classification, 'no-correlation');
	assert.ok(short.correlations[0].reason.includes('shorter than the stuck threshold'), short.correlations[0].reason);
	assert.equal(short.summary.stuck, 0);

	// Same scene observed long enough stays stuck (the original contract).
	const long = correlateDelayedContent({ logEvents: events, groups: [], windowMs: 5000, observedUntil: 1000 + 4100 });
	assert.equal(long.correlations[0].classification, 'stuck');
	assert.equal(long.summary.stuck, 1);

	// No observedUntil (legacy callers) keeps the prior behavior.
	const legacy = correlateDelayedContent({ logEvents: events, groups: [] });
	assert.equal(legacy.correlations[0].classification, 'stuck');
});
