import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyBusinessOutcome, verifyReloadRecheck } from './verdict.js';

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
	assert.ok(result.expected.trim() && result.observed.trim());
	const throughStep = steps.slice(0, steps.indexOf(step) + 1);
	const ids = throughStep.map(key => observation[key]?.evidenceId).filter(id => evidence.some(item => item.id === id));
	assert.deepEqual(result.evidenceIds, reason === 'write_not_authorized' ? [] : ids);
	return result;
}

test('T01 passes only when matched evidence shows the same record once in two documents', () => {
	const { observation, evidence } = fixture();
	const snapshot = structuredClone({ observation, evidence });
	const result = assertOutcome(observation, evidence, 'passed', 'persisted_once', 'afterReload');
	assert.deepEqual(result.evidenceIds, ['e1', 'e2', 'e3', 'e4', 'e5']);
	assert.deepEqual({ observation, evidence }, snapshot);
	assert.deepEqual(verifyBusinessOutcome(observation, [...evidence].reverse()), result);
	assertOutcome(observation, evidence.slice(0, -1), 'inconclusive', 'evidence_incomplete', 'afterReload');
});

test('T09 a ready list missing the saved record fails even when another record has the same label', () => {
	const { observation, evidence } = fixture();
	observation.afterReload.rows[0].reference = 'R10';
	const result = assertOutcome(observation, evidence, 'failed', 'missing_after_refresh', 'afterReload');
	assert.deepEqual(result.evidenceIds, ['e1', 'e2', 'e3', 'e4', 'e5']);
	observation.afterReload.ready = false;
	assertOutcome(observation, evidence, 'inconclusive', 'list_incomplete', 'afterReload');
});

test('T02 a confirmed save can disappear from the refreshed list', () => {
	const { observation, evidence } = fixture();
	observation.afterReload.rows = [];
	const result = assertOutcome(observation, evidence, 'failed', 'missing_after_refresh', 'afterReload');
	assert.equal(result.observed, '0 visible rows matched reference "R1" after refresh.');
});

test('T03 two displayed copies of one saved ID prove a duplicate row', () => {
	const { observation, evidence } = fixture();
	observation.afterReload.rows.push({ ...observation.afterReload.rows[0] });
	const result = assertOutcome(observation, evidence, 'failed', 'duplicate_row', 'afterReload');
	assert.equal(result.observed, '2 visible rows matched reference "R1" after refresh.');
});

test('T04 an empty list that never became ready cannot prove disappearance', () => {
	const { observation, evidence } = fixture();
	Object.assign(observation.afterReload, { ready: false, rows: [] });
	assertOutcome(observation, evidence, 'inconclusive', 'list_incomplete', 'afterReload');
});

test('T05 generic, stale, hidden, wrong and absent receipts give no credit', () => {
	const { observation, evidence } = fixture();
	for (const patch of [{ reference: null }, { fresh: false }, { visible: false }, { reference: 'r1' }, null]) {
		const receipt = patch && { ...observation.receipt, ...patch };
		assertOutcome({ ...observation, receipt }, evidence, 'inconclusive', 'receipt_unverified', 'receipt');
	}
});

const views = ['before', 'afterSave', 'afterReload'];

test('T06 a linked refusal blocks the save and an unproved status earns no verdict of refusal', () => {
	for (const status of [401, 403]) {
		const { observation, evidence } = fixture();
		Object.assign(observation.submission, { status, reference: null, label: null });
		observation.receipt = observation.afterSave = observation.afterReload = null;
		assertOutcome(observation, evidence.slice(0, 2), 'blocked', 'account_unverified', 'submission');
		assertOutcome(observation, evidence.slice(0, 1), 'inconclusive', 'submission_unverified', 'submission');
	}
});

test('T06 wrong or expired account blocks before evidence, readiness or row checks', () => {
	for (const step of views) {
		for (const account of ['B', null]) {
			const { observation, evidence } = fixture();
			Object.assign(observation[step], { account, ready: false, rows: [], evidenceId: null });
			assertOutcome(observation, evidence, 'blocked', 'account_unverified', step);
		}
	}
});

for (const [name, state, count, verdict, reason, step] of [
	['T07 lost response', 'unknown', 1, 'inconclusive', 'submission_unverified', 'submission'],
	['T08 permission refused', 'not_started', 0, 'blocked', 'write_not_authorized', 'before'],
	['T12 interrupted after dispatch', 'pending', 1, 'inconclusive', 'submission_unverified', 'submission']
]) {
	test(name + ' preserves the original submission on repeated evaluation', () => {
		const { observation, evidence } = fixture();
		observation.writeAllowed = count === 1;
		observation.submission = { state, createRequests: count, status: null, reference: null, label: null, evidenceId: count ? 'e2' : null };
		observation.receipt = observation.afterSave = observation.afterReload = null;
		const saved = structuredClone(observation);
		const records = evidence.slice(0, count + 1);
		const result = assertOutcome(observation, records, verdict, reason, step);
		assert.deepEqual(verifyBusinessOutcome(observation, records), result);
		assert.deepEqual(observation, saved);
	});
}

