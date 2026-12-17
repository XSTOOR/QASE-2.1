/**
 * Phase 12 (#22878) · Verification checklist + 6-class duplicate label tests.
 *
 * Ticket requirements covered:
 * - 10 verification questions answered from observed evidence, default unknown
 * - AI-inferred expectations NEVER count as approved (Q9 'no')
 * - 6 outcomes reuse classifyFinding (no re-implementation)
 * - promotion gate: potential/inconclusive never confirm without additional
 *   verification; verified_defect still requires expected-vs-actual + evidence
 * - 6 duplicate labels over existing scores with thresholds
 * - Requires Manual Review band 0.72–0.80 never auto-merges
 * - exact-duplicate linking is append-only, never deletes/overwrites
 * - duplicate report carries existing reference, score, matched attributes,
 *   differences, recommended action
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
	VERIFICATION_VERSION, VERIFICATION_QUESTIONS, answerVerificationQuestions,
	verifyFinding, verificationDuplicateRecord,
} from './verification.js';
import { classifyDuplicate, detectDuplicates, linkExactDuplicate, DUPLICATE_LABELS, RECOMMENDED_ACTION } from './duplicates.js';

function findingFixture(overrides = {}) {
	return {
		id: 'f1', title: 'Submit button does nothing', severity: 'high', category: 'functional',
		url: 'https://app.test/checkout', selector: '#submit', expected: 'Form submits', actual: 'Nothing happens',
		viewports: ['1280x720', '375x667'], evidenceRefs: [{ type: 'console', id: 'c1' }, { type: 'network', id: 'n1' }],
		artifactId: 'ART-00000001', verification: { probability: 0.85 }, ts: 100,
		...overrides,
	};
}

test('VERIFICATION_QUESTIONS has the 10 questions with ids Q1–Q10', () => {
	assert.equal(VERIFICATION_QUESTIONS.length, 10);
	assert.deepEqual(VERIFICATION_QUESTIONS.map(q => q.id), ['Q1', 'Q2', 'Q3', 'Q4', 'Q5', 'Q6', 'Q7', 'Q8', 'Q9', 'Q10']);
	for (const q of VERIFICATION_QUESTIONS) assert.ok(q.question.length > 10);
});

test('answers default to unknown — never guessed yes', () => {
	const answers = answerVerificationQuestions({}, {});
	for (const id of Object.keys(answers)) {
		// Q10 is derived from the promotion gate, not guessed — 'yes' means
		// additional verification IS required for an empty input, which is the
		// honest answer. Everything else must be 'unknown'.
		if (id === 'Q10') continue;
		assert.equal(answers[id], 'unknown', id);
	}
});

test('Q1 reproducible only with multi-viewport / multi-run / strong verification', () => {
	const one = answerVerificationQuestions({ id: 'x' }, {});
	assert.equal(one.Q1, 'unknown');
	const twoViewports = answerVerificationQuestions(findingFixture(), {});
	assert.equal(twoViewports.Q1, 'yes');
	const twoRuns = answerVerificationQuestions({ id: 'x' }, { runCount: 2 });
	assert.equal(twoRuns.Q1, 'yes');
	const probabilityOnly = answerVerificationQuestions({ id: 'x', verification: { probability: 0.7 } }, {});
	assert.equal(probabilityOnly.Q1, 'yes');
	const weakProbability = answerVerificationQuestions({ id: 'x', verification: { probability: 0.4 } }, {});
	assert.equal(weakProbability.Q1, 'unknown');
});

test('Q2/Q9 — expected behavior markers count; bare finding.expected does NOT', () => {
	const bare = answerVerificationQuestions(findingFixture({ data: undefined, evidence: undefined, artifactId: undefined }), {});
	assert.equal(bare.Q2, 'unknown');

	const withMarker = answerVerificationQuestions(findingFixture({ data: { expectedBehavior: 'The form submits and shows a confirmation.' } }), {});
	assert.equal(withMarker.Q2, 'yes');
	assert.equal(withMarker.Q9, 'yes');

	const reviewedCase = answerVerificationQuestions(findingFixture({ detector: 'reviewed_case', data: undefined }), {});
	assert.equal(reviewedCase.Q9, 'yes');
});

test('Q9 — AI-inferred expectations are explicitly NO, never yes', () => {
	const aiInferred = answerVerificationQuestions(findingFixture({ expectedSource: 'ai-inferred', data: undefined }), {});
	assert.equal(aiInferred.Q9, 'no');
	const aiInferredData = answerVerificationQuestions(findingFixture({ data: { expectedSource: 'ai-inferred' } }), {});
	assert.equal(aiInferredData.Q9, 'no');
});

test('Q4 evidence availability from artifact / evidenceRefs / evidence text', () => {
	const none = answerVerificationQuestions({ id: 'x' }, {});
	assert.equal(none.Q4, 'unknown');
	assert.equal(answerVerificationQuestions({ artifactId: 'ART-1' }, {}).Q4, 'yes');
	assert.equal(answerVerificationQuestions({ evidenceRefs: [{ type: 'console', id: 'c1' }, { type: 'network', id: 'n1' }] }, {}).Q4, 'yes');
});

test('Q5 environment signal flips to no; observed app-side reachability to yes', () => {
	const env = answerVerificationQuestions(findingFixture({ detector: 'page.unreachable' }), {});
	assert.equal(env.Q5, 'no');
	const unreachable = answerVerificationQuestions(findingFixture(), { targetReachable: false });
	assert.equal(unreachable.Q5, 'no');
	const baseError = answerVerificationQuestions(findingFixture(), { baseHttpStatus: 503 });
	assert.equal(baseError.Q5, 'no');
	// No reachability observation → unknown (never guessed yes)
	const noObservation = answerVerificationQuestions(findingFixture(), {});
	assert.equal(noObservation.Q5, 'unknown');
	const appSide = answerVerificationQuestions(findingFixture(), { targetReachable: true });
	assert.equal(appSide.Q5, 'yes');
});

test('Q6 answered from context existingBugMatch / bugsChecked', () => {
	assert.equal(answerVerificationQuestions(findingFixture(), {}).Q6, 'unknown');
	assert.equal(answerVerificationQuestions(findingFixture(), { bugsChecked: true }).Q6, 'no');
	assert.equal(answerVerificationQuestions(findingFixture(), { existingBugMatch: { bugNumber: 'BUG-12' } }).Q6, 'yes');
});

test('verifyFinding reuses classifyFinding outcomes — all 6 classes map', () => {
	// verified_defect via verification.probability >= 0.7
	const verified = verifyFinding(findingFixture(), {});
	assert.equal(verified.confidenceClass, 'verified_defect');
	assert.equal(verified.outcome, 'Verified Defect');
	assert.equal(verified.canConfirm, true);
	assert.equal(verified.needsAdditionalVerification, false);

	// environment_issue via detector + reachable context (classify.js env signal)
	const env = verifyFinding(findingFixture({ detector: 'page.unreachable', verification: { probability: 0.85 } }), { targetReachable: true });
	assert.equal(env.confidenceClass, 'environment_issue');
	assert.equal(env.outcome, 'Environment Issue');
	assert.equal(env.canConfirm, false);

	// informational via severity info
	const info = verifyFinding(findingFixture({ severity: 'info' }), {});
	assert.equal(info.outcome, 'Informational');

	// expected_behavior via the expectedBehavior marker (classify.js semantics)
	const expected = verifyFinding(findingFixture({ data: { expectedBehavior: 'The banner rotation is intentional by design.' } }), {});
	assert.equal(expected.outcome, 'Expected Behavior');

	// inconclusive via low verification probability
	const inconclusive = verifyFinding(findingFixture({ verification: { probability: 0.2 } }), {});
	assert.equal(inconclusive.outcome, 'Inconclusive');

	// potential_defect — weak evidence, no verification
	const potential = verifyFinding({
		id: 'p1', title: 'Off-by-one in counter', category: 'functional', severity: 'medium',
		expected: 'counter shows 3', actual: 'counter shows 4', confidence: 0.6,
	}, {});
	assert.equal(potential.outcome, 'Potential Defect');
});

test('verified_defect WITHOUT expected-vs-actual or evidence cannot confirm', () => {
	const noGap = verifyFinding(findingFixture({ actual: undefined }), {});
	assert.equal(noGap.canConfirm, false);
	assert.ok(noGap.blockers.some(b => b.includes('expected-vs-actual')));

	const noEvidence = verifyFinding(findingFixture({ artifactId: undefined, evidenceRefs: undefined, evidence: undefined, element: undefined }), {});
	assert.equal(noEvidence.canConfirm, false);
	assert.ok(noEvidence.blockers.some(b => b.includes('No supporting evidence')));
});

test('potential and inconclusive NEVER promote — blockers recorded', () => {
	const potential = verifyFinding({ id: 'p', title: 'x', category: 'functional', severity: 'medium', expected: 'a', actual: 'b', confidence: 0.6 }, {});
	assert.equal(potential.canConfirm, false);
	assert.ok(potential.needsAdditionalVerification);
	assert.ok(potential.blockers.length >= 1);

	const inconclusive = verifyFinding({ id: 'i', title: 'x', category: 'functional', severity: 'medium', expected: 'a', actual: 'b', confidence: 0.6, verification: { probability: 0.2 } }, {});
	assert.equal(inconclusive.canConfirm, false);
});

test('AI-inferred expected result blocks confirmation even for verified class', () => {
	const aiBacked = verifyFinding(findingFixture({ expectedSource: 'ai-inferred' }), {});
	assert.equal(aiBacked.confidenceClass, 'verified_defect');
	assert.equal(aiBacked.canConfirm, false);
	assert.ok(aiBacked.blockers.some(b => b.includes('AI-inferred')));
});

test('verificationDuplicateRecord carries label + reference + differences + action', () => {
	const matchResult = { status: 'confirmed_duplicate', matches: [{ kind: 'finding', id: 'f0', title: 'Submit button does nothing', matchScore: 1, matchedOn: ['fingerprint'] }] };
	const record = verificationDuplicateRecord({ finding: findingFixture(), matchResult, existingFinding: { id: 'f0', title: 'Submit button does nothing', severity: 'medium', url: 'https://app.test/checkout' } });
	assert.equal(record.label, 'Exact Duplicate');
	assert.equal(record.existingReference.kind, 'finding');
	assert.equal(record.score, 1);
	assert.deepEqual(record.matchedAttributes, ['fingerprint']);
	assert.ok(record.differences.includes('Severity: high vs medium'));
	assert.ok(record.recommendedAction.includes('never delete'));
});

test('classifyDuplicate maps score bands to the 6 labels', () => {
	const m = (matchScore, matchedOn = ['fingerprint']) => ({ status: 'matched', matches: [{ matchScore, matchedOn }] });
	assert.equal(classifyDuplicate(m(1)), 'Exact Duplicate');
	assert.equal(classifyDuplicate(m(0.95)), 'Exact Duplicate');
	assert.equal(classifyDuplicate(m(0.85)), 'Likely Duplicate');
	assert.equal(classifyDuplicate(m(0.80)), 'Likely Duplicate');
	assert.equal(classifyDuplicate(m(0.76)), 'Requires Manual Review');
	assert.equal(classifyDuplicate(m(0.72)), 'Requires Manual Review');
	assert.equal(classifyDuplicate(m(0.65)), 'Related Finding');
	assert.equal(classifyDuplicate(m(0.60)), 'Related Finding');
	assert.equal(classifyDuplicate(m(0.55)), 'Similar Symptom');
	assert.equal(classifyDuplicate(m(0.30)), 'Similar Symptom');
	assert.equal(classifyDuplicate({ status: 'new', matches: [] }), 'Unique');
	assert.equal(classifyDuplicate({}), 'Unique');
	assert.deepEqual(DUPLICATE_LABELS, ['Exact Duplicate', 'Likely Duplicate', 'Related Finding', 'Similar Symptom', 'Unique', 'Requires Manual Review']);
});

test('every label has a recommended action', () => {
	for (const label of DUPLICATE_LABELS) assert.ok(RECOMMENDED_ACTION[label].length > 20, label);
});

test('detectDuplicates uses existing machinery and reports matches with differences', () => {
	const existing = [findingFixture({ id: 'f0', severity: 'medium' })];
	const report = detectDuplicates({ finding: findingFixture(), existingFindings: existing });
	assert.equal(report.label, 'Exact Duplicate');
	assert.equal(report.matches.length, 1);
	const match = report.matches[0];
	assert.equal(match.id, 'f0');
	assert.equal(match.matchScore, 1);
	assert.ok(match.differences.includes('Severity: high vs medium'));
	assert.ok(report.recommendedAction.length > 20);

	const unique = detectDuplicates({ finding: findingFixture({ selector: '#other', fingerprint: 'zzz' }), existingFindings: existing });
	assert.ok(['Unique', 'Similar Symptom', 'Related Finding'].includes(unique.label));
});

test('detectDuplicates flags bug-side matches with bugNumber', () => {
	const existingBugs = [{ id: 'b1', bugNumber: 'BUG-77', title: 'Submit button does nothing', severity: 'high', category: 'functional', url: 'https://app.test/checkout', selector: '#submit', actual: 'Nothing happens', fingerprint: findingFixture().fingerprint }];
	const report = detectDuplicates({ finding: findingFixture(), existingFindings: [], existingBugs });
	assert.equal(report.label, 'Exact Duplicate');
	assert.equal(report.matches[0].bugNumber, 'BUG-77');
	assert.equal(report.matches[0].kind, 'bug');
});

test('linkExactDuplicate ONLY links Exact Duplicates, append-only', () => {
	const original = findingFixture({ id: 'f0' });
	const fresh = findingFixture({ id: 'f1', runId: 'run-2' });
	const result = linkExactDuplicate({ finding: fresh, existingFindings: [original] });
	assert.equal(result.skipped, false);
	assert.equal(result.label, 'Exact Duplicate');
	assert.ok(result.patch.dedupe.originalId === 'f0');
	assert.ok(result.occurrence.findingId === 'f1');
	// original untouched
	assert.ok(!original.dedupe);
	assert.ok(!original.occurrences);
});

test('linkExactDuplicate refuses non-exact labels with a reason', () => {
	const original = findingFixture({ id: 'f0', selector: '#submit', severity: 'low', category: 'content', url: 'https://app.test/contact' });
	const fresh = findingFixture({ id: 'f1' });
	const result = linkExactDuplicate({ finding: fresh, existingFindings: [original] });
	assert.equal(result.skipped, true);
	assert.ok(result.reason.includes('auto-linking is reserved'));
	assert.ok(!result.patch);
});

test('verifyFinding carries version + findingId + timestamp', () => {
	const result = verifyFinding(findingFixture(), {});
	assert.equal(result.version, VERIFICATION_VERSION);
	assert.equal(result.findingId, 'f1');
	assert.ok(Number.isFinite(result.verifiedAt));
});

test('Q10 answers no only for fully confirmed findings, yes otherwise', () => {
	const confirmed = verifyFinding(findingFixture(), {});
	assert.equal(confirmed.canConfirm, true);
	assert.equal(confirmed.answers.Q10, 'no');

	const potential = verifyFinding({ id: 'p', title: 'x', category: 'functional', severity: 'medium', expected: 'a', actual: 'b', confidence: 0.6 }, {});
	assert.equal(potential.canConfirm, false);
	assert.equal(potential.answers.Q10, 'yes');

	const aiBacked = verifyFinding(findingFixture({ expectedSource: 'ai-inferred' }), {});
	assert.equal(aiBacked.canConfirm, false);
	assert.equal(aiBacked.answers.Q10, 'yes');
});
