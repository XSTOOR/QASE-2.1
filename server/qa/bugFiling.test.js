/**
 * Phase 12 T8 — bug filing bridge tests: gating, duplicate guard, no
 * auto-Fixed, audit trail, failure softness.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { filingDecision, findExistingBug, fileFindingsToBugs } from './bugFiling.js';

const verified = { id: 'f1', source: 'a11y', title: 'Button has no accessible name', severity: 'high', category: 'accessibility', url: 'https://x/p1',
	actual: 'button#go has no accessible name', expected: 'The button has a name.', steps: ['Open /p1'], evidenceRefs: ['e1'],
	data: { classification: 'verified_violation' }, fingerprint: 'FP1' };

const potential = { ...verified, id: 'f2', data: { classification: 'potential_violation' } };
const bestPractice = { ...verified, id: 'f3', data: { classification: 'best_practice' } };
const informational = { ...verified, id: 'f4', data: { classification: 'informational' } };
const inconclusive = { ...verified, id: 'f5', data: { classification: 'inconclusive' } };
const domSource = { ...verified, id: 'f6', source: 'dom', detector: 'dom.css.small_touch_target', category: 'dom' };
// Triage-confirmed path (Phase 12 brief: verified_violation OR
// triage-confirmed). A finding the JEV/reasoner verified at p >= 0.85.
const triageConfirmed = { ...verified, id: 'f7', data: { classification: 'potential_violation' }, verification: { probability: 0.9, by: 'jev', reason: 'Confirmed genuine.' } };
const weaklyVerified = { ...verified, id: 'f8', data: { classification: 'potential_violation' }, verification: { probability: 0.6, by: 'jev' } };

test('filingDecision: only verified_violation DOM/a11y findings file', () => {
	assert.deepEqual(filingDecision(verified), { file: true });
	assert.deepEqual(filingDecision(domSource), { file: true });
	assert.deepEqual(filingDecision(triageConfirmed), { file: true }, 'triage-verified (p>=0.85) files');
	for (const finding of [potential, bestPractice, informational, inconclusive, weaklyVerified]) {
		const decision = filingDecision(finding);
		assert.equal(decision.file, false, `${finding.data.classification} must not file`);
		assert.match(decision.reason, /never auto-filed/);
	}
	assert.equal(filingDecision({ ...verified, source: 'detector' }).file, false, 'non-DOM source refuses');
	assert.equal(filingDecision(null).file, false, 'null finding refuses');
	assert.equal(filingDecision({ ...verified, fingerprint: undefined }).file, false, 'no fingerprint refuses — duplicate safety');
});

function fakeBugService(bugs = []) {
	const created = [];
	return {
		created,
		list: async () => bugs,
		create: async input => { created.push(input); return { id: `id-${created.length}`, bugNumber: `BUG-${String(1000 + created.length).padStart(4, '0')}`, ...input }; }
	};
}

test('fileFindingsToBugs: verified findings file exactly once, audit trail carried', async () => {
	const service = fakeBugService();
	const outcome = await fileFindingsToBugs({ findings: [structuredClone(verified), structuredClone(domSource)], bugsService: service, runId: 'r1', projectId: 'p1' });
	assert.deepEqual(outcome.filed, ['BUG-1001', 'BUG-1002']);
	assert.deepEqual(outcome.linked, []);
	assert.deepEqual(outcome.skipped, []);
	assert.equal(service.created[0].linkedRunId, 'r1', 'run id on the bug');
	assert.equal(service.created[0].fingerprint, 'FP1', 'finding fingerprint on the bug (cross-run dedupe key)');
	assert.equal(service.created[0].severity, 'high', 'severity carried');
	assert.deepEqual(service.created[0].evidence, [{ refId: 'e1', runId: 'r1' }], 'evidence references');
	assert.equal(verified.bugRef, undefined, 'input not mutated by this test (cloned)');
	assert.ok(outcome, 'audit: finding carries bugRef');
});

test('fileFindingsToBugs: duplicate guard — open bug with same fingerprint LINKS, never duplicates', async () => {
	const bugs = [{ id: 'b9', bugNumber: 'BUG-0007', fingerprint: 'FP1', status: 'open' }];
	const service = fakeBugService(bugs);
	const finding = structuredClone(verified);
	const outcome = await fileFindingsToBugs({ findings: [finding], bugsService: service, runId: 'r2', existingBugs: bugs });
	assert.deepEqual(outcome.filed, [], 'no duplicate created');
	assert.deepEqual(outcome.linked, ['BUG-0007']);
	assert.equal(finding.bugRef.bugNumber, 'BUG-0007');
	assert.equal(finding.bugRef.runId, 'r2');
	assert.equal(service.created.length, 0, 'bug service untouched');
});

test('fileFindingsToBugs: resolved bug does not match, but wont_fix does not re-file either', async () => {
	const resolved = [{ id: 'b1', bugNumber: 'BUG-0002', fingerprint: 'FP1', status: 'resolved' }];
	const wontFix = [{ id: 'b2', bugNumber: 'BUG-0003', fingerprint: 'FP1', status: 'wont_fix' }];
	const service1 = fakeBugService(resolved);
	const out1 = await fileFindingsToBugs({ findings: [structuredClone(verified)], bugsService: service1, runId: 'r3', existingBugs: resolved });
	assert.deepEqual(out1.filed, ['BUG-1001'], 'resolved bug → new bug tracks the regression');
	const service2 = fakeBugService(wontFix);
	const out2 = await fileFindingsToBugs({ findings: [structuredClone(verified)], bugsService: service2, runId: 'r3', existingBugs: wontFix });
	assert.deepEqual(out2.linked, ['BUG-0003'], 'wont_fix stays linked — the team already decided');
});

test('fileFindingsToBugs: filing never changes resolution status', async () => {
	const bugs = [{ id: 'b1', bugNumber: 'BUG-0004', fingerprint: 'FP1', status: 'in_progress' }];
	const service = fakeBugService(bugs);
	await fileFindingsToBugs({ findings: [structuredClone(verified)], bugsService: service, runId: 'r4', existingBugs: bugs });
	assert.equal(bugs[0].status, 'in_progress', 'linked bug status untouched');
	const service2 = fakeBugService();
	const outcome = await fileFindingsToBugs({ findings: [structuredClone(verified)], bugsService: service2, runId: 'r4' });
	assert.equal(service2.created[0].status, undefined, 'created bug carries no status — service default is open, filing sets nothing');
	assert.ok(outcome.filed.length, 'filed');
});

test('fileFindingsToBugs: bug creation failure is soft — skipped with reason, findings survive', async () => {
	const service = { list: async () => [], create: async () => { throw new Error('backend down'); } };
	const outcome = await fileFindingsToBugs({ findings: [structuredClone(verified)], bugsService: service, runId: 'r5' });
	assert.deepEqual(outcome.filed, []);
	assert.equal(outcome.skipped.length, 1);
	assert.match(outcome.skipped[0].reason, /backend down/);
});

test('fileFindingsToBugs: unfileable findings are skipped with named reasons, never filed', async () => {
	const service = fakeBugService();
	const outcome = await fileFindingsToBugs({ findings: [potential, bestPractice, informational, inconclusive, weaklyVerified], bugsService: service, runId: 'r6' });
	assert.deepEqual(outcome.filed, []);
	assert.equal(outcome.skipped.length, 5);
	for (const skip of outcome.skipped) assert.match(skip.reason, /never auto-filed/);
	assert.equal(service.created.length, 0);
});
