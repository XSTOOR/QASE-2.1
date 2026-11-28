/**
 * Unit tests for Phase 8.2 dynamic noise filtering.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDynamicNoiseFilter, parseCustomNoiseRules, NEVER_IGNORE_SIGNALS, DYNAMIC_NOISE_DEFAULTS } from './noiseFilter.js';

function context(overrides = {}) {
	return {
		record: { target: { classes: [], attributes: [], fingerprint: 'div#x' }, oldValue: '', attributeName: null },
		group: null,
		element: null,
		lifecycle: null,
		...overrides,
	};
}

test('loading-indicator rule ignores spinner churn and records the rule id', () => {
	const filter = createDynamicNoiseFilter();
	const result = filter.evaluate(context({ record: { target: { classes: ['spinner'], attributes: [], fingerprint: 'div#sp' }, attributeName: 'class' } }));
	assert.equal(result.ignored, true);
	assert.ok(result.appliedRuleIds.includes('loading-indicator'));
});

test('aria-busy element churn is ignored with the rule recorded', () => {
	const filter = createDynamicNoiseFilter();
	const result = filter.evaluate(context({ element: { classes: [], attributes: [['aria-busy', 'true']] } }));
	assert.equal(result.ignored, true);
	assert.ok(result.appliedRuleIds.includes('loading-indicator'));
});

test('live region text updates are ignored (live-counter rule)', () => {
	const filter = createDynamicNoiseFilter();
	const result = filter.evaluate(context({
		element: { classes: ['counter'], attributes: [['aria-live', 'polite'], ['role', 'status']] },
	}));
	assert.equal(result.ignored, true);
	assert.ok(result.appliedRuleIds.includes('live-counter'));
});

test('carousel churn is ignored', () => {
	const filter = createDynamicNoiseFilter();
	const result = filter.evaluate(context({ record: { target: { classes: ['carousel-slide'], attributes: [], fingerprint: 'div#c' }, attributeName: 'class' } }));
	assert.equal(result.ignored, true);
	assert.ok(result.appliedRuleIds.includes('carousel-rotation'));
});

test('timestamp text updates are ignored, normal content updates are NOT', () => {
	const filter = createDynamicNoiseFilter();
	const timeCtx = context({ record: { oldValue: '12:30', target: { text: '12:31', classes: [], attributes: [] } } });
	const timeResult = filter.evaluate(timeCtx);
	assert.equal(timeResult.ignored, true);
	assert.ok(timeResult.appliedRuleIds.includes('timestamp-text'));
	const contentResult = filter.evaluate(context({ record: { oldValue: 'Order received', target: { text: 'Order failed', classes: [], attributes: [] } } }));
	assert.equal(contentResult.ignored, false, 'genuine content change is never ignored');
});

test('NEVER-IGNORE: element disappearance is never ignored even when a noise rule matches', () => {
	const filter = createDynamicNoiseFilter();
	const result = filter.evaluate(context({
		record: { target: { classes: ['carousel-slide'], attributes: [], fingerprint: 'div#c' }, attributeName: 'class' },
		lifecycle: { events: [{ type: 'removed' }] },
	}));
	assert.equal(result.ignored, false, 'disappearance beats the carousel rule');
	assert.ok(result.neverIgnore.includes('element-disappearance'));
});

test('NEVER-IGNORE: stuck loading, failed interaction, broken navigation all override noise', () => {
	const filter = createDynamicNoiseFilter();
	for (const signal of [{ stuck: true }, { failedInteraction: true }, { brokenNavigation: true }]) {
		const result = filter.evaluate(context({ record: { target: { classes: ['spinner'], attributes: [] } }, ...signal }));
		assert.equal(result.ignored, false, JSON.stringify(signal));
	}
});

test('custom rule with a new id is appended and applies', () => {
	const filter = createDynamicNoiseFilter({
		custom: [{ id: 'ad-slot', kind: 'ignore', target: 'element', pattern: 'ads', description: 'ad slot churn', test: ({ record }) => (record?.target?.classes ?? []).some(c => c === 'ad-slot') }],
	});
	const result = filter.evaluate(context({ record: { target: { classes: ['ad-slot'], attributes: [] } } }));
	assert.equal(result.ignored, true);
	assert.ok(result.appliedRuleIds.includes('ad-slot'));
});

test('custom rule replaces a same-id default but cannot defeat never-ignore invariants', () => {
	const filter = createDynamicNoiseFilter({
		custom: [{ id: 'carousel-rotation', kind: 'ignore', target: 'element', pattern: 'x', description: 'replaced', test: () => false }],
	});
	const result = filter.evaluate(context({ record: { target: { classes: ['carousel'], attributes: [] } } }));
	assert.equal(result.appliedRuleIds.includes('carousel-rotation'), false, 'default predicate replaced');
	// never-ignore still fires for disappearance
	const disappearance = filter.evaluate(context({ record: { target: { classes: ['carousel'], attributes: [] } }, lifecycle: { events: [{ type: 'removed' }] } }));
	assert.equal(disappearance.ignored, false);
});

test('parseCustomNoiseRules: valid JSON array passes, invalid returns null', () => {
	assert.deepEqual(parseCustomNoiseRules('[]'), []);
	const parsed = parseCustomNoiseRules(JSON.stringify([{ id: 'x', kind: 'ignore', target: 'element' }]));
	assert.equal(parsed.length, 1);
	assert.equal(parseCustomNoiseRules('not json'), null);
	assert.equal(parseCustomNoiseRules('{"a":1}'), null, 'object, not array → null');
	assert.equal(parseCustomNoiseRules(null), null);
});

test('enums are frozen and documented', () => {
	assert.equal(Object.isFrozen(NEVER_IGNORE_SIGNALS), true);
	assert.equal(Object.isFrozen(DYNAMIC_NOISE_DEFAULTS), true);
	assert.ok(NEVER_IGNORE_SIGNALS.length >= 4);
});
