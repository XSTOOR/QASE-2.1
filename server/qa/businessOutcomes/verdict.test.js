import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyBusinessOutcome } from './verdict.js';

const steps = ['before', 'submission', 'receipt', 'afterSave', 'afterReload'];

function fixture() {
	const identity = {
		schemaVersion: 1, caseId: 'BO-001', revision: 1, runId: 'run-1', attemptId: 'attempt-1',
		buildSha: 'a'.repeat(40), origin: 'http://127.0.0.1:4180', viewKey: 'chromium-desktop'
	};
	const row = { reference: 'R1', label: 'Demo note' };
	const view = (documentId, evidenceId, rows) => ({
		account: 'A', documentId, ready: true, complete: true, rows, evidenceId
	});
	const observation = {
		identity, account: 'A', label: row.label, writeAllowed: true,
		before: view('d1', 'e1', []),
		submission: { state: 'responded', createRequests: 1, status: 201, ...row, evidenceId: 'e2' },
		receipt: { reference: row.reference, fresh: true, visible: true, evidenceId: 'e3' },
		afterSave: view('d1', 'e4', [{ ...row }]),
		afterReload: view('d2', 'e5', [{ ...row }])
	};
	const evidence = steps.map(step => ({ id: observation[step].evidenceId, identity: { ...identity }, step }));
	return { observation, evidence };
}

function assertOutcome(observation, evidence, verdict, reason, step) {
	const result = verifyBusinessOutcome(observation, evidence);
	assert.deepEqual([result.verdict, result.reason, result.step], [verdict, reason, step]);
	assert.deepEqual(result.identity, observation.identity);
	return result;
}

test('passes only when matched evidence shows the same record once in two documents', () => {
	const { observation, evidence } = fixture();
	const snapshot = structuredClone({ observation, evidence });
	const result = assertOutcome(observation, evidence, 'passed', 'persisted_once', 'afterReload');
	assert.deepEqual(result.evidenceIds, ['e1', 'e2', 'e3', 'e4', 'e5']);
	assert.deepEqual({ observation, evidence }, snapshot);
	assert.deepEqual(verifyBusinessOutcome(observation, [...evidence].reverse()), result);
	assertOutcome(observation, evidence.slice(0, -1), 'inconclusive', 'evidence_incomplete', 'afterReload');
});

test('a ready list missing the saved record fails even when another record has the same label', () => {
	const { observation, evidence } = fixture();
	observation.afterReload.rows[0].reference = 'R10';
	const result = assertOutcome(observation, evidence, 'failed', 'missing_after_refresh', 'afterReload');
	assert.deepEqual(result.evidenceIds, ['e1', 'e2', 'e3', 'e4', 'e5']);
	observation.afterReload.ready = false;
	assertOutcome(observation, evidence, 'inconclusive', 'list_incomplete', 'afterReload');
});

test('a verified early mismatch survives a missing later view', () => {
	const { observation, evidence } = fixture();
	observation.afterSave.rows = [];
	observation.afterReload = null;
	const result = assertOutcome(observation, evidence, 'failed', 'missing_after_save', 'afterSave');
	assert.deepEqual(result.evidenceIds, ['e1', 'e2', 'e3', 'e4']);
});

test('permission and account block while an uncertain write or stale receipt is inconclusive', () => {
	const { observation, evidence } = fixture();
	assertOutcome({ ...observation, writeAllowed: false }, evidence, 'blocked', 'write_not_authorized', 'before');
	assertOutcome({ ...observation, afterSave: { ...observation.afterSave, account: 'B' } }, evidence,
		'blocked', 'account_unverified', 'afterSave');
	assertOutcome({ ...observation, submission: { ...observation.submission, state: 'unknown' } }, evidence,
		'inconclusive', 'submission_unverified', 'submission');
	assertOutcome({ ...observation, receipt: { ...observation.receipt, fresh: false } }, evidence,
		'inconclusive', 'receipt_unverified', 'receipt');
});

test('rejects invalid observations and evidence from a different attempt or step', () => {
	const { observation, evidence } = fixture();
	assert.throws(() => verifyBusinessOutcome({ ...observation, writeAllowed: 'yes' }, evidence), TypeError);
	assert.throws(() => verifyBusinessOutcome(observation, [...evidence, evidence[0]]), /Duplicate/);
	evidence[4].identity.attemptId = 'attempt-2';
	assert.throws(() => verifyBusinessOutcome(observation, evidence), /different observation identity/);
	evidence[4].identity.attemptId = 'attempt-1';
	evidence[4].step = 'afterSave';
	assert.throws(() => verifyBusinessOutcome(observation, evidence), /wrong step/);
});
