/**
 * Phase 14 S2 (#22767) — run admission caps unit tests.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRunAdmission, ACTIVE_STATUSES } from './runAdmission.js';

const ENV = { NODE_ENV: 'test' };

test('defaults: per-user 2, per-project 4', () => {
	const guard = createRunAdmission({ env: ENV });
	assert.deepEqual(guard.limits, { perUser: 2, perProject: 4 });
});

test('rejects a new run when the per-user cap is reached (429 + quota payload)', async () => {
	const guard = createRunAdmission({ env: ENV, listActiveRuns: () => [
		{ status: 'running', ownerUserId: 'u1', projectId: 'p1' },
		{ status: 'running', ownerUserId: 'u1', projectId: 'p1' },
		{ status: 'running', ownerUserId: 'u2', projectId: 'p1' }, // other user — not counted
	] });
	await assert.rejects(guard.enforceRunAdmission({ userId: 'u1', projectId: 'p1' }), error => {
		assert.equal(error.code, 'run_admission_rejected');
		assert.equal(error.status, 429);
		assert.equal(error.quota.scope, 'user');
		assert.equal(error.quota.active, 2);
		assert.equal(error.quota.cap, 2);
		return true;
	});
});

test('rejects a new run when the per-project cap is reached', async () => {
	const guard = createRunAdmission({ env: ENV, listActiveRuns: () => [
		{ status: 'running', ownerUserId: 'u1', projectId: 'p1' },
		{ status: 'queued', ownerUserId: 'u2', projectId: 'p1' },
		{ status: 'resuming', ownerUserId: 'u3', projectId: 'p1' },
		{ status: 'awaiting_input', ownerUserId: 'u4', projectId: 'p1' },
	] });
	await assert.rejects(guard.enforceRunAdmission({ userId: 'u9', projectId: 'p1' }), error => {
		assert.equal(error.quota.scope, 'project');
		assert.equal(error.quota.active, 4);
		return true;
	});
});

test('finished runs never occupy a slot (admission, not eviction)', async () => {
	const guard = createRunAdmission({ env: ENV, listActiveRuns: () => [
		{ status: 'done', ownerUserId: 'u1', projectId: 'p1' },
		{ status: 'error', ownerUserId: 'u1', projectId: 'p1' },
		{ status: 'interrupted', ownerUserId: 'u1', projectId: 'p1' },
		{ status: 'running', ownerUserId: 'u1', projectId: 'p1' },
	] });
	const decision = await guard.enforceRunAdmission({ userId: 'u1', projectId: 'p1' });
	assert.equal(decision.allowed, true);
	assert.equal(decision.activeForUser, 1);
});

test('0 disables the respective cap', async () => {
	const guard = createRunAdmission({ env: { ...ENV, QASE_MAX_CONCURRENT_RUNS_PER_USER: '0', QASE_MAX_CONCURRENT_RUNS_PER_PROJECT: '0' },
		listActiveRuns: () => Array.from({ length: 50 }, () => ({ status: 'running', ownerUserId: 'u1', projectId: 'p1' })) });
	const decision = await guard.enforceRunAdmission({ userId: 'u1', projectId: 'p1' });
	assert.equal(decision.allowed, true);
	assert.deepEqual(guard.limits, { perUser: 0, perProject: 0 });
});

test('env overrides are honored; invalid values fall back (never unlimited)', () => {
	const custom = createRunAdmission({ env: { ...ENV, QASE_MAX_CONCURRENT_RUNS_PER_USER: '7', QASE_MAX_CONCURRENT_RUNS_PER_PROJECT: '12' } });
	assert.deepEqual(custom.limits, { perUser: 7, perProject: 12 });
	const invalid = createRunAdmission({ env: { ...ENV, QASE_MAX_CONCURRENT_RUNS_PER_USER: 'lots', QASE_MAX_CONCURRENT_RUNS_PER_PROJECT: '-3' } });
	assert.deepEqual(invalid.limits, { perUser: 2, perProject: 4 }, 'invalid → defaults');
	const huge = createRunAdmission({ env: { ...ENV, QASE_MAX_CONCURRENT_RUNS_PER_USER: '99999' } });
	assert.equal(huge.limits.perUser, 64, 'clamped to max, never unlimited');
});

test('counting failure fails OPEN and is reported', async () => {
	const seen = [];
	const guard = createRunAdmission({ env: ENV, listActiveRuns: () => { throw new Error('store down'); },
		logger: { info: (code, detail) => seen.push({ code, detail }) } });
	const decision = await guard.enforceRunAdmission({ userId: 'u1', projectId: 'p1' });
	assert.equal(decision.allowed, true);
	assert.equal(decision.counted, false);
	assert.equal(seen[0]?.code, 'run-admission.count-failed');
});

test('ACTIVE_STATUSES covers running work only', () => {
	for (const s of ['running', 'queued', 'resuming', 'awaiting_input']) assert.ok(ACTIVE_STATUSES.has(s));
	for (const s of ['done', 'error', 'interrupted', 'stopped', 'cancelled']) assert.ok(!ACTIVE_STATUSES.has(s));
});
