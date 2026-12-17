/**
 * Edge connection config tests (PROMPT 00, ticket #24333).
 * EDGE-CONF-001…
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { resolveEdgeConnectionConfig, EDGE_CONNECTION_ENV_KEYS } from './connectionConfig.js';

test('EDGE-CONF-001 defaults: unset env resolves the documented defaults', () => {
	const cfg = resolveEdgeConnectionConfig({});
	assert.equal(cfg.channel, 'msedge');
	assert.equal(cfg.executablePath, '');
	assert.equal(cfg.launchTimeoutMs, 20000);
	assert.equal(cfg.maxConcurrent, 2);
	assert.equal(cfg.headless, true); // QASE_HEADLESS default true
	assert.equal(cfg.enabled, false); // default-OFF (Safari pattern)
	assert.deepEqual(cfg.invalid, []);
	assert.deepEqual(cfg.clamped, []);
	assert.equal(cfg.version, '1.0.0');
});

test('EDGE-CONF-002 invalid non-integer values fall back with a named warning', () => {
	const cfg = resolveEdgeConnectionConfig({ QASE_EDGE_LAUNCH_TIMEOUT_MS: 'abc', QASE_EDGE_MAX_CONCURRENT: 'two' });
	assert.equal(cfg.launchTimeoutMs, 20000);
	assert.equal(cfg.maxConcurrent, 2);
	assert.equal(cfg.invalid.length, 2);
	assert.ok(cfg.invalid.some(m => m.includes('QASE_EDGE_LAUNCH_TIMEOUT_MS')));
	assert.ok(cfg.invalid.some(m => m.includes('QASE_EDGE_MAX_CONCURRENT')));
});

test('EDGE-CONF-003 over-max clamps to the documented maxima', () => {
	const cfg = resolveEdgeConnectionConfig({ QASE_EDGE_MAX_CONCURRENT: '99' });
	assert.equal(cfg.maxConcurrent, 8);
	assert.ok(cfg.clamped.includes('QASE_EDGE_MAX_CONCURRENT'));
});

test('EDGE-CONF-004 below-min clamps to the documented minima', () => {
	const cfg = resolveEdgeConnectionConfig({ QASE_EDGE_LAUNCH_TIMEOUT_MS: '1' });
	assert.equal(cfg.launchTimeoutMs, 2000);
	assert.ok(cfg.clamped.includes('QASE_EDGE_LAUNCH_TIMEOUT_MS'));
});

test('EDGE-CONF-005 headless is reused from QASE_HEADLESS, not duplicated', () => {
	assert.equal(resolveEdgeConnectionConfig({ QASE_HEADLESS: 'false' }).headless, false);
	assert.equal(resolveEdgeConnectionConfig({ QASE_HEADLESS: 'true' }).headless, true);
	assert.equal(resolveEdgeConnectionConfig({}).headless, true);
});

test('EDGE-CONF-006 enabled only with the exact literal true (default-off)', () => {
	assert.equal(resolveEdgeConnectionConfig({ QASE_EDGE_ENABLED: 'true' }).enabled, true);
	assert.equal(resolveEdgeConnectionConfig({ QASE_EDGE_ENABLED: '1' }).enabled, false);
	assert.equal(resolveEdgeConnectionConfig({}).enabled, false);
});

test('EDGE-CONF-007 every catalogued key has a description and bounded limits where integer', () => {
	for (const row of EDGE_CONNECTION_ENV_KEYS) {
		assert.ok(row.key.startsWith('QASE_EDGE_'));
		assert.ok(typeof row.description === 'string' && row.description.length > 0);
		if (row.min !== null) {
			assert.ok(Number.isInteger(row.min));
			assert.ok(Number.isInteger(row.max));
			assert.ok(row.min <= row.max);
		}
	}
});
