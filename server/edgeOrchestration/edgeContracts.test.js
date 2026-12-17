import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateModuleInput, validateModuleOutput, EDGE_CONTRACTS_VERSION } from './edgeContracts.js';
import { EDGE_MODULE_ROWS } from './edgeModuleRegistry.js';

const ctx = {
	runId: 'run_edge_contract_1',
	sessionId: 'sess_1',
	executionId: 'exec-1',
	targetUrl: 'https://example.test/',
	page: { url: 'https://example.test/', title: 'Example', browserScope: 'edge' },
	browser: { engineId: 'edge', channel: 'msedge', version: '124.0.2478.67' },
	sharedBrowser: { pageId: 'page-1', currentPageUrl: 'https://example.test/' },
	startedAt: '2026-12-16T10:00:00Z',
};

const goodOutput = (moduleId, extra = {}) => ({
	moduleId,
	runId: ctx.runId,
	status: 'Passed',
	executionMode: 'sequential',
	startedAt: '2026-12-16T10:00:01Z',
	completedAt: '2026-12-16T10:00:05Z',
	summary: 'ok',
	...extra,
});

test('EDGE-CONTRACT-001 version exported; valid output accepted', () => {
	assert.equal(EDGE_CONTRACTS_VERSION, '1.0.0');
	const goodCtx = { ...ctx, executionId: 'exec-1' };
	const v = validateModuleOutput('EDGE-02', goodOutput('EDGE-02', { executionId: 'exec-1' }), goodCtx);
	assert.equal(v.valid, true);
	assert.deepEqual(v.problems, []);
});

test('EDGE-CONTRACT-002 all 14 result statuses are accepted and distinct', () => {
	const statuses = [
		'Passed', 'Failed', 'Blocked', 'Skipped', 'Inconclusive', 'Not Supported', 'Timed Out', 'Cancelled',
		'Invalid', 'Errored', 'Recoverable Failure', 'Interrupted', 'Partially Completed', 'Never Ran',
	];
	assert.equal(new Set(statuses).size, 14);
	for (const status of statuses) {
		const v = validateModuleOutput('EDGE-02', goodOutput('EDGE-02', { status }), { ...ctx, executionId: 'exec-1' });
		assert.equal(v.valid, true, `${status} should be a valid module result status`);
	}
	assert.throws(() => validateModuleOutput('EDGE-02', goodOutput('EDGE-02', { status: 'Completed' }), { ...ctx, executionId: 'exec-1' }), /unknown module status/);
});

test('EDGE-CONTRACT-003 required fields enforced: moduleId, runId, status, timestamps, executionMode', () => {
	assert.throws(() => validateModuleOutput('EDGE-02', { ...goodOutput('EDGE-02'), moduleId: 'EDGE-03' }, { ...ctx, executionId: 'exec-1' }), /moduleId mismatch/);
	assert.throws(() => validateModuleOutput('EDGE-02', { ...goodOutput('EDGE-02'), runId: 'other-run' }, { ...ctx, executionId: 'exec-1' }), /runId mismatch/);
	assert.throws(() => validateModuleOutput('EDGE-02', { ...goodOutput('EDGE-02'), status: undefined }, { ...ctx, executionId: 'exec-1' }), /status is required/);
	assert.throws(() => validateModuleOutput('EDGE-02', { ...goodOutput('EDGE-02'), startedAt: undefined, completedAt: undefined }, { ...ctx, executionId: 'exec-1', startedAt: undefined }), /missing startedAt/);
	assert.throws(() => validateModuleOutput('EDGE-02', { ...goodOutput('EDGE-02'), completedAt: undefined }, { ...ctx, executionId: 'exec-1' }), /missing completedAt/);
	assert.throws(() => validateModuleOutput('EDGE-02', { ...goodOutput('EDGE-02'), executionMode: undefined }, { ...ctx, executionId: 'exec-1' }), /executionMode is required/);
});

