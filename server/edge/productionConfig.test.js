/**
 * Phase 14 P14-6 (#25133) — unit tests: Edge production config validation
 * (stubbed registry — no browser launches here) + the debug-leak check.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	validateEdgeProductionConfig,
	renderEdgeConfigDefaultsTable,
} from './productionConfig.js';

const REAL_ENTRY = async () => ({
	code: 'edge', executablePath: '/workspace/.local-browsers/edge/opt/microsoft/msedge/microsoft-edge',
	status: 'present', version: '142.0.3595.94',
});
const NO_ENTRY = async () => null;

function statusOf(checks, id) {
	return checks.find(check => check.id === id)?.status;
}

test('required posture without an Edge binary FAILS startup validation', async () => {
	const result = await validateEdgeProductionConfig({
		env: { QASE_EDGE_REQUIRED: 'true', QASE_EDGE_ENABLED: 'true' },
		registryEntry: NO_ENTRY,
	});
	assert.equal(result.ok, false, 'hard failure — never a Chromium substitution');
	assert.equal(result.required, true);
	assert.equal(statusOf(result.checks, 'edge-executable'), 'failed');
	assert.match(result.checks.find(c => c.id === 'edge-executable').detail, /no branded Microsoft Edge/);
});

test('non-required posture without an Edge binary is degraded, not failed', async () => {
	const result = await validateEdgeProductionConfig({
		env: {},
		registryEntry: NO_ENTRY,
	});
	assert.equal(result.ok, true, 'advisory only when Edge is not required');
	assert.equal(result.required, false);
	assert.equal(statusOf(result.checks, 'edge-executable'), 'degraded');
});

test('required posture with a real Edge binary and coherent env PASSES', async () => {
	const result = await validateEdgeProductionConfig({
		env: { QASE_EDGE_REQUIRED: 'true', QASE_EDGE_ENABLED: 'true', QASE_EDGE_CHANNEL: 'msedge', QASE_EDGE_MAX_CONCURRENT: '2' },
		registryEntry: REAL_ENTRY,
	});
	assert.equal(result.ok, true);
	assert.equal(statusOf(result.checks, 'edge-executable'), 'ok');
	assert.equal(statusOf(result.checks, 'edge-channel'), 'ok');
	assert.equal(statusOf(result.checks, 'edge-max-concurrent'), 'ok');
});

test('required-but-disabled is an incoherent posture and fails', async () => {
	const result = await validateEdgeProductionConfig({
		env: { QASE_EDGE_REQUIRED: 'true', QASE_EDGE_ENABLED: 'false' },
		registryEntry: REAL_ENTRY,
	});
	assert.equal(result.ok, false);
	assert.equal(statusOf(result.checks, 'edge-required-but-disabled'), 'failed');
});

test('unknown channel fails under the required posture, degrades otherwise', async () => {
	const required = await validateEdgeProductionConfig({
		env: { QASE_EDGE_REQUIRED: 'true', QASE_EDGE_ENABLED: 'true', QASE_EDGE_CHANNEL: 'totally-fake' },
		registryEntry: REAL_ENTRY,
	});
	assert.equal(required.ok, false);
	assert.equal(statusOf(required.checks, 'edge-channel'), 'failed');

	const optional = await validateEdgeProductionConfig({
		env: { QASE_EDGE_CHANNEL: 'totally-fake' },
		registryEntry: REAL_ENTRY,
	});
	assert.equal(statusOf(optional.checks, 'edge-channel'), 'degraded');
	assert.equal(optional.ok, true);
});

test('debug config leak: NODE_ENV=development under the required posture fails validation', async () => {
	const result = await validateEdgeProductionConfig({
		env: { QASE_EDGE_REQUIRED: 'true', QASE_EDGE_ENABLED: 'true', NODE_ENV: 'development' },
		registryEntry: REAL_ENTRY,
	});
	assert.equal(result.ok, false, 'debug configuration must not leak into the production posture');
	assert.equal(statusOf(result.checks, 'edge-node-env'), 'failed');
});

test('dev-only private-network bypass is honest per environment', async () => {
	const dev = await validateEdgeProductionConfig({
		env: { NODE_ENV: 'development', QASE_ALLOW_PRIVATE_NETWORK: 'true' },
		registryEntry: REAL_ENTRY,
	});
	assert.equal(statusOf(dev.checks, 'edge-private-network-bypass'), 'ok', 'acknowledged in development');

	const prod = await validateEdgeProductionConfig({
		env: { QASE_EDGE_REQUIRED: 'true', QASE_EDGE_ENABLED: 'true', QASE_ALLOW_PRIVATE_NETWORK: 'true' },
		registryEntry: REAL_ENTRY,
	});
	assert.equal(statusOf(prod.checks, 'edge-private-network-bypass'), 'failed', 'bypass keys fail the required posture even though the runtime ignores them');
});

test('verdict TTL 0 under the required posture is an honest advisory', async () => {
	const result = await validateEdgeProductionConfig({
		env: { QASE_EDGE_REQUIRED: 'true', QASE_EDGE_ENABLED: 'true', QASE_BROWSER_POLICY_VERDICT_TTL_MS: '0' },
		registryEntry: REAL_ENTRY,
	});
	assert.equal(statusOf(result.checks, 'edge-verdict-ttl'), 'degraded');
	assert.equal(result.ok, true, 'advisory — never fatal, never hidden');
});

test('explicit executable override is recorded, registry not probed as authoritative', async () => {
	const calls = [];
	const result = await validateEdgeProductionConfig({
		env: { QASE_EDGE_REQUIRED: 'true', QASE_EDGE_ENABLED: 'true', QASE_EDGE_EXECUTABLE_PATH: '/custom/msedge' },
		registryEntry: async code => { calls.push(code); return REAL_ENTRY(); },
	});
	assert.equal(result.ok, true);
	assert.equal(statusOf(result.checks, 'edge-executable-override'), 'ok');
	assert.deepEqual(calls, ['edge'], 'the registry presence probe still runs for reporting');
});

test('concurrency cap out of bounds fails under the required posture', async () => {
	const result = await validateEdgeProductionConfig({
		env: { QASE_EDGE_REQUIRED: 'true', QASE_EDGE_ENABLED: 'true', QASE_EDGE_MAX_CONCURRENT: '99' },
		registryEntry: REAL_ENTRY,
	});
	assert.equal(result.ok, false);
	assert.equal(statusOf(result.checks, 'edge-max-concurrent'), 'failed');
});

test('the safe-defaults documentation table renders every policy key', () => {
	const table = renderEdgeConfigDefaultsTable();
	assert.match(table, /# Edge Production Configuration — Safe Defaults/);
	for (const key of ['QASE_EDGE_ENABLED', 'QASE_EDGE_REQUIRED', 'QASE_EDGE_CHANNEL', 'QASE_EDGE_EXECUTABLE_PATH', 'QASE_EDGE_MAX_CONCURRENT', 'QASE_LOCAL_BROWSERS_ROOT', 'QASE_BROWSER_POLICY_VERDICT_TTL_MS', 'QASE_BROWSER_ALLOWED_PRIVATE_HOSTS', 'QASE_CLEANUP_WATCHER']) {
		assert.ok(table.includes(key), `${key} documented`);
	}
	assert.doesNotMatch(table, /undefined/);
});

test('validateEdgeProductionConfig never throws on hostile env values', async () => {
	const hostile = { QASE_EDGE_REQUIRED: 'maybe', QASE_EDGE_CHANNEL: null, QASE_EDGE_MAX_CONCURRENT: 'not-a-number', QASE_BROWSER_POLICY_VERDICT_TTL_MS: [1] };
	const result = await validateEdgeProductionConfig({ env: hostile, registryEntry: NO_ENTRY });
	assert.equal(typeof result.ok, 'boolean');
	assert.equal(result.required, false, "only literal 'true' arms the required posture");
});