test('T10 delayed row is inconclusive while loading and passes once ready', () => {
	const { observation, evidence } = fixture();
	const loading = { ...observation.afterReload, rows: [], ready: false, complete: false, evidenceId: 'loading' };
	const loadingProof = { ...evidence[4], id: 'loading' };
	assertOutcome({ ...observation, afterReload: loading }, [...evidence.slice(0, 4), loadingProof],
		'inconclusive', 'list_incomplete', 'afterReload');
	assertOutcome(observation, evidence, 'passed', 'persisted_once', 'afterReload');
});

function followUp(original) {
	const identity = { ...original.identity, attemptId: 'attempt-2' };
	const afterReload = { ...structuredClone(original.afterReload), documentId: 'd3', evidenceId: 'e6' };
	return { read: { identity, afterReload }, proof: [{ identity: { ...identity }, id: 'e6', step: 'afterReload' }] };
}

test('T11 independent read reproduces T02 while the original failure and single submission stay intact', () => {
	const { observation, evidence } = fixture();
	observation.afterReload.rows = [];
	const original = assertOutcome(observation, evidence, 'failed', 'missing_after_refresh', 'afterReload');
	const saved = structuredClone({ observation, evidence });
	const { read, proof } = followUp(observation);
	assert.equal(verifyReloadRecheck(observation, evidence, read, proof), 'reproduced');
	assert.equal(verifyReloadRecheck(observation, evidence, read, []), 'inconclusive');
	read.afterReload.rows = structuredClone(observation.afterSave.rows);
	assert.equal(verifyReloadRecheck(observation, evidence, read, proof), 'not_reproduced');
	assert.deepEqual({ observation, evidence }, saved);
	assert.deepEqual(verifyBusinessOutcome(observation, evidence), original);
});

test('the contract permits exactly 100 Unicode code points in a label', () => {
	const { observation, evidence } = fixture();
	const value = '\u{1f4dd}'.repeat(100);
	observation.label = observation.submission.label = value;
	observation.afterSave.rows[0].label = observation.afterReload.rows[0].label = value;
	assertOutcome(observation, evidence, 'passed', 'persisted_once', 'afterReload');
	assert.throws(() => verifyBusinessOutcome({ ...observation, label: value + 'a' }, evidence), TypeError);
});

test('a verified early mismatch survives a missing later view', () => {
	const { observation, evidence } = fixture();
	observation.afterSave.rows = [];
	observation.afterReload = null;
	const result = assertOutcome(observation, evidence, 'failed', 'missing_after_save', 'afterSave');
	assert.deepEqual(result.evidenceIds, ['e1', 'e2', 'e3', 'e4']);
});

test('only a single confirmed create with a new ID and exact label can reach the receipt check', () => {
	const { observation, evidence } = fixture();
	assertOutcome({ ...observation, writeAllowed: false }, evidence, 'blocked', 'write_not_authorized', 'before');
	for (const patch of [
		{ createRequests: 0 }, { createRequests: 2 }, { createRequests: null }, { state: 'pending' },
		{ status: 200 }, { status: null }, { reference: null }, { label: null }, { label: 'demo note' }
	]) {
		const submission = { ...observation.submission, ...patch, evidenceId: null };
		assertOutcome({ ...observation, submission }, evidence, 'inconclusive', 'submission_unverified', 'submission');
	}
	observation.before.rows = [{ reference: 'R10', label: observation.label }];
	assertOutcome(observation, evidence, 'inconclusive', 'baseline_conflict', 'before');
	observation.before.rows = [{ reference: 'R1', label: 'Older' }];
	assertOutcome(observation, evidence, 'inconclusive', 'baseline_conflict', 'submission');
});

test('unresolved proof stops grading at the affected step, including before a visible mismatch', () => {
	for (const step of steps) {
		const { observation, evidence } = fixture();
		observation.afterReload.rows = [];
		assertOutcome(observation, evidence.filter(item => item.step !== step), 'inconclusive', 'evidence_incomplete', step);
		observation[step].evidenceId = null;
		assertOutcome(observation, evidence, 'inconclusive', 'evidence_incomplete', step);
	}
});

test('a missing, stale or filtered view cannot prove a failure', () => {
	for (const step of views) {
		const { observation, evidence } = fixture();
		const check = (patch, reason) => assertOutcome({ ...observation, [step]: patch && { ...observation[step], ...patch } },
			evidence, 'inconclusive', reason, step);
		check(null, 'evidence_incomplete');
		check({ complete: false, rows: [] }, 'list_incomplete');
		check({ documentId: null }, step === 'afterReload' ? 'reload_unverified' : 'evidence_incomplete');
		if (step === 'afterSave') check({ documentId: 'new', rows: [] }, 'evidence_incomplete');
		if (step === 'afterReload') check({ documentId: 'd1', ready: false }, 'reload_unverified');
	}
});

