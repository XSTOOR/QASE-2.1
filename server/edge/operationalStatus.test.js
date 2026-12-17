/**
 * Phase 14 P14-6 (#25133) — tests for the Edge operational status surface.
 * Everything is stubbed: no browser launches, no real registry.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildEdgeOperationalStatus } from './operationalStatus.js';

const ENTRY = async () => ({
	code: 'edge', executablePath: '/workspace/.local-browsers/edge/opt/microsoft/msedge/microsoft-edge',
	status: 'present', version: '142.0.3595.94',
});

test('healthy posture: real entry, layer, modules, writable evidence', async () => {
	const status = await buildEdgeOperationalStatus({
		env: { QASE_EDGE_ENABLED: 'true' },
		registryEntry: ENTRY,
		edgeLayer: { status: async () => ({ version: '1.0.0', browser: { status: 'AVAILABLE' }, sessions: { active: 0, max: 2, list: [] } }) },
		moduleCount: () => 11,
		evidenceStorageWritable: () => true,
	});
	assert.equal(status.status, 'healthy');
	assert.equal(status.code, 'EDGE_OPERATIONAL_STATUS');
	assert.ok(status.checkedAt);
	const ids = status.checks.map(c => c.id);
	assert.ok(ids.includes('edge-config'));
	assert.ok(ids.includes('edge-layer'));
	assert.ok(ids.includes('edge-module-registry'));
	assert.ok(ids.includes('edge-evidence-storage'));
});

test('required posture without an Edge binary is unhealthy, not degraded', async () => {
	const status = await buildEdgeOperationalStatus({
		env: { QASE_EDGE_REQUIRED: 'true', QASE_EDGE_ENABLED: 'true' },
		registryEntry: async () => null,
		edgeLayer: null,
	});
	assert.equal(status.status, 'unhealthy');
	assert.equal(status.required, true);
	assert.equal(status.config.ok, false);
});

test('non-required posture without an Edge binary is degraded (never fabricated healthy)', async () => {
	const status = await buildEdgeOperationalStatus({
		env: {},
		registryEntry: async () => null,
		edgeLayer: null,
	});
	assert.equal(status.status, 'degraded');
	assert.equal(status.required, false);
	const layerCheck = status.checks.find(c => c.id === 'edge-layer');
	assert.equal(layerCheck.status, 'unconfigured');
});

test('missing module-count supplier is honest unmeasurable, never fabricated', async () => {
	const status = await buildEdgeOperationalStatus({
		env: { QASE_EDGE_ENABLED: 'true' },
		registryEntry: ENTRY,
		edgeLayer: { status: async () => ({ version: '1.0.0' }) },
	});
	const moduleCheck = status.checks.find(c => c.id === 'edge-module-registry');
	assert.equal(moduleCheck.status, 'unmeasurable');
	assert.equal(status.status, 'degraded', 'an unmeasured check can never yield healthy');
});

test('unwritable evidence storage fails the status', async () => {
	const status = await buildEdgeOperationalStatus({
		env: { QASE_EDGE_ENABLED: 'true' },
		registryEntry: ENTRY,
		edgeLayer: { status: async () => ({ version: '1.0.0' }) },
		moduleCount: () => 11,
		evidenceStorageWritable: () => false,
	});
	assert.equal(status.status, 'unhealthy');
	assert.equal(status.checks.find(c => c.id === 'edge-evidence-storage').status, 'failed');
});

test('a throwing layer status degrades honestly instead of crashing', async () => {
	const status = await buildEdgeOperationalStatus({
		env: { QASE_EDGE_ENABLED: 'true' },
		registryEntry: ENTRY,
		edgeLayer: { status: async () => { throw new Error('boom'); } },
		moduleCount: () => 11,
		evidenceStorageWritable: () => true,
	});
	assert.equal(status.layer, null);
	assert.equal(status.status, 'degraded');
});

test('zero registered modules is degraded, not healthy', async () => {
	const status = await buildEdgeOperationalStatus({
		env: { QASE_EDGE_ENABLED: 'true' },
		registryEntry: ENTRY,
		edgeLayer: { status: async () => ({ version: '1.0.0' }) },
		moduleCount: () => 0,
		evidenceStorageWritable: () => true,
	});
	assert.equal(status.checks.find(c => c.id === 'edge-module-registry').status, 'degraded');
	assert.equal(status.status, 'degraded');
});
