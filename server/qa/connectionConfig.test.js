import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveConnectionConfig, CONNECTION_ENV_KEYS } from './connectionConfig.js';

/** Unset env reproduces the previously hardcoded constants exactly. */
test('connection config: unset env reproduces the legacy constants', () => {
	const cfg = resolveConnectionConfig({});
	assert.equal(cfg.commandTimeoutMs, 8000);
	assert.equal(cfg.maxRetries, 2);
	assert.equal(cfg.retryBaseDelayMs, 250);
	assert.equal(cfg.maxSessions, 24);
	assert.equal(cfg.healthIntervalMs, 0); // health poll OFF by default
	assert.equal(cfg.healthTimeoutMs, 3000);
	assert.equal(cfg.shutdownTimeoutMs, 10000);
	assert.deepEqual(cfg.invalid, []);
	assert.deepEqual(cfg.clamped, []);
});

test('connection config: valid values are accepted', () => {
	const cfg = resolveConnectionConfig({
		QASE_CDP_COMMAND_TIMEOUT_MS: '15000',
		QASE_CDP_MAX_RETRIES: '4',
		QASE_CDP_RETRY_BASE_DELAY_MS: '1000',
		QASE_CDP_MAX_SESSIONS: '40',
		QASE_BROWSER_HEALTH_INTERVAL_MS: '500',
		QASE_BROWSER_HEALTH_TIMEOUT_MS: '1500',
		QASE_BROWSER_SHUTDOWN_TIMEOUT_MS: '30000'
	});
	assert.equal(cfg.commandTimeoutMs, 15000);
	assert.equal(cfg.maxRetries, 4);
	assert.equal(cfg.retryBaseDelayMs, 1000);
	assert.equal(cfg.maxSessions, 40);
	assert.equal(cfg.healthIntervalMs, 500);
	assert.equal(cfg.healthTimeoutMs, 1500);
	assert.equal(cfg.shutdownTimeoutMs, 30000);
	assert.deepEqual(cfg.invalid, []);
});

test('connection config: invalid non-integer values fall back with a reported reason', () => {
	const cfg = resolveConnectionConfig({
		QASE_CDP_COMMAND_TIMEOUT_MS: 'fast',
		QASE_CDP_MAX_RETRIES: 'two',
		QASE_CDP_RETRY_BASE_DELAY_MS: '1.5',
		QASE_CDP_MAX_SESSIONS: 'many',
		QASE_BROWSER_HEALTH_INTERVAL_MS: 'never',
		QASE_BROWSER_HEALTH_TIMEOUT_MS: 'NaN',
		QASE_BROWSER_SHUTDOWN_TIMEOUT_MS: 'soon'
	});
	assert.equal(cfg.commandTimeoutMs, 8000);
	assert.equal(cfg.maxRetries, 2);
	assert.equal(cfg.retryBaseDelayMs, 250);
	assert.equal(cfg.maxSessions, 24);
	assert.equal(cfg.healthIntervalMs, 0);
	assert.equal(cfg.healthTimeoutMs, 3000);
	assert.equal(cfg.shutdownTimeoutMs, 10000);
	assert.ok(cfg.invalid.length >= 7, `expected ≥7 invalid reports, got ${cfg.invalid.length}`);
	assert.ok(cfg.invalid.some(n => n.startsWith('QASE_CDP_COMMAND_TIMEOUT_MS')));
});

test('connection config: zero and negative timeouts are never accepted', () => {
	const cfg = resolveConnectionConfig({
		QASE_CDP_COMMAND_TIMEOUT_MS: '0',
		QASE_CDP_RETRY_BASE_DELAY_MS: '-100',
		QASE_BROWSER_HEALTH_TIMEOUT_MS: '0',
		QASE_BROWSER_SHUTDOWN_TIMEOUT_MS: '-5'
	});
	// Zero/negative clamp to the documented minimums — never 0/unlimited.
	assert.equal(cfg.commandTimeoutMs, 500);
	assert.equal(cfg.retryBaseDelayMs, 50);
	assert.equal(cfg.healthTimeoutMs, 250);
	assert.equal(cfg.shutdownTimeoutMs, 1000);
	assert.ok(cfg.clamped.includes('QASE_CDP_COMMAND_TIMEOUT_MS'));
	assert.ok(cfg.clamped.includes('QASE_BROWSER_SHUTDOWN_TIMEOUT_MS'));
});

test('connection config: over-max values are clamped, never unlimited', () => {
	const cfg = resolveConnectionConfig({
		QASE_CDP_COMMAND_TIMEOUT_MS: '999999999',
		QASE_CDP_MAX_RETRIES: '99',
		QASE_CDP_RETRY_BASE_DELAY_MS: '999999',
		QASE_CDP_MAX_SESSIONS: '9999',
		QASE_BROWSER_HEALTH_INTERVAL_MS: '99999999',
		QASE_BROWSER_HEALTH_TIMEOUT_MS: '999999',
		QASE_BROWSER_SHUTDOWN_TIMEOUT_MS: '999999999'
	});
	assert.equal(cfg.commandTimeoutMs, 60000);
	assert.equal(cfg.maxRetries, 5);
	assert.equal(cfg.retryBaseDelayMs, 5000);
	assert.equal(cfg.maxSessions, 64);
	assert.equal(cfg.healthIntervalMs, 600000);
	assert.equal(cfg.healthTimeoutMs, 30000);
	assert.equal(cfg.shutdownTimeoutMs, 120000);
	assert.equal(cfg.clamped.length, 7);
});

test('connection config: boundary values pass through exactly', () => {
	const cfg = resolveConnectionConfig({
		QASE_CDP_COMMAND_TIMEOUT_MS: '500',
		QASE_CDP_MAX_RETRIES: '0', // allowed: retries can be disabled
		QASE_CDP_RETRY_BASE_DELAY_MS: '50',
		QASE_CDP_MAX_SESSIONS: '1',
		QASE_BROWSER_HEALTH_INTERVAL_MS: '0', // allowed: poll disabled
		QASE_BROWSER_HEALTH_TIMEOUT_MS: '250',
		QASE_BROWSER_SHUTDOWN_TIMEOUT_MS: '1000'
	});
	assert.equal(cfg.commandTimeoutMs, 500);
	assert.equal(cfg.maxRetries, 0);
	assert.equal(cfg.retryBaseDelayMs, 50);
	assert.equal(cfg.maxSessions, 1);
	assert.equal(cfg.healthIntervalMs, 0);
	assert.equal(cfg.healthTimeoutMs, 250);
	assert.equal(cfg.shutdownTimeoutMs, 1000);
	assert.deepEqual(cfg.invalid, []);
	assert.deepEqual(cfg.clamped, []);
});

test('connection config: the key catalogue carries a max for every key (no unlimited settings possible)', () => {
	for (const key of CONNECTION_ENV_KEYS) {
		assert.equal(typeof key.max, 'number', `${key.key} must declare a max`);
		assert.ok(key.max >= key.min, `${key.key} max must be ≥ min`);
		assert.equal(typeof key.description, 'string', `${key.key} must describe itself`);
	}
});

test('connection config: whitespace-only values are treated as unset', () => {
	const cfg = resolveConnectionConfig({ QASE_CDP_MAX_SESSIONS: '   ' });
	assert.equal(cfg.maxSessions, 24);
	assert.deepEqual(cfg.invalid, []);
});
