/**
 * Edge Phase 08 tests — interaction configuration (ticket #24489).
 * EDGE-ICF-001..009. Pure unit tests over resolveEdgeInteractionConfig /
 * resolveEdgeInteractionReadiness with injectable env objects.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
	resolveEdgeInteractionConfig,
	resolveEdgeInteractionReadiness,
	EDGE_INTERACTION_ENV_KEYS,
	EDGE_SCREENSHOT_MODES,
	EDGE_INTERACTION_MODES,
	EDGE_INTERACTION_CONFIG_VERSION,
} from './interactionConfig.js';

describe('EDGE-ICF · interaction config (unit)', () => {

	test('EDGE-ICF-001: defaults are safe — master gate OFF, bounded values, failures screenshots', () => {
		const config = resolveEdgeInteractionConfig({});
		assert.equal(config.enabled, false, 'master gate defaults off');
		assert.equal(config.maxSteps, 200);
		assert.equal(config.stepTimeoutMs, 10000);
		assert.equal(config.pollIntervalMs, 250);
		assert.equal(config.retries, 1);
		assert.equal(config.retentionPerRun, 50);
		assert.equal(config.screenshotMode, 'failures');
		assert.equal(config.allowExternalNavigation, false, 'external navigation refused by default');
		assert.equal(config.keyBudget, 25);
		assert.equal(config.minIntervalMs, 1000);
		assert.equal(config.sensitive.dryRun, false);
		assert.equal(config.sensitive.confirmationRequired, true);
		assert.deepEqual(config.invalid, []);
		assert.deepEqual(config.clamped, []);
	});

	test('EDGE-ICF-002: master gate requires the EXACT literal "true"', () => {
		assert.equal(resolveEdgeInteractionConfig({ QASE_EDGE_INTERACTION_ENABLED: 'true' }).enabled, true);
		assert.equal(resolveEdgeInteractionConfig({ QASE_EDGE_INTERACTION_ENABLED: 'True' }).enabled, false, 'case-sensitive');
		assert.equal(resolveEdgeInteractionConfig({ QASE_EDGE_INTERACTION_ENABLED: '1' }).enabled, false);
		assert.equal(resolveEdgeInteractionConfig({ QASE_EDGE_INTERACTION_ENABLED: 'yes' }).enabled, false);
		const reported = resolveEdgeInteractionConfig({ QASE_EDGE_INTERACTION_ENABLED: 'yes' });
		assert.ok(reported.invalid.some(entry => entry.includes('QASE_EDGE_INTERACTION_ENABLED')), 'non-literal reported honestly');
	});

	test('EDGE-ICF-003: numeric keys clamp at both bounds with honest notes', () => {
		const over = resolveEdgeInteractionConfig({ QASE_EDGE_INTERACTION_STEP_TIMEOUT_MS: '999999' });
		assert.equal(over.stepTimeoutMs, 120000);
		assert.ok(over.clamped.includes('QASE_EDGE_INTERACTION_STEP_TIMEOUT_MS'));
		const under = resolveEdgeInteractionConfig({ QASE_EDGE_INTERACTION_MAX_STEPS: '0' });
		assert.equal(under.maxSteps, 1);
		const zeroRetries = resolveEdgeInteractionConfig({ QASE_EDGE_INTERACTION_RETRIES: '0' });
		assert.equal(zeroRetries.retries, 0);
		const overRetries = resolveEdgeInteractionConfig({ QASE_EDGE_INTERACTION_RETRIES: '9' });
		assert.equal(overRetries.retries, 3);
	});

	test('EDGE-ICF-004: invalid values fall back AND are reported by key name — never silent', () => {
		const config = resolveEdgeInteractionConfig({
			QASE_EDGE_INTERACTION_MAX_STEPS: 'many',
			QASE_EDGE_INTERACTION_SCREENSHOT_MODE: 'sometimes',
			QASE_EDGE_INTERACTION_ALLOW_EXTERNAL_NAVIGATION: 'maybe',
		});
		assert.equal(config.maxSteps, 200);
		assert.equal(config.screenshotMode, 'failures');
		assert.equal(config.allowExternalNavigation, false);
		assert.equal(config.invalid.length, 3);
		assert.ok(config.invalid.every(entry => entry.startsWith('QASE_EDGE_INTERACTION_')));
	});

	test('EDGE-ICF-005: empty/whitespace values fall back silently (unset semantics)', () => {
		const config = resolveEdgeInteractionConfig({ QASE_EDGE_INTERACTION_STEP_TIMEOUT_MS: '   ' });
		assert.equal(config.stepTimeoutMs, 10000);
		assert.deepEqual(config.invalid, []);
	});

	test('EDGE-ICF-006: every catalogue key has a description; limits present on numerics', () => {
		assert.ok(EDGE_INTERACTION_ENV_KEYS.length >= 10);
		for (const key of EDGE_INTERACTION_ENV_KEYS) {
			assert.ok(key.description.length > 10, `${key.key} documented`);
			if (typeof key.default === 'number') {
				assert.ok(Number.isInteger(key.min));
				assert.ok(Number.isInteger(key.max));
				assert.ok(key.min <= key.max);
				assert.ok(key.default >= key.min && key.default <= key.max, `${key.key} default within limits`);
			}
		}
	});

	test('EDGE-ICF-007: screenshot modes and execution modes vocabularies exported', () => {
		assert.deepEqual([...EDGE_SCREENSHOT_MODES], ['off', 'failures', 'all']);
		assert.deepEqual([...EDGE_INTERACTION_MODES], ['full-scan', 'selected-category', 'individual-element', 'user-defined', 'regression']);
	});

	test('EDGE-ICF-008: readiness arms only when connection AND interaction gates are exact-true', () => {
		const both = resolveEdgeInteractionReadiness({ QASE_EDGE_ENABLED: 'true', QASE_EDGE_INTERACTION_ENABLED: 'true' });
		assert.equal(both.armed, true);
		const interactionOnly = resolveEdgeInteractionReadiness({ QASE_EDGE_INTERACTION_ENABLED: 'true' });
		assert.equal(interactionOnly.armed, false, 'connection gate closed disarms');
		assert.equal(interactionOnly.interactionEnabled, true);
		const neither = resolveEdgeInteractionReadiness({});
		assert.equal(neither.armed, false);
	});

	test('EDGE-ICF-009: version constant exported and stable', () => {
		assert.equal(EDGE_INTERACTION_CONFIG_VERSION, '1.0.0');
	});
});
