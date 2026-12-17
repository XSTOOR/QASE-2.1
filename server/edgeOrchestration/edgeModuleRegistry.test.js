import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	buildEdgeModuleRegistry, EDGE_MODULE_ROWS, EDGE_MODULE_IDS, EDGE_REGISTRY_VERSION, READINESS_CLASSES,
} from './edgeModuleRegistry.js';
import { MODULE_STATUSES } from './edgeContracts.js';

const ENV_ON = { QASE_EDGE_ENABLED: 'true', QASE_EDGE_INTERACTION_ENABLED: 'true', QASE_NETWORK_RUNTIME_VALIDATION: 'true', QASE_BUG_DETECTION: 'true' };

test('EDGE-REG-001 all 11 modules register with full §3.2 metadata', () => {
	const registry = buildEdgeModuleRegistry(ENV_ON);
	assert.equal(registry.modules.length, 11);
	assert.equal(registry.registryVersion, EDGE_REGISTRY_VERSION);
	const expectedIds = Array.from({ length: 11 }, (_, i) => `EDGE-${String(i + 1).padStart(2, '0')}`);
	assert.deepEqual(registry.moduleIds, expectedIds);
	for (const m of registry.modules) {
		assert.ok(m.id && m.name && m.description, `${m.id} identity fields`);
		assert.match(m.version, /^\d+\.\d+\.\d+$/, `${m.id} semver`);
		assert.match(m.phaseId, /^edge-dom-\d{2}$/, `${m.id} phase mapping`);
		assert.ok(READINESS_CLASSES.includes(m.readiness), `${m.id} readiness class`);
		assert.ok(Array.isArray(m.capabilities) && m.capabilities.length > 0, `${m.id} capabilities`);
		assert.ok(m.inputSchema && m.outputSchema, `${m.id} IO schemas`);
		assert.ok(m.priority > 0, `${m.id} priority`);
		assert.ok(m.timeoutMs > 0, `${m.id} timeout`);
		assert.ok(m.retry && typeof m.retry.maxRetries === 'number' && m.retry.backoffBaseMs > 0, `${m.id} retry config`);
		assert.ok(Array.isArray(m.supportedExecutionModes) && m.supportedExecutionModes.length > 0, `${m.id} execution modes`);
		assert.equal(m.lastExecutionTimestamp, null);
		assert.equal(m.lastExecutionResult, null);
	}
});

test('EDGE-REG-002 dependencies follow the documented ladder', () => {
	const byId = Object.fromEntries(EDGE_MODULE_ROWS.map(m => [m.id, m]));
	assert.deepEqual(byId['EDGE-01'].requiredDeps, []);
	assert.deepEqual(byId['EDGE-02'].requiredDeps, ['EDGE-01']);
	for (const id of ['EDGE-03', 'EDGE-04', 'EDGE-05', 'EDGE-06', 'EDGE-07', 'EDGE-08']) {
		assert.deepEqual(byId[id].requiredDeps, ['EDGE-01', 'EDGE-02'], `${id} deps`);
	}
	assert.deepEqual(byId['EDGE-09'].requiredDeps, ['EDGE-01'], 'EDGE-09 depends only on the connection');
	assert.deepEqual(byId['EDGE-10'].requiredDeps, ['EDGE-02']);
	assert.ok(byId['EDGE-10'].optionalDeps.length >= 6, 'EDGE-10 optional inputs from 03-08/09');
	assert.deepEqual(byId['EDGE-11'].requiredDeps, ['EDGE-02', 'EDGE-10']);
});

test('EDGE-REG-003 interaction module never auto-retries; passive modules do', () => {
	const byId = Object.fromEntries(EDGE_MODULE_ROWS.map(m => [m.id, m]));
	assert.equal(byId['EDGE-07'].retry.maxRetries, 0, 'interaction: interactionMaxRetries=0');
	assert.ok(byId['EDGE-02'].retry.maxRetries > 0, 'passive DOM inspection retried');
});

