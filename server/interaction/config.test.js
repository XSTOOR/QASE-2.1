/**
 * Unified interaction engine — config tests (#25073 Phase 1).
 * Run: node --test server/interaction/config.test.js
 */
'use strict';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	resolveInteractionConfig,
	resolveInteractionModeGate,
	mapLegacyInteractionEnv,
	INTERACTION_ENV_KEYS,
	INTERACTION_SCREENSHOT_MODES
} from './config.js';

test('defaults resolve with no invalid entries when env is empty', () => {
	const config = resolveInteractionConfig({});
	assert.equal(config.enabled, false);
	assert.equal(config.maxSteps, 200);
	assert.equal(config.stepTimeoutMs, 10000);
	assert.equal(config.pollIntervalMs, 250);
	assert.equal(config.retries, 1);
	assert.equal(config.keyBudget, 25);
	assert.equal(config.minIntervalMs, 1000);
	assert.equal(config.retentionPerRun, 50);
	assert.equal(config.screenshotMode, 'always');
	assert.equal(config.maxDurationMs, 120000);
	assert.equal(config.allowExternalNavigation, false);
	assert.equal(config.failurePolicy, 'continue');
	assert.deepEqual(config.invalid, []);
	assert.deepEqual(config.clamped, []);
});

test('literal true enables the master gate; anything else stays disabled (strict parser)', () => {
	assert.equal(resolveInteractionConfig({ QASE_INTERACTION_ENABLED: 'true' }).enabled, true);
	assert.equal(resolveInteractionConfig({ QASE_INTERACTION_ENABLED: 'TRUE' }).enabled, true);
	assert.equal(resolveInteractionConfig({ QASE_INTERACTION_ENABLED: '1' }).enabled, false);
	assert.equal(resolveInteractionConfig({ QASE_INTERACTION_ENABLED: 'yes' }).enabled, false);
	const bogus = resolveInteractionConfig({ QASE_INTERACTION_ENABLED: 'yes' });
	assert.equal(bogus.invalid.length, 1);
	assert.equal(bogus.invalid[0].key, 'QASE_INTERACTION_ENABLED');
});

test('int keys clamp to min/max with honest invalid + clamped notes', () => {
	const config = resolveInteractionConfig({
		QASE_INTERACTION_MAX_STEPS: '5000',
		QASE_INTERACTION_STEP_TIMEOUT_MS: '100',
		QASE_INTERACTION_RETRIES: '9'
	});
	assert.equal(config.maxSteps, 1000);
	assert.equal(config.stepTimeoutMs, 500);
	assert.equal(config.retries, 3);
	assert.ok(config.invalid.some(i => i.key === 'QASE_INTERACTION_MAX_STEPS'));
	assert.ok(config.invalid.some(i => i.key === 'QASE_INTERACTION_STEP_TIMEOUT_MS'));
	assert.ok(config.invalid.some(i => i.key === 'QASE_INTERACTION_RETRIES'));
	assert.ok(config.clamped.some(c => c.key === 'QASE_INTERACTION_MAX_STEPS' && c.from === 5000 && c.to === 1000));
	assert.ok(config.clamped.some(c => c.key === 'QASE_INTERACTION_STEP_TIMEOUT_MS' && c.from === 100 && c.to === 500));
});

test('non-integer values are invalid and fall back to defaults', () => {
	const config = resolveInteractionConfig({ QASE_INTERACTION_MAX_STEPS: 'many' });
	assert.equal(config.maxSteps, 200);
	assert.equal(config.invalid.length, 1);
	assert.match(config.invalid[0].reason, /expected an integer/);
});

test('screenshot mode validates against the enum', () => {
	assert.equal(resolveInteractionConfig({ QASE_INTERACTION_SCREENSHOT_MODE: 'failures' }).screenshotMode, 'failures');
	const bogus = resolveInteractionConfig({ QASE_INTERACTION_SCREENSHOT_MODE: 'sometimes' });
	assert.equal(bogus.screenshotMode, 'always'); // default
	assert.equal(bogus.invalid.length, 1);
	assert.ok(INTERACTION_SCREENSHOT_MODES.includes('off'));
});

test('catalogue covers every key the service reads', () => {
	const keys = INTERACTION_ENV_KEYS.map(k => k.key);
	for (const expected of [
		'QASE_INTERACTION_ENABLED', 'QASE_INTERACTION_MAX_STEPS', 'QASE_INTERACTION_STEP_TIMEOUT_MS',
		'QASE_INTERACTION_POLL_INTERVAL_MS', 'QASE_INTERACTION_RETRIES', 'QASE_INTERACTION_KEY_BUDGET',
		'QASE_INTERACTION_MIN_INTERVAL_MS', 'QASE_INTERACTION_RETENTION_PER_RUN', 'QASE_INTERACTION_SCREENSHOT_MODE',
		'QASE_INTERACTION_MAX_DURATION_MS', 'QASE_INTERACTION_ALLOW_EXTERNAL_NAVIGATION', 'QASE_INTERACTION_FAILURE_POLICY'
	]) assert.ok(keys.includes(expected), `missing ${expected}`);
});

test('per-mode gates resolve literal-true only', () => {
	assert.deepEqual(resolveInteractionModeGate('qa', { QASE_QA_INTERACTION_TESTS: 'true' }).enabled, true);
	assert.equal(resolveInteractionModeGate('sqa', { QASE_SQA_INTERACTION_TESTS: '1' }).enabled, false);
	assert.equal(resolveInteractionModeGate('founder', {}).enabled, false);
	assert.equal(resolveInteractionModeGate('unknown-mode', {}).enabled, false);
});

test('legacy Safari/Edge families map read-only into the unified shape', () => {
	const { env, carried } = mapLegacyInteractionEnv({
		QASE_SAFARI_INTERACTION_ENABLE: 'true',
		QASE_SAFARI_INTERACTION_MAX_STEPS: '150',
		QASE_EDGE_INTERACTION_STEP_TIMEOUT_MS: '8000'
	});
	assert.equal(env.QASE_INTERACTION_ENABLED, 'true');
	assert.equal(env.QASE_INTERACTION_MAX_STEPS, '150');
	assert.equal(env.QASE_INTERACTION_STEP_TIMEOUT_MS, '8000');
	assert.equal(carried, 3);
	// unified keys win over legacy when both set
	const both = mapLegacyInteractionEnv({
		QASE_SAFARI_INTERACTION_MAX_STEPS: '150',
		QASE_INTERACTION_MAX_STEPS: '99'
	});
	assert.equal(both.env.QASE_INTERACTION_MAX_STEPS, '99');
});
