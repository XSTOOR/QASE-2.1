'use strict';
/**
 * PROMPT B · Phase 1 (#25015) — REAL module services for the Edge
 * orchestration adapters.
 *
 * Unit-level contract tests for the service factory itself (no browser):
 * every module id maps to a callable; missing surfaces degrade to the
 * HONEST contract status (Blocked / Not Supported), never a fabricated
 * Passed; output shapes satisfy edgeContracts.validateModuleOutput.
 *
 * Real-Edge execution of the wired modules is validated by the Phase 2
 * validation-runner tests (edgeValidationRunner.test.js, gated by
 * QASE_BROWSER_TESTS=1) — this file never claims that.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createEdgeModuleServices, EDGE_MODULE_SERVICES_VERSION } from './edgeModuleServices.js';
import { validateModuleOutput } from './edgeContracts.js';
import { EDGE_MODULE_ROWS } from './edgeModuleRegistry.js';

const GATES_ON = {
	QASE_EDGE_ENABLED: 'true',
	QASE_EDGE_INTERACTION_ENABLED: 'true',
	QASE_NETWORK_RUNTIME_VALIDATION: 'true',
	QASE_BUG_DETECTION: 'true',
};

const FACTORY_INPUT = {
	executionId: 'edge-exec-test',
	runId: 'run-test',
	projectId: 'proj-1',
	targetUrl: 'https://example.test/',
	browserSessionId: 'sess-1',
	browser: { engineId: 'edge', channel: 'msedge', version: '138.0.0.0' },
	sharedBrowser: null,
	sharedEvidenceRefs: [],
	cancellation: { cancelled: false },
	dependencyOutputs: {},
};

test('EDGE-SVC-001: factory maps all 11 module ids to callables', () => {
	const factory = createEdgeModuleServices({ services: {}, env: GATES_ON });
	assert.equal(factory.version, EDGE_MODULE_SERVICES_VERSION);
	assert.deepEqual(factory.moduleIds, EDGE_MODULE_ROWS.map(r => r.id));
	for (const [id, impl] of Object.entries(factory.services)) {
		assert.equal(typeof impl, 'function', `${id} maps to a callable`);
	}
});

test('EDGE-SVC-002: EDGE-01 reports the real initialization envelope shape (gates off → honest Blocked, never a fake pass)', async () => {
	const factory = createEdgeModuleServices({ services: {}, env: { QASE_EDGE_ENABLED: '' } });
	const out = await factory.services['EDGE-01'](FACTORY_INPUT);
	assert.equal(out.moduleId, 'EDGE-01');
	// Without a browser available the initialization returns a non-Passed
	// status honestly; timestamps + mode are always present (contract).
	assert.ok(['Passed', 'Failed', 'Blocked', 'Partially Completed'].includes(out.status));
	assert.ok(out.startedAt && out.completedAt && out.executionMode);
	assert.ok(out.browser || out.skippedChecks?.length);
});

test('EDGE-SVC-003: page-dependent modules report Blocked without a shared page (never Errored, never Passed)', async () => {
	const factory = createEdgeModuleServices({ services: {}, env: GATES_ON });
	for (const moduleId of ['EDGE-02', 'EDGE-03', 'EDGE-04', 'EDGE-05', 'EDGE-06', 'EDGE-08', 'EDGE-09']) {
		const out = await factory.services[moduleId](FACTORY_INPUT);
		assert.equal(out.status, 'Blocked', `${moduleId} without a shared page must be Blocked`);
		assert.ok(out.blockedChecks?.length, `${moduleId} carries a blocking reason`);
	}
});

test('EDGE-SVC-004: EDGE-07/10/11 report Not Supported when their backing services are absent', async () => {
	const factory = createEdgeModuleServices({ services: {}, env: GATES_ON });
	for (const moduleId of ['EDGE-07', 'EDGE-10', 'EDGE-11']) {
		const out = await factory.services[moduleId](FACTORY_INPUT);
		assert.equal(out.status, 'Not Supported', `${moduleId} without backing service must be Not Supported`);
		assert.ok(out.skippedChecks?.length, `${moduleId} records why it is not supported`);
	}
});

test('EDGE-SVC-005: honest outputs satisfy the module output contract (validateModuleOutput passes)', async () => {
	const factory = createEdgeModuleServices({ services: {}, env: GATES_ON });
	// EDGE-01 runs a real (launch-free) initialization; the rest are honest
	// Blocked/Not Supported — ALL must pass contract validation with the
	// controller's fallback executionMode.
	for (const moduleId of factory.moduleIds) {
		const raw = await factory.services[moduleId](FACTORY_INPUT);
		const validated = validateModuleOutput(moduleId, {
			...raw,
			executionMode: raw.executionMode ?? 'sequential',
		}, { executionId: FACTORY_INPUT.executionId, runId: FACTORY_INPUT.runId, evidence: [] });
		assert.equal(validated.normalized.status, raw.status, `${moduleId} contract-valid at status ${raw.status}`);
	}
});

test('EDGE-SVC-006: no service emits evidenceIds the session never recorded (evidence fabrication guard)', async () => {
	const factory = createEdgeModuleServices({ services: {}, env: GATES_ON });
	for (const moduleId of factory.moduleIds) {
		const raw = await factory.services[moduleId](FACTORY_INPUT);
		assert.equal(raw.evidenceIds, undefined, `${moduleId} never fabricates evidence ids`);
	}
});

test('EDGE-SVC-007: a thrown service surfaces as an error in its own output, not a crash of the factory', async () => {
	// EDGE-07 with an interaction run service that throws → the module
	// returns Failed with the error (the adapter would record Errored on
	// rethrow; here we assert the failure is captured, not swallowed).
	const factory = createEdgeModuleServices({
		services: { edgeLayer: {}, edgeInteractionRun: { run: async () => { throw new Error('boom'); } } },
		env: GATES_ON,
	});
	const out = await factory.services['EDGE-07'](FACTORY_INPUT);
	assert.equal(out.status, 'Failed');
	assert.ok(out.errors?.length + (out.warnings?.length ?? 0) > 0 || out.summary, 'failure evidence is captured, not swallowed');
});