test('EDGE-REG-004 parallel capability: read-only safeParallel, page-changing not', () => {
	const byId = Object.fromEntries(EDGE_MODULE_ROWS.map(m => [m.id, m]));
	for (const id of ['EDGE-02', 'EDGE-03', 'EDGE-05', 'EDGE-06', 'EDGE-08', 'EDGE-09']) {
		assert.equal(byId[id].safeParallel, true, `${id} read-only parallel`);
	}
	for (const id of ['EDGE-01', 'EDGE-04', 'EDGE-07', 'EDGE-10', 'EDGE-11']) {
		assert.equal(byId[id].safeParallel, false, `${id} serialized`);
	}
	assert.equal(byId['EDGE-04'].pageChanging, true, 'snapshot is page-state-sensitive');
	assert.equal(byId['EDGE-07'].pageChanging, true, 'interaction is page-changing');
});

test('EDGE-REG-005 gate-disabled modules report enabled:false with the gate name and are NOT silently dropped', () => {
	const registry = buildEdgeModuleRegistry({ ...ENV_ON, QASE_EDGE_INTERACTION_ENABLED: 'false' });
	const edge07 = registry.modules.find(m => m.id === 'EDGE-07');
	assert.equal(edge07.enabled, false);
	assert.equal(edge07.gateName, 'QASE_EDGE_INTERACTION_ENABLED');
	assert.match(edge07.disabledReason, /QASE_EDGE_INTERACTION_ENABLED/);
	assert.equal(edge07.healthStatus, 'unhealthy');
	// All 11 still present — excluded from plans with reason, never dropped.
	assert.equal(registry.modules.length, 11);
});

test('EDGE-REG-006 service probe marks unavailable modules unhealthy', () => {
	const registry = buildEdgeModuleRegistry(ENV_ON, { serviceProbes: { 'EDGE-05': () => false } });
	const edge05 = registry.modules.find(m => m.id === 'EDGE-05');
	assert.equal(edge05.healthStatus, 'unhealthy');
	assert.match(edge05.disabledReason ?? '', /unavailable/);
});

test('EDGE-REG-007 registry rows are frozen (no cross-catalog mutation)', () => {
	assert.throws(() => { EDGE_MODULE_ROWS[0].id = 'X'; });
	assert.equal(EDGE_MODULE_IDS.length, 11);
});

test('EDGE-REG-008 the 14-result-status vocabulary is frozen and complete, distinct from lifecycle states', () => {
	assert.equal(MODULE_STATUSES.length, 14);
	assert.deepEqual([...MODULE_STATUSES], [
		'Passed', 'Failed', 'Blocked', 'Skipped', 'Inconclusive', 'Not Supported',
		'Timed Out', 'Cancelled', 'Invalid', 'Errored', 'Recoverable Failure',
		'Interrupted', 'Partially Completed', 'Never Ran',
	]);
	assert.throws(() => { MODULE_STATUSES[0] = 'X'; });
	// Result statuses never conflate with lifecycle states.
	const LIFE = ['registered', 'initialized', 'running', 'paused', 'cancelled', 'disabled', 'completed'];
	for (const s of LIFE) assert.ok(!MODULE_STATUSES.includes(s), `${s} is a lifecycle state, not a result status`);
	for (const s of ['Pending', 'Queued', 'Initializing']) assert.ok(!MODULE_STATUSES.includes(s), `${s} is a scheduler state, not a result status`);
});

test('EDGE-REG-009 lastExecution state carried from the runtime store', () => {
	const registry = buildEdgeModuleRegistry(ENV_ON, {
		lastExecution: { 'EDGE-02': { timestamp: '2026-12-16T10:00:00Z', result: 'Passed' } },
	});
	const edge02 = registry.modules.find(m => m.id === 'EDGE-02');
	assert.equal(edge02.lastExecutionTimestamp, '2026-12-16T10:00:00Z');
	assert.equal(edge02.lastExecutionResult, 'Passed');
});
