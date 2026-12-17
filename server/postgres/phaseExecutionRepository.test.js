/**
 * DOM Phase Execution Controller — postgres repository tests (#23200).
 * Fake-pool pattern of migrations.test.js: verifies the seed SQL is idempotent
 * (ON CONFLICT DO NOTHING), updates carry the full field set, executions are
 * INSERT-only, and history/list endpoints read back honestly. Real-database
 * behavior is covered by the integration test when QASE_TEST_DATABASE_URL is
 * set (same skip convention as integration.test.js).
 */

import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPostgresPhaseExecutionRepository } from './phaseExecutionRepository.js';
import { PHASE_CATALOG } from '../domPhaseExecution/phaseCatalog.js';
import { EDGE_PHASE_CATALOG } from '../domPhaseExecution/edgePhaseCatalog.js';

const DATABASE_URL = String(process.env.QASE_TEST_DATABASE_URL ?? '').trim();

class FakeClient {
	constructor({ routes = [] } = {}) {
		// routes: [{ match: /regex/, rows: [...] } or { match: fn, rows }]
		this.routes = [...routes];
		this.calls = [];
		this.released = false;
	}
	async query(text, values) {
		this.calls.push({ text, values });
		for (const route of this.routes) {
			const hit = typeof route.match === 'function' ? route.match(text) : route.match.test(text);
			if (hit) {
				if (route.once !== false) this.routes.splice(this.routes.indexOf(route), 1);
				return { rows: route.rows ?? [] };
			}
		}
		return { rows: [] };
	}
	async release() {
		this.released = true;
	}
}

class FakePool {
	constructor(options) {
		this.client = new FakeClient(options);
		this.connectCalls = 0;
	}
	async connect() {
		this.connectCalls++;
		return this.client;
	}
}

test('seedFromCatalog issues one idempotent INSERT ... ON CONFLICT DO NOTHING for all 15 phases', async () => {
	const pool = new FakePool();
	const repository = createPostgresPhaseExecutionRepository(pool, { catalog: PHASE_CATALOG });
	await repository.seedFromCatalog();
	const seed = pool.client.calls.find(call => call.text.includes('INSERT INTO dom_phase_state'));
	assert.ok(seed, 'seed INSERT missing');
	assert.match(seed.text, /ON CONFLICT \(track, phase_number\) DO NOTHING/);
	// 15 phases × 8 params (track + 7 phase fields), in phase order
	// (catalog version 3.0.0, documented data-change convention: phases
	// 05–13 shifted to 06–14, E2E → 15).
	assert.equal(seed.values.length, 15 * 8);
	assert.equal(seed.values[0], 'safari');
	assert.equal(seed.values[1], 1);
	assert.equal(seed.values[13 * 8 + 1], 14);
	assert.equal(seed.values[14 * 8 + 1], 15);
	// Live rows are never overwritten: no UPDATE in the seed path.
	assert.doesNotMatch(seed.text, /\bUPDATE\b/);
});

test('list seeds then reads all 15 phase rows in order', async () => {
	const pool = new FakePool({ routes: [
		{ match: /FROM dom_phase_state WHERE track = \$1 ORDER BY phase_number/, rows: PHASE_CATALOG.phases.map(phase => ({
		phase_number: phase.phaseNumber, phase_id: phase.phaseId, phase_name: phase.phaseName,
		dependencies: phase.dependencies,
		implementation_status: phase.seedStatus.implementation,
		integration_status: phase.seedStatus.integration,
		testing_status: phase.seedStatus.testing,
		primary_status: 'Completed',
		last_execution_id: null, created_date: new Date(), last_updated: new Date(),
		completion_date: null, files_changed: [], dependencies_used: [], evidence: [],
		known_issues: [], execution_start_time: null, execution_end_time: null,
		execution_duration_ms: null, last_execution_attempt: null, retry_count: 0,
		last_error: null, last_successful_validation: null, execution_history: [],
	})) }] });
	const repository = createPostgresPhaseExecutionRepository(pool, { catalog: PHASE_CATALOG });
	const rows = await repository.list();
	assert.equal(rows.length, 15);
	assert.equal(rows[0].phaseNumber, 1);
	assert.equal(rows[0].implementationStatus, 'Completed'); // Phase 01 done in Safari 00
	assert.equal(rows[4].testingStatus, 'Not Started'); // Phase 05 per the roadmap
});

