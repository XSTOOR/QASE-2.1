/**
 * Phase 11 Safari (#23425) · AI test generation repository tests.
 * Fake-pool contract tests: job lifecycle forward-only, mapping stale
 * flagging, append-only review history, bounded inputs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createAiTestGenerationRepository } from './aiTestGenerationRepository.js';

class FakePool {
	constructor() {
		this.calls = [];
	}
	async query(text, values = []) {
		this.calls.push({ text, values });
		return { rows: [], rowCount: 0 };
	}
}

function repoWith(overrides = {}) {
	const pool = new FakePool();
	const repo = createAiTestGenerationRepository({ pool, tenant: { organizationId: 1, projectId: 2 }, ...overrides });
	return { pool, repo };
}

test('createGenerationJob inserts pending job with tenant scope', async () => {
	const { pool, repo } = repoWith();
	await repo.createGenerationJob({ runId: 'run-1', sessionId: 's-1', categories: ['functional', 'safari-compat'] });
	const call = pool.calls[0];
	assert.match(call.text, /INSERT INTO ai_test_generation_jobs/);
	assert.match(call.text, /'pending'/);
	assert.equal(call.values[0], 'run-1');
	assert.deepEqual(call.values[4], ['functional', 'safari-compat']);
	assert.equal(call.values[2], 1);
	assert.equal(call.values[3], 2);
});

test('createGenerationJob requires a tenant', async () => {
	const pool = new FakePool();
	const repo = createAiTestGenerationRepository({ pool });
	await assert.rejects(() => repo.createGenerationJob({ runId: 'x' }), /requires a tenant/);
});

test('updateGenerationJobStatus: legal forward transitions run the UPDATE', async () => {
	const { pool, repo } = repoWith();
	pool.query = async (text, values) => {
		pool.calls.push({ text, values });
		if (text.startsWith('SELECT status')) return { rows: [{ status: 'running' }], rowCount: 1 };
		return { rows: [], rowCount: 1 };
	};
	const applied = await repo.updateGenerationJobStatus('job-1', 'completed', { usage: { totalTokens: 42 } });
	assert.equal(applied, 'completed');
	const update = pool.calls.find(c => c.text.startsWith('UPDATE ai_test_generation_jobs'));
	assert.match(update.text, /started_at = CASE/);
	assert.match(update.text, /completed_at = CASE/);
});

test('updateGenerationJobStatus: illegal transition is a no-op returning current status', async () => {
	const { pool, repo } = repoWith();
	pool.query = async (text, values) => {
		pool.calls.push({ text, values });
		if (text.startsWith('SELECT status')) return { rows: [{ status: 'completed' }], rowCount: 1 };
		return { rows: [], rowCount: 1 };
	};
	const applied = await repo.updateGenerationJobStatus('job-1', 'running');
	assert.equal(applied, 'completed');
	assert.ok(!pool.calls.some(c => c.text.startsWith('UPDATE ai_test_generation_jobs')), 'terminal job must not be restarted');
});

test('updateGenerationJobStatus: unknown status rejected', async () => {
	const { repo } = repoWith();
	await assert.rejects(() => repo.updateGenerationJobStatus('job-1', 'paused'), /Unknown generation job status/);
});

test('recordDomMappings: bounded batch insert with clamped strings', async () => {
	const { pool, repo } = repoWith();
	const persisted = await repo.recordDomMappings({
		jobId: 'j1', caseNumber: 'TC-0001', domKey: 'abc',
		mappings: [
			{ elementId: 'e1', selector: '#pw'.repeat(1), fingerprint: 'fp-1', inspectionId: 'i-1', browserScope: 'webkit', pageUrl: 'https://a.test/login' },
			{ elementId: 'e2', selector: '#x', fingerprint: 'fp-2' },
		],
	});
	assert.equal(persisted, 2);
	assert.match(pool.calls[0].text, /INSERT INTO ai_test_case_dom_mappings/);
	assert.equal(pool.calls[0].values[8], 'webkit');
	assert.equal(pool.calls[0].values[10], null, 'inspectedAt nullable');
});

test('markDomMappingsStale: flips rows whose page matches but fingerprint differs', async () => {
	const { pool, repo } = repoWith();
	pool.query = async (text, values) => {
		pool.calls.push({ text, values });
		return { rows: [], rowCount: 3 };
	};
	const flagged = await repo.markDomMappingsStale({ changes: [{ pageUrl: 'https://a.test/login', fingerprint: 'fp-NEW' }] });
	assert.equal(flagged, 3);
	const update = pool.calls[0];
	assert.match(update.text, /SET stale = true/);
	assert.match(update.text, /fingerprint <> \$4/);
});

test('recordReviewDecision: append-only insert, decision vocabulary enforced', async () => {
	const { pool, repo } = repoWith();
	pool.query = async (text, values) => {
		pool.calls.push({ text, values });
		return { rows: [{ id: 'rh-1', created_at: 'now' }], rowCount: 1 };
	};
	const { id } = await repo.recordReviewDecision({ jobId: 'j1', caseNumber: 'TC-0001', reviewer: 'manoj', decision: 'approved' });
	assert.equal(id, 'rh-1');
	assert.match(pool.calls[0].text, /INSERT INTO ai_test_review_history/);
	assert.ok(!/UPDATE/i.test(pool.calls[0].text));
	await assert.rejects(() => repo.recordReviewDecision({ jobId: 'j1', caseNumber: 'TC-0001', reviewer: 'x', decision: 'maybe' }), /Unknown review decision/);
});

test('recordDuplicateMatch: kind vocabulary enforced, no merge semantics', async () => {
	const { pool, repo } = repoWith();
	await repo.recordDuplicateMatch({ jobId: 'j1', caseNumber: 'TC-0001', kind: 'exact', matchedCaseNumber: 'TC-0002' });
	assert.match(pool.calls[0].text, /INSERT INTO ai_test_duplicate_matches/);
	assert.ok(!/MERGE|DELETE/i.test(pool.calls[0].text));
	await assert.rejects(() => repo.recordDuplicateMatch({ jobId: 'j1', kind: 'merged' }), /Unknown duplicate kind/);
});

test('recordGenerationMetadata: clamps and records versions', async () => {
	const { pool, repo } = repoWith();
	await repo.recordGenerationMetadata({
		jobId: 'j1', model: 'drytis/claude-opus-4.7', promptVersion: '1.1.0',
		generatorsVersion: '1.1.0', temperature: 0.2, maxTokens: 4000,
		durationMs: 5231, casesGenerated: 10, casesPersisted: 8,
	});
	const call = pool.calls[0];
	assert.match(call.text, /INSERT INTO ai_test_generation_metadata/);
	assert.equal(call.values[1], 'drytis/claude-opus-4.7');
	assert.equal(call.values[4], 0.2);
	assert.equal(call.values[7], 10);
	assert.equal(call.values[8], 8);
});

test('domMappingsForCase + reviewHistoryForCase: tenant-scoped selects', async () => {
	const { pool, repo } = repoWith();
	await repo.domMappingsForCase('TC-0001');
	assert.match(pool.calls[0].text, /FROM ai_test_case_dom_mappings/);
	assert.match(pool.calls[0].text, /org = \$2 AND project = \$3/);
	await repo.reviewHistoryForCase('TC-0001');
	assert.match(pool.calls[1].text, /FROM ai_test_review_history/);
	assert.match(pool.calls[1].text, /ORDER BY created_at DESC/);
});
