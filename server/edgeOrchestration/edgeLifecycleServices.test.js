/**
 * PROMPT A O6 (#24975) tests — EDGE-10 / EDGE-11 lifecycle integration.
 * Mocked real services; contract: generated ≠ executed, no auto bugs.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEdgeLifecycleServices, EDGE_LIFECYCLE_SERVICES_VERSION } from './edgeLifecycleServices.js';

const baseInput = {
	executionId: 'edge-orch-l1',
	runId: 'run-l1',
	targetUrl: 'https://x.io/checkout',
	browser: { engineId: 'edge' },
	executionMode: 'sequential',
	dependencyOutputs: {
		'EDGE-02': { elements: [], findings: [], reports: [] },
		'EDGE-06': { accessibility: { ok: true } },
		'EDGE-08': { dynamic: { reports: [] } },
		'EDGE-09': { cycles: [] },
	},
};

test('EDGE-LIFE-001 EDGE-10: generated cases staged for review, executed counts SEPARATE and zero', async () => {
	const services = createEdgeLifecycleServices({
		environment: {},
		generationService: {
			generateEdgeForRun: async () => ({
				status: 'completed', path: 'fallback',
				cases: [
					{ id: 'c-1', title: 'Checkout button visible', category: 'functional', edgeValidation: { status: 'valid' } },
					{ id: 'c-2', title: 'Checkout submits', category: 'positive', edgeValidation: { status: 'valid' } },
					{ id: 'c-3', title: 'Broken ref', category: 'dom', edgeValidation: { status: 'invalid', issues: ['unresolved reference'] } },
				],
				issues: [],
				promptVersion: '1.0.0',
			}),
		},
	});
	const result = await services.generation({ ...baseInput, moduleConfig: {} });
	assert.equal(result.moduleId, 'EDGE-10');
	assert.equal(result.status, 'Passed');
	assert.equal(result.counts.generated, 3);
	assert.equal(result.counts.executed, 0, 'generated ≠ executed — executed stays 0');
	assert.equal(result.counts.validated, 2);
	assert.equal(result.counts.invalid, 1);
	assert.equal(result.staging.status, 'staged-for-review');
	assert.equal(result.staging.reviewRequired, true);
	assert.match(result.summary, /generated ≠ executed/);
	assert.equal(result.promptVersion, '1.0.0');
});

test('EDGE-LIFE-002 EDGE-10: zero generated cases → honest Skipped (nothing fabricated)', async () => {
	const services = createEdgeLifecycleServices({
		environment: {},
		generationService: { generateEdgeForRun: async () => ({ status: 'completed', path: 'fallback', cases: [], issues: [] }) },
	});
	const result = await services.generation(baseInput);
	assert.equal(result.status, 'Skipped');
	assert.equal(result.counts.generated, 0);
	assert.equal(result.counts.executed, 0);
});

test('EDGE-LIFE-003 EDGE-10: generation service throws → Errored, honest error surfaced', async () => {
	const services = createEdgeLifecycleServices({
		environment: {},
		generationService: { generateEdgeForRun: async () => { throw new Error('context build failed'); } },
	});
	const result = await services.generation(baseInput);
	assert.equal(result.status, 'Errored');
	assert.match(result.errors[0], /context build failed/);
	assert.equal(result.summary, 'generation service threw');
});

test('EDGE-LIFE-004 EDGE-10: partial completion propagates as Partially Completed', async () => {
	const services = createEdgeLifecycleServices({
		environment: {},
		generationService: { generateEdgeForRun: async () => ({ status: 'partially completed', path: 'llm', cases: [{ id: 'c', title: 'x', category: 'functional', edgeValidation: { status: 'valid' } }], issues: ['1 invalid candidate'] }) },
	});
	const result = await services.generation(baseInput);
	assert.equal(result.status, 'Partially Completed');
	assert.equal(result.counts.generated, 1);
});

test('EDGE-LIFE-005 EDGE-11: detection publishes to review, ZERO auto bugs (Option A)', async () => {
	const published = { count: 0 };
	const services = createEdgeLifecycleServices({
		environment: {},
		bugDetectionService: {
			detectForSession: async ({ session }) => {
				published.count++;
				assert.equal(session.runtimeFacts.engine, 'edge');
				return {
					version: '1.0.0', status: 'completed', runId: session.id,
					collected: 4, correlated: 2, merged: 1,
					published: 3, reviewRequired: 1, reviewQueue: [{ findingId: 'f-1' }],
					findings: 3, errors: [],
				};
			},
		},
	});
	const result = await services.bugDetection({ ...baseInput, correlationGroups: [{ class: 'direct', claim: 'x', memberIds: ['a', 'b'], originModules: ['EDGE-02', 'EDGE-05'] }] });
	assert.equal(result.moduleId, 'EDGE-11');
	assert.equal(result.status, 'Passed');
	assert.equal(result.counts.published, 3);
	assert.equal(result.counts.reviewRequired, 1);
	assert.equal(result.counts.autoBugsCreated, 0, 'Option A: no automatic bug creation');
	assert.equal(result.optionA.autoBugCreation, false);
	assert.match(result.optionA.reviewRoute, /findings\/:findingId\/review/);
	assert.match(result.summary, /0 bugs auto-created/);
	assert.equal(published.count, 1);
});

test('EDGE-LIFE-006 EDGE-11: skipped detection (no findings) → honest Skipped', async () => {
	const services = createEdgeLifecycleServices({
		environment: {},
		bugDetectionService: { detectForSession: async () => ({ version: '1.0.0', status: 'skipped', reason: 'No phase findings to analyze.', findings: 0, errors: [] }) },
	});
	const result = await services.bugDetection(baseInput);
	assert.equal(result.status, 'Skipped');
	assert.equal(result.counts.published, 0);
});

test('EDGE-LIFE-007 EDGE-11: detection throws → Errored, never fabricated', async () => {
	const services = createEdgeLifecycleServices({
		environment: {},
		bugDetectionService: { detectForSession: async () => { throw new Error('spine down'); } },
	});
	const result = await services.bugDetection(baseInput);
	assert.equal(result.status, 'Errored');
	assert.match(result.errors[0], /spine down/);
});

test('EDGE-LIFE-008 non-Edge browser → engine facts honestly null (no fake Edge identity)', async () => {
	const services = createEdgeLifecycleServices({
		environment: {},
		bugDetectionService: {
			detectForSession: async ({ session }) => {
				assert.equal(session.runtimeFacts.engine, null, 'engine must stay null for non-edge');
				return { status: 'skipped', findings: 0, errors: [] };
			},
		},
	});
	await services.bugDetection({ ...baseInput, browser: { engineId: 'chromium' } });
});

test('EDGE-LIFE-009 adapter service map: EDGE-10/EDGE-11 wired to the lifecycle functions', async () => {
	const services = createEdgeLifecycleServices({
		environment: {},
		generationService: { generateEdgeForRun: async () => ({ status: 'completed', path: 'fallback', cases: [], issues: [] }) },
		bugDetectionService: { detectForSession: async () => ({ status: 'skipped', findings: 0, errors: [] }) },
	});
	const map = services.toAdapterServices();
	assert.equal(typeof map['EDGE-10'], 'function');
	assert.equal(typeof map['EDGE-11'], 'function');
	const r10 = await map['EDGE-10'](baseInput);
	assert.equal(r10.moduleId, 'EDGE-10');
	assert.equal(services.version, EDGE_LIFECYCLE_SERVICES_VERSION);
});