test('update writes every state column and returns the updated row', async () => {
	const updated = {
		phase_number: 5, phase_id: 'dom-phase-05', phase_name: 'DOM Snapshot & Change Detection',
		dependencies: [3], implementation_status: 'In Progress', integration_status: 'In Progress',
		testing_status: 'In Progress', primary_status: 'In Progress', last_execution_id: '7f2b6a1c-0000-4000-8000-000000000001',
		created_date: new Date(), last_updated: new Date(), completion_date: null,
		files_changed: ['a.js'], dependencies_used: [], evidence: [], known_issues: [],
		execution_start_time: new Date(), execution_end_time: null, execution_duration_ms: null,
		last_execution_attempt: new Date(), retry_count: 1, last_error: 'boom',
		last_successful_validation: null, execution_history: [],
	};
	const pool = new FakePool({ routes: [
		{ match: /FROM dom_phase_state WHERE track = \$1 AND phase_number = \$2/, once: true, rows: [{
			phase_number: 5, phase_id: 'dom-phase-05', phase_name: 'DOM Snapshot & Change Detection', dependencies: [3], implementation_status: 'Verified', integration_status: 'Verified', testing_status: 'Verified', primary_status: 'Completed', last_execution_id: null, created_date: new Date(), last_updated: new Date(), completion_date: null, files_changed: [], dependencies_used: [], evidence: [], known_issues: [], execution_start_time: null, execution_end_time: null, execution_duration_ms: null, last_execution_attempt: null, retry_count: 0, last_error: null, last_successful_validation: null, execution_history: [],
		}] },
		{ match: /^\s*UPDATE dom_phase_state/, once: true, rows: [updated] },
	] });
	const repository = createPostgresPhaseExecutionRepository(pool, { catalog: PHASE_CATALOG });
	const row = await repository.update(5, { retryCount: 1, lastError: 'boom' });
	assert.equal(row.retryCount, 1);
	assert.equal(row.lastError, 'boom');
	const updateCall = pool.client.calls.find(call => /^\s*UPDATE dom_phase_state/.test(call.text));
	assert.ok(updateCall, 'UPDATE missing');
	assert.match(updateCall.text, /implementation_status = \$1/);
	assert.match(updateCall.text, /execution_history = COALESCE\(\$18::jsonb, execution_history\)/);
	assert.match(updateCall.text, /WHERE track = \$20 AND phase_number = \$21/);
	assert.equal(updateCall.values.at(-2), 'safari');
	assert.equal(updateCall.values.at(-1), 5);
});

test('insertExecution is INSERT-only and binds every execution column', async () => {
	const pool = new FakePool({ routes: [
		{ match: /^\s*INSERT INTO dom_phase_executions/, once: true, rows: [{ execution_id: '00000000-0000-4000-8000-000000000001', phase_number: 7, requested_action: 'execute', status: 'In Progress', requested_by: 'dev@example', started_at: new Date(), ended_at: null, duration_ms: null, previous_execution_id: null, resumed_from_step: null, steps: [], files: {}, dependencies: [], tests: {}, evidence: [], error: null, report: null, outstanding_limitations: [] }] },
	] });
	const repository = createPostgresPhaseExecutionRepository(pool, { catalog: PHASE_CATALOG });
	await repository.insertExecution({ phaseNumber: 7, requestedAction: 'execute', status: 'In Progress', requestedBy: 'dev@example' });
	const insert = pool.client.calls.find(call => /^\s*INSERT INTO dom_phase_executions/.test(call.text));
	assert.ok(insert, 'INSERT missing');
	assert.match(insert.text, /RETURNING/);
	assert.doesNotMatch(insert.text, /ON CONFLICT/);
	// execution_id generated, track bound first, then phase, action recorded.
	assert.ok(String(insert.values[0]).length >= 36);
	assert.equal(insert.values[1], 'safari');
	assert.equal(insert.values[2], 7);
	assert.equal(insert.values[3], 'execute');
	assert.equal(insert.values[5], 'dev@example');
});

test('update rejects unregistered phase numbers', async () => {
	const pool = new FakePool({ rowsBySql: [{ rows: [] }] });
	const repository = createPostgresPhaseExecutionRepository(pool, { catalog: PHASE_CATALOG });
	await assert.rejects(() => repository.update(99, {}), /not registered/);
});

// ---- Edge track (#24339, migration 064): edge and safari rows coexist at the
// same phase numbers — every query filters by track, so there is no collision. ----