test('EDGE-CONTRACT-004 status-to-blocking verdicts are consistent for all statuses', () => {
	const goodCtx = { ...ctx, executionId: 'exec-1' };
	const out = status => validateModuleOutput('EDGE-02', goodOutput('EDGE-02', { status }), goodCtx).verdicts;
	assert.equal(out('Passed').successful, true);
	assert.equal(out('Passed').blocksDependents, false);
	assert.equal(out('Failed').successful, false);
	assert.equal(out('Failed').blocksDependents, true);
	assert.equal(out('Errored').blocksDependents, true);
	assert.equal(out('Recoverable Failure').blocksDependents, false);
	assert.equal(out('Timed Out').blocksDependents, true);
	assert.equal(out('Cancelled').blocksDependents, false);
	assert.equal(out('Blocked').blocksDependents, true);
	assert.equal(out('Skipped').blocksDependents, false);
	assert.equal(out('Not Supported').blocksDependents, false);
	assert.equal(out('Interrupted').successful, false);
	assert.equal(out('Interrupted').successful, false);
	assert.equal(out('Never Ran').successful, null, 'never-ran has no verdict');
	assert.equal(out('Never Ran').blocksDependents, false);
});

test('EDGE-CONTRACT-005 output findings must cite runId and evidence; counts non-negative', () => {
	const goodCtx = { ...ctx, executionId: 'exec-1' };
	assert.throws(() => validateModuleOutput('EDGE-02', goodOutput('EDGE-02', {
		findings: [{ runId: 'other', title: 'x' }],
	}), goodCtx), /finding must cite runId/);
	assert.throws(() => validateModuleOutput('EDGE-02', goodOutput('EDGE-02', { counts: { elements: -1 } }), goodCtx), /counts must be non-negative/);
	const v = validateModuleOutput('EDGE-02', goodOutput('EDGE-02', {
		findings: [{ runId: ctx.runId, title: 'Broken login button', elementId: 'E1', evidence: ['ART-1'] }],
		counts: { elements: 4, findings: 1 },
	}), goodCtx);
	assert.equal(v.valid, true);
});

test('EDGE-CONTRACT-006 module-scoped input schemas: DOM intelligence module may not pass a page-changing action', () => {
	const goodCtx = { ...ctx, executionId: 'exec-1' };
	assert.equal(validateModuleInput('EDGE-04', { context: goodCtx, intendedPageAction: 'click' }).valid, true);
	assert.throws(() => validateModuleInput('EDGE-02', { context: goodCtx, intendedPageAction: 'click' }), /not allowed to perform page-changing/);
	const dom = validateModuleInput('EDGE-02', { context: goodCtx, intendedPageAction: null });
	assert.equal(dom.valid, true);
});

test('EDGE-CONTRACT-007 evidence must reference real artifact ids already in the context', () => {
	const goodCtx = { ...ctx, executionId: 'exec-1', evidence: ['ART-REAL'] };
	assert.throws(() => validateModuleOutput('EDGE-04', goodOutput('EDGE-04', {
		evidenceIds: ['ART-FAKE'],
	}), goodCtx), /evidence 'ART-FAKE' is not in the session evidence/);
	const ok = validateModuleInput('EDGE-04', { context: goodCtx });
	assert.equal(ok.valid, true);
});

test('EDGE-CONTRACT-008 every registry module contract validates against sample data', () => {
	for (const m of EDGE_MODULE_ROWS) {
		const goodCtx = { ...ctx, executionId: 'exec-1' };
		const iv = validateModuleInput(m.id, { context: goodCtx });
		assert.equal(iv.valid, true, `${m.id} input validates`);
		const v = validateModuleOutput(m.id, goodOutput(m.id, { executionId: 'exec-1' }), goodCtx);
		assert.equal(v.valid, true, `${m.id} output validates`);
	}
});

test('EDGE-CONTRACT-009 protocol names distinguish AI recommendations from authorized execution', () => {
	const goodCtx = { ...ctx, executionId: 'exec-1' };
	assert.throws(() => validateModuleInput('EDGE-10', {
		context: goodCtx,
		protocol: { type: 'ai-recommended-execution', authorize: true },
	}), /AI cannot authorize/);
	const ai = validateModuleInput('EDGE-10', {
		context: goodCtx,
		protocol: { type: 'ai-recommendation', authorize: false, recommendationsOnly: true },
	});
	assert.equal(ai.valid, true);
});