test('an incorrect label or duplicate fails at the first affected view', () => {
	for (const step of ['afterSave', 'afterReload']) {
		const { observation, evidence } = fixture();
		const rows = observation[step].rows;
		rows[0].label = 'demo note';
		const result = assertOutcome(observation, evidence, 'failed', 'label_mismatch', step);
		assert.match(result.observed, /"demo note"/);
		rows.push({ reference: 'R1', label: observation.label });
		assertOutcome(observation, evidence, 'failed', 'duplicate_row', step);
	}
});

test('a recheck requires new proof and a fresh document in the same run, build, view and account', () => {
	const { observation, evidence } = fixture();
	observation.afterReload.rows = [];
	const compare = (read, proof) => verifyReloadRecheck(observation, evidence, read, proof);
	assert.equal(compare(null), 'inconclusive');
	for (const patch of [
		{ attemptId: 'attempt-1' }, { runId: 'other' }, { origin: 'http://127.0.0.1:4181' },
		{ viewKey: 'mobile' }, { buildSha: 'b'.repeat(40) }
	]) {
		const { read, proof } = followUp(observation);
		Object.assign(read.identity, patch);
		Object.assign(proof[0].identity, patch);
		assert.equal(compare(read, proof), 'inconclusive');
	}
	for (const patch of [
		{ documentId: 'd1' }, { documentId: 'd2' }, { documentId: null }, { account: null },
		{ account: 'B' }, { ready: false }, { complete: false }, { evidenceId: null }
	]) {
		const { read, proof } = followUp(observation);
		Object.assign(read.afterReload, patch);
		assert.equal(compare(read, proof), 'inconclusive');
	}
	const { read, proof } = followUp(observation);
	assert.throws(() => compare({ ...read, submission: observation.submission }, proof), TypeError);
	assert.throws(() => compare(read, evidence), /different observation identity/);
	assert.throws(() => compare(read, [{ ...proof[0], step: 'afterSave' }]), /wrong step/);
	read.afterReload.evidenceId = proof[0].id = 'e5';
	assert.equal(compare(read, proof), 'inconclusive');
});

test('a different mismatch or a later reload of an immediate failure cannot confirm the original defect', () => {
	const { observation, evidence } = fixture();
	const { read, proof } = followUp(observation);
	const check = expected => assert.equal(verifyReloadRecheck(observation, evidence, read, proof), expected);
	check('inconclusive');
	observation.afterReload.rows[0].label = 'Wrong';
	read.afterReload.rows[0].label = 'Different';
	check('inconclusive');
	read.afterReload.rows[0].label = 'Wrong';
	check('reproduced');
	observation.afterReload.rows.push({ reference: 'R1', label: observation.label });
	check('inconclusive');
	read.afterReload.rows = structuredClone(observation.afterReload.rows);
	check('reproduced');
	observation.afterSave.rows = [];
	check('inconclusive');
});

test('rejects invalid observations and evidence from a different attempt or step', () => {
	const { observation, evidence } = fixture();
	assert.throws(() => verifyBusinessOutcome(null), TypeError);
	assert.throws(() => verifyBusinessOutcome(Object.create(observation), evidence), TypeError);
	assert.throws(() => verifyBusinessOutcome({ ...observation, afterSave: [] }, evidence), TypeError);
	assert.throws(() => verifyBusinessOutcome({ ...observation, ledger: 1 }, evidence), TypeError);
	assert.throws(() => verifyBusinessOutcome({ ...observation, label: '   ' }, evidence), TypeError);
	assert.throws(() => verifyBusinessOutcome({ ...observation, writeAllowed: 'yes' }, evidence), TypeError);
	assert.throws(() => verifyBusinessOutcome(observation, null), TypeError);
	assert.throws(() => verifyBusinessOutcome(observation, [{}]), TypeError);
	assert.throws(() => verifyBusinessOutcome({ ...observation, identity: { ...observation.identity, revision: 2 } }, evidence), TypeError);
	assert.throws(() => verifyBusinessOutcome({ ...observation, afterReload: { ...observation.afterReload, evidenceId: 'e4' } }, []), /wrong step/);
	assert.throws(() => verifyBusinessOutcome(observation, [...evidence, evidence[0]]), /Duplicate/);
	evidence[4].identity.attemptId = 'attempt-2';
	assert.throws(() => verifyBusinessOutcome(observation, evidence), /different observation identity/);
	evidence[4].identity.attemptId = 'attempt-1';
	evidence[4].step = 'afterSave';
	assert.throws(() => verifyBusinessOutcome(observation, evidence), /wrong step/);
});