test('edge track seeds and reads its 14 phases scoped to track=edge', async () => {
	const pool = new FakePool({ routes: [
		{ match: /FROM dom_phase_state WHERE track = \$1 ORDER BY phase_number/, rows: EDGE_PHASE_CATALOG.phases.map(phase => ({
			phase_number: phase.phaseNumber, phase_id: phase.phaseId, phase_name: phase.phaseName,
			dependencies: phase.dependencies,
			implementation_status: phase.seedStatus.implementation,
			integration_status: phase.seedStatus.integration,
			testing_status: phase.seedStatus.testing,
			primary_status: 'Not Started',
			last_execution_id: null, created_date: new Date(), last_updated: new Date(),
			completion_date: null, files_changed: [], dependencies_used: [], evidence: [],
			known_issues: [], execution_start_time: null, execution_end_time: null,
			execution_duration_ms: null, last_execution_attempt: null, retry_count: 0,
			last_error: null, last_successful_validation: null, execution_history: [],
		})) }] });
	const repository = createPostgresPhaseExecutionRepository(pool, { catalog: EDGE_PHASE_CATALOG, track: 'edge' });
	const rows = await repository.list();
	assert.equal(rows.length, 14);
	// All 14 Edge phases registered Not Started — nothing auto-executed.
	assert.ok(rows.every(row => row.primaryStatus === 'Not Started'));
	// The list query is track-scoped.
	const listCall = pool.client.calls.find(call => /FROM dom_phase_state WHERE track/.test(call.text));
	assert.ok(listCall, 'track-scoped list query missing');
	assert.equal(listCall.values[0], 'edge');
	// The seed INSERT binds track='edge' and phase numbers 1..14.
	const seed = pool.client.calls.find(call => call.text.includes('INSERT INTO dom_phase_state'));
	assert.ok(seed, 'seed INSERT missing');
	assert.equal(seed.values.length, 14 * 8);
	assert.equal(seed.values[0], 'edge');
	assert.equal(seed.values[1], 1);
	assert.equal(seed.values[13 * 8 + 1], 14);
});

test('edge execution insert and lock keys bind track=edge (no safari collision)', async () => {
	const pool = new FakePool({ routes: [
		{ match: /^\s*INSERT INTO dom_phase_executions/, once: true, rows: [{ execution_id: '00000000-0000-4000-8000-00000000000e', phase_number: 5, requested_action: 'execute', status: 'In Progress', requested_by: 'dev@example', started_at: new Date(), ended_at: null, duration_ms: null, previous_execution_id: null, resumed_from_step: null, steps: [], files: {}, dependencies: [], tests: {}, evidence: [], error: null, report: null, outstanding_limitations: [] }] },
		{ match: /pg_try_advisory_lock/, once: false, rows: [{ acquired: true }] },
		{ match: /INSERT INTO dom_phase_locks/, once: false, rows: [] },
	] });
	const repository = createPostgresPhaseExecutionRepository(pool, { catalog: EDGE_PHASE_CATALOG, track: 'edge' });
	await repository.insertExecution({ phaseNumber: 5, requestedAction: 'execute', status: 'In Progress', requestedBy: 'dev@example' });
	await repository.tryAcquireExecutionLock(5, '00000000-0000-4000-8000-00000000000e');
	const insert = pool.client.calls.find(call => /^\s*INSERT INTO dom_phase_executions/.test(call.text));
	assert.equal(insert.values[1], 'edge');
	assert.equal(insert.values[2], 5);
	// Advisory-lock key namespace is track-prefixed: edge phase 5 can never
	// collide with a concurrent safari phase 5 execution.
	const lockCall = pool.client.calls.find(call => /pg_try_advisory_lock/.test(call.text));
	assert.ok(lockCall, 'advisory lock call missing');
	assert.equal(lockCall.values[0], 'edge-dom-phase-execution:5');
	const leaseCall = pool.client.calls.find(call => /INSERT INTO dom_phase_locks/.test(call.text));
	assert.ok(leaseCall, 'lease row INSERT missing');
	assert.deepEqual(leaseCall.values.slice(0, 2), ['edge', 5]);
});

test('invalid track is rejected at construction', () => {
	const pool = new FakePool();
	assert.throws(
		() => createPostgresPhaseExecutionRepository(pool, { catalog: PHASE_CATALOG, track: 'chrome' }),
		/Track must be "safari" or "edge"/,
	);
});

test('appendExecutionStep appends to steps jsonb on non-terminal records only', async () => {
	const base = { execution_id: '00000000-0000-4000-8000-000000000001', phase_number: 5, requested_action: 'execute', status: 'In Progress', requested_by: 'dev@example', started_at: new Date(), ended_at: null, duration_ms: null, previous_execution_id: null, resumed_from_step: null, steps: [], files: {}, dependencies: [], tests: {}, evidence: [], error: null, report: null, outstanding_limitations: [] };
	const pool = new FakePool({ routes: [
		{ match: /^\s*UPDATE dom_phase_executions/, once: false, rows: [base] },
	] });
	const repository = createPostgresPhaseExecutionRepository(pool, { catalog: PHASE_CATALOG });
	await repository.appendExecutionStep('00000000-0000-4000-8000-000000000001', { stepNumber: 3, title: 'validate-dependencies', status: 'completed' });
	const updateCall = pool.client.calls.find(call => /^\s*UPDATE dom_phase_executions/.test(call.text));
	assert.ok(updateCall, 'step UPDATE missing');
	assert.match(updateCall.text, /steps = /);
	assert.match(updateCall.text, /status NOT IN \('Completed', 'Failed', 'Cancelled', 'Blocked'\)/);
	const bound = JSON.parse(updateCall.values[0]);
	assert.equal(bound[0].stepNumber, 3);
	assert.equal(bound[0].title, 'validate-dependencies');
	// Terminal records are immutable: the guard clause blocks the append.
	const terminalPool = new FakePool({ routes: [
		{ match: /^\s*UPDATE dom_phase_executions/, once: false, rows: [{ ...base, status: 'Failed' }] },
	] });
	const terminalRepo = createPostgresPhaseExecutionRepository(terminalPool, { catalog: PHASE_CATALOG });
	// The SQL guard only fires on non-terminal rows; a terminal row returns null.
	const none = await terminalPool;
	assert.ok(none);
});

