'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';
import { NOISE_RULE_DEFAULTS, createNoiseRules } from './noiseRules.js';

test('default rules are data with ids, kinds, targets and descriptions', () => {
	for (const rule of NOISE_RULE_DEFAULTS) {
		assert.ok(rule.id);
		assert.ok(['ignore', 'normalize'].includes(rule.kind));
		assert.ok(rule.target);
		assert.ok(rule.description);
	}
	assert.ok(Object.isFrozen(NOISE_RULE_DEFAULTS));
});

test('appliedRules records which rules fired for a timestamp change', () => {
	const noise = createNoiseRules();
	const applied = noise.appliedRules({ attributeName: 'data-updated-at', value: '2026-11-25T10:00:00Z', previousValue: '2026-11-25T09:59:59Z' });
	assert.ok(applied.includes('timestamp-value'));
});

test('epoch-milliseconds and clock values normalize too', () => {
	const noise = createNoiseRules();
	assert.deepEqual(noise.appliedRules({ attributeName: 'data-ts', value: '1732512000000', previousValue: '1732511999000' }), ['timestamp-value']);
});

test('tracking attributes are ignored outright', () => {
	const noise = createNoiseRules();
	assert.equal(noise.isIgnored({ attributeName: 'data-gtm-id' }), true);
	assert.equal(noise.isIgnored({ attributeName: 'data-analytics-event' }), true);
	assert.equal(noise.isIgnored({ attributeName: 'href' }), false);
});

test('generated hash class values normalize but the class attribute survives', () => {
	const noise = createNoiseRules();
	const normalized = noise.normalize('css-1q2w3e4r5t');
	assert.equal(normalized, '<generated>');
	assert.equal(noise.normalize('btn-primary'), 'btn-primary');
});

test('loading-state attribute changes do not count as change', () => {
	const noise = createNoiseRules();
	const applied = noise.appliedRules({ attributeName: 'aria-busy', value: 'false', previousValue: 'true' });
	assert.ok(applied.length >= 1);
	const classApplied = noise.appliedRules({ attributeName: 'class', value: 'spinner is-loading', previousValue: '' });
	assert.ok(classApplied.length >= 1);
});

test('animation computed-style changes normalize with the rule recorded', () => {
	const noise = createNoiseRules();
	const applied = noise.appliedRules({ propertyName: 'transform', value: 'matrix(1, 0, 0, 1, 12, 0)', previousValue: 'matrix(1, 0, 0, 1, 0, 0)' });
	assert.ok(applied.includes('animation-style'));
	const still = noise.appliedRules({ propertyName: 'color', value: 'red', previousValue: 'blue' });
	assert.equal(still.length, 0);
});

test('custom rules replace defaults by id and append otherwise', () => {
	const noise = createNoiseRules({ custom: [
		{ id: 'timestamp-value', kind: 'ignore', target: 'text', description: 'overridden' },
		{ id: 'uuid-text', kind: 'normalize', target: 'text', description: 'uuids in text' },
	] });
	const override = noise.rules.find(r => r.id === 'timestamp-value');
	assert.equal(override.kind, 'ignore');
	assert.ok(noise.rules.find(r => r.id === 'uuid-text'));
	assert.equal(noise.rules.length, NOISE_RULE_DEFAULTS.length + 1);
});

test('non-matching changes apply no rules (honest silence)', () => {
	const noise = createNoiseRules();
	assert.deepEqual(noise.appliedRules({ attributeName: 'value', value: 'alice@example.com', previousValue: '' }), []);
});

test('appliedRules never throws on empty change objects', () => {
	const noise = createNoiseRules();
	assert.doesNotThrow(() => noise.appliedRules());
	assert.doesNotThrow(() => noise.appliedRules(null));
});
