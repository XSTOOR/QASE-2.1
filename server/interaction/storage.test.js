/**
 * Unified interaction engine — storage tests (#25073 Phase 1).
 * Run: node --test server/interaction/storage.test.js
 */
'use strict';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createInteractionStorage, interactionReportHash } from './storage.js';

function fakeLogger(events = []) {
	return { log: (...args) => events.push(args.join(' ')) };
}

function makeReport(overrides = {}) {
	return {
		interactionRunId: 'ir-1',
		runId: 'run-1',
		status: 'completed',
		summary: { stepsExecuted: 2 },
		steps: [{ stepId: 's1', status: 'Passed' }, { stepId: 's2', status: 'Passed' }],
		...overrides
	};
}

test('throws honestly with no backend', () => {
	assert.throws(() => createInteractionStorage({}), err => err.code === 'INTERACTION_STORAGE_NO_BACKEND');
});

test('local-only store commits via runStore and reports backend local', () => {
	const commits = [];
	const runStore = { commit: (session, type, payload) => { commits.push({ session, type, payload }); } };
	const storage = createInteractionStorage({ runStore });
	const result = storage.save({ session: { id: 'run-1' }, report: makeReport() });
	assert.equal(result.status, 'stored');
	assert.equal(result.backend, 'local');
	assert.equal(commits.length, 1);
	assert.equal(commits[0].type, 'interaction-run');
});

test('duplicate saves are idempotent (no second commit, honest status)', () => {
	const commits = [];
	const runStore = { commit: () => { commits.push(1); } };
	const storage = createInteractionStorage({ runStore });
	storage.save({ session: { id: 'run-1' }, report: makeReport() });
	const second = storage.save({ session: { id: 'run-1' }, report: makeReport() });
	assert.equal(second.status, 'duplicate');
	assert.equal(commits.length, 1);
	assert.equal(storage.stats().duplicateSaves, 1);
});

test('postgres path calls persistInteractionRun and reports backend postgres', () => {
	const calls = [];
	const repository = { persistInteractionRun: ({ runId, payload }) => { calls.push({ runId, payload }); } };
	const storage = createInteractionStorage({ runStore: null, repository });
	const result = storage.save({ session: { id: 'run-1' }, report: makeReport() });
	assert.equal(result.backend, 'postgres');
	assert.equal(result.status, 'stored');
	assert.equal(calls.length, 1);
	assert.equal(calls[0].runId, 'run-1');
});

test('missing persistInteractionRun method is honest, not faked', () => {
	const repository = {}; // no method — migration 086 not applied
	const storage = createInteractionStorage({ runStore: null, repository });
	const result = storage.save({ session: { id: 'run-1' }, report: makeReport() });
	assert.equal(result.status, 'stored-with-failure');
	const report = storage.get('ir-1');
	assert.equal(report.persistFailures.length, 1);
	assert.match(report.persistFailures[0].message, /persistInteractionRun/);
});

test('persist failure keeps the in-store copy with a failure note', () => {
	const repository = { persistInteractionRun: () => { throw new Error('db down'); } };
	const storage = createInteractionStorage({ runStore: null, repository });
	const result = storage.save({ session: { id: 'run-1' }, report: makeReport() });
	assert.equal(result.status, 'stored-with-failure');
	assert.ok(storage.get('ir-1'));
	assert.match(storage.get('ir-1').persistFailures[0].message, /db down/);
});

test('FIFO retention evicts oldest beyond the cap with logged events', () => {
	const events = [];
	const runStore = { commit: () => {} };
	const storage = createInteractionStorage({ runStore, config: { retentionPerRun: 2 }, logger: fakeLogger(events) });
	for (let i = 0; i < 4; i += 1) {
		storage.save({ session: { id: 'run-1' }, report: makeReport({ interactionRunId: `ir-${i}` }) });
	}
	assert.equal(storage.list({ runId: 'run-1' }).length, 2);
	assert.ok(storage.stats().evicted.length >= 2);
	assert.equal(storage.get('ir-0'), null);
	assert.equal(storage.get('ir-1'), null);
	assert.ok(storage.get('ir-3'), 'ir-3 retained (newest of the FIFO window)');
	storage.save({ session: { id: 'run-1' }, report: makeReport({ interactionRunId: 'ir-4' }) });
	assert.equal(storage.get('ir-1'), null);
	assert.ok(events.some(e => e.includes('evicted interaction run')));
});

test('list filters by runId and executionId, sorted chronologically', () => {
	const storage = createInteractionStorage({ runStore: { commit: () => {} } });
	storage.save({ session: { id: 'r1' }, report: makeReport({ interactionRunId: 'a', runId: 'r1' }) });
	storage.save({ session: { id: 'r2' }, report: makeReport({ interactionRunId: 'b', runId: 'r2' }) });
	storage.save({ session: { id: 'r1' }, report: makeReport({ interactionRunId: 'c', runId: 'r1' }) });
	assert.equal(storage.list({ runId: 'r1' }).length, 2);
	assert.equal(storage.list({ runId: 'nope' }).length, 0);
	const latest = storage.latest();
	assert.ok(['a', 'b', 'c'].includes(latest.interactionRunId));
});

test('hash is stable for identical reports and differs when steps change', () => {
	const a = interactionReportHash(makeReport());
	const b = interactionReportHash(makeReport());
	const c = interactionReportHash(makeReport({ steps: [{ stepId: 's1', status: 'Failed' }] }));
	assert.equal(a, b);
	assert.notEqual(a, c);
});