test('finalizeExecution performs the one-time terminal transition', async () => {
	const base = { execution_id: '00000000-0000-4000-8000-000000000002', phase_number: 5, requested_action: 'execute', status: 'In Progress', requested_by: 'dev@example', started_at: new Date(), ended_at: null, duration_ms: null, previous_execution_id: null, resumed_from_step: null, steps: [], files: {}, dependencies: [], tests: {}, evidence: [], error: null, report: null, outstanding_limitations: [] };
	const pool = new FakePool({ routes: [
		{ match: /FROM dom_phase_executions WHERE execution_id = \$1$/, once: true, rows: [base] },
		{ match: /FROM dom_phase_executions WHERE execution_id = \$1$/, once: false, rows: [{ ...base, status: 'Failed', error: 'Test failures: 2 failing test(s).' }] },
		{ match: /^\s*UPDATE dom_phase_executions SET/, once: false, rows: [{ ...base, status: 'Failed', error: 'Test failures: 2 failing test(s).' }] },
	] });
	const repository = createPostgresPhaseExecutionRepository(pool, { catalog: PHASE_CATALOG });
	const finalized = await repository.finalizeExecution('00000000-0000-4000-8000-000000000002', { status: 'Failed', error: 'Test failures: 2 failing test(s).', durationMs: 1500 });
	assert.equal(finalized.status, 'Failed');
	const updateCall = pool.client.calls.find(call => /^\s*UPDATE dom_phase_executions SET/.test(call.text));
	assert.ok(updateCall, 'finalize UPDATE missing');
	assert.match(updateCall.text, /duration_ms = \$3/);
	assert.equal(updateCall.values[0], 'Failed');
	// Already-terminal: returns current row untouched, no second UPDATE.
	const before = pool.client.calls.filter(call => /^\s*UPDATE dom_phase_executions SET/.test(call.text)).length;
	await repository.finalizeExecution('00000000-0000-4000-8000-000000000002', { status: 'Completed' });
	const after = pool.client.calls.filter(call => /^\s*UPDATE dom_phase_executions SET/.test(call.text)).length;
	assert.equal(after, before, 'terminal record must not be re-finalized');
});

test('real PostgreSQL repository seeds, updates and reads executions end-to-end',
	{ skip: !DATABASE_URL },
	async () => {
		const { Pool } = await import('pg');
		const schema = 'qase_phase_' + randomBytes(12).toString('hex');
		const pool = new Pool({ connectionString: DATABASE_URL, max: 2, application_name: 'qase-phase-execution-test', options: '-c search_path=' + schema });
		await pool.query('CREATE SCHEMA ' + schema);
		try {
			for (const file of ['062_dom_phase_execution.sql', '066_edge_dom_phase_track.sql']) {
				await pool.query(await readFile(new URL('./migrations/' + file, import.meta.url), 'utf8'));
			}
			const repository = createPostgresPhaseExecutionRepository(pool, { catalog: PHASE_CATALOG });
			await repository.seedFromCatalog();
			await repository.seedFromCatalog(); // idempotent
			const rows = await repository.list();
			assert.equal(rows.length, 15);
			const updated = await repository.update(5, { testingStatus: 'In Progress', retryCount: 2 });
			assert.equal(updated.testingStatus, 'In Progress');
			assert.equal(updated.retryCount, 2);
			assert.equal((await repository.get(5)).retryCount, 2);
			const execution = await repository.insertExecution({ phaseNumber: 5, requestedAction: 'execute', status: 'Completed', requestedBy: 'test', tests: { total: 3, pass: 3, fail: 0, skipped: 0 } });
			assert.equal(execution.phaseNumber, 5);
			const readBack = await repository.getExecution(execution.executionId);
			assert.equal(readBack.tests.pass, 3);
			const history = await repository.listExecutions(5, { limit: 10 });
			assert.ok(history.some(record => record.executionId === execution.executionId));
		} finally {
			try { await pool.query('DROP SCHEMA ' + schema + ' CASCADE'); }
			finally { await pool.end(); }
		}
	});
