import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	validateExpectedResult,
	scoreConfidence,
	classifyRisk,
	executionAllowed,
	forcesReview,
	reviewStatusForSource,
	EXPECTED_RESULT_VERSION,
	CONFIDENCE_CLASSES,
	RISK_LEVELS,
} from './expectedResult.js';

function candidate(overrides = {}) {
	return {
		title: 'Full name field accepts exactly 40 characters',
		targetPage: 'https://app.test/settings',
		selector: 'form#profile input#name',
		elementId: 'e2',
		preconditions: ['The settings page is loaded.'],
		steps: ['Navigate to https://app.test/settings', 'Type 40 characters into the field', 'Attempt to submit'],
		testData: 'A'.repeat(40),
		expected: { text: 'The field accepts the full 40 characters.', source: 'observed', evidenceRefs: ['0.fixture.1'] },
		priority: 'medium',
		category: 'boundary',
		generationSource: 'dom',
		selectorReliability: 'valid',
		assumptionNotes: ['Constraint from inspection.'],
		...overrides,
	};
}

const context = {
	pages: [
		{
			url: 'https://app.test/settings',
			elements: [
				{ elementId: 'e2', selector: 'form#profile input#name', inputConstraints: { maxlength: 40, required: true } },
				{ elementId: 'e5', selector: 'a[href="/docs"]' },
			],
		},
	],
};

// --- validateExpectedResult --------------------------------------------------

test('observed with evidence refs: ok, not demoted, no forced review', () => {
	const result = validateExpectedResult(candidate());
	assert.equal(result.ok, true);
	assert.equal(result.source, 'observed');
	assert.equal(result.demoted, false);
	assert.equal(result.reviewRequired, false);
	assert.ok(result.reasons.length >= 1);
});

test('observed WITHOUT evidence refs: demoted to ai_inferred, review required', () => {
	const result = validateExpectedResult(candidate({ expected: { text: 'Something.', source: 'observed', evidenceRefs: [] } }));
	assert.equal(result.ok, true);
	assert.equal(result.source, 'ai_inferred');
	assert.equal(result.demoted, true);
	assert.equal(result.reviewRequired, true);
	assert.ok(result.reasons[0].includes('demoted'));
});

test('requirement claim WITHOUT supplied specifications: demoted to unknown', () => {
	const result = validateExpectedResult(candidate({ expected: { text: 'The name must be 40 chars max.', source: 'requirement', evidenceRefs: ['REQ-12'] } }));
	assert.equal(result.demoted, true);
	assert.equal(result.source, 'unknown');
	assert.equal(result.reviewRequired, true);
});

test('requirement claim with UNRELATED specifications: still demoted (no silent acceptance)', () => {
	const result = validateExpectedResult(
		candidate({ expected: { text: 'The name must be 40 chars max.', source: 'requirement', evidenceRefs: ['REQ-999'] } }),
		{ specifications: [{ title: 'REQ-1', text: 'The billing cycle is monthly.' }] });
	assert.equal(result.demoted, true, 'an unbacked claim must never be accepted just because specs exist');
	assert.equal(result.source, 'unknown');
	assert.equal(result.reviewRequired, true);
});

test('requirement claim WITH matching specification: kept, backed', () => {
	const result = validateExpectedResult(candidate({ expected: { text: 'The name must be 40 chars max.', source: 'requirement', evidenceRefs: ['REQ-12'] } }), { specifications: [{ title: 'REQ-12', text: 'The name must be 40 chars max.' }] });
	assert.equal(result.demoted, false);
	assert.equal(result.source, 'requirement');
	assert.equal(result.reviewRequired, false);
});

test('specification claim matching by record title: kept, backed', () => {
	const result = validateExpectedResult(candidate({ expected: { text: 'Asserted.', source: 'specification', evidenceRefs: [] } }), { specifications: [{ title: 'Full name field accepts exactly 40 characters' }] });
	assert.equal(result.demoted, false);
	assert.equal(result.source, 'specification');
});

test('ai_inferred and unknown: honest review-required semantics', () => {
	for (const source of ['ai_inferred', 'unknown']) {
		const result = validateExpectedResult(candidate({ expected: { text: 'Best guess.', source, evidenceRefs: [] } }));
		assert.equal(result.reviewRequired, true);
		assert.equal(result.demoted, false);
		assert.ok(result.reasons.some(r => r.includes('review') || r.includes('confirm') || r.includes('evidenced')));
	}
});

test('invalid source class: rejected to unknown with reason', () => {
	const result = validateExpectedResult(candidate({ expected: { text: 'x', source: 'divined' } }));
	assert.equal(result.ok, false);
	assert.equal(result.source, 'unknown');
	assert.equal(result.demoted, true);
	assert.equal(result.reviewRequired, true);
});

test('empty expected text: rejected', () => {
	const result = validateExpectedResult(candidate({ expected: { text: '   ', source: 'observed', evidenceRefs: ['x'] } }));
	assert.equal(result.ok, false);
	assert.ok(result.reasons[0].includes('empty'));
});

test('reviewStatusForSource: uncertain sources are always Pending Review', () => {
	assert.equal(reviewStatusForSource('unknown'), 'Pending Review');
	assert.equal(reviewStatusForSource('ai_inferred'), 'Pending Review');
	assert.equal(reviewStatusForSource('observed'), 'Pending Review');
	assert.equal(reviewStatusForSource('requirement'), 'Pending Review');
});

// --- scoreConfidence --------------------------------------------------------

test('fully-evidenced record scores High with transparent rationale', () => {
	const result = scoreConfidence(candidate(), { resolution: { tier: 'id' }, context });
	assert.ok(result.score > 0.75, `score ${result.score}`);
	assert.equal(result.class, 'High');
	assert.ok(result.rationale.length >= 4, 'rationale must explain every weight term');
	assert.ok(result.rationale.some(r => r.includes('observed')));
	assert.ok(result.rationale.some(r => r.includes('tier')));
});

test('unevidenced expectation + weak resolution scores Low/Insufficient, never High', () => {
	const weak = candidate({
		expected: { text: 'Guess.', source: 'unknown', evidenceRefs: [] },
		preconditions: [],
		steps: ['Do the thing'],
		testData: null,
		selectorReliability: '',
	});
	const result = scoreConfidence(weak, { resolution: { tier: 'none' } });
	assert.ok(['Low', 'Insufficient Evidence'].includes(result.class), `class ${result.class}`);
	assert.ok(result.score < 0.5);
});

test('boundary category without evidenced constraints loses the constraint term', () => {
	const record = candidate({ selector: 'a[href="/docs"]', elementId: 'e5' });
	const withConstraints = scoreConfidence(candidate(), { resolution: { tier: 'id' }, context });
	const without = scoreConfidence(record, { resolution: { tier: 'id' }, context });
	assert.ok(without.score < withConstraints.score);
	assert.ok(without.rationale.some(r => r.includes('WITHOUT evidenced constraints')));
});

test('duplicate penalty subtracts proportionally to the classification', () => {
	const record = candidate();
	const clean = scoreConfidence(record, { resolution: { tier: 'id' }, context });
	const exact = scoreConfidence(record, { resolution: { tier: 'id' }, context, duplicate: { kind: 'Exact Duplicate' } });
	const likely = scoreConfidence(record, { resolution: { tier: 'id' }, context, duplicate: { kind: 'Likely Duplicate' } });
	const related = scoreConfidence(record, { resolution: { tier: 'id' }, context, duplicate: { kind: 'Related Scenario' } });
	assert.ok(exact.score < likely.score, `exact ${exact.score} < likely ${likely.score}`);
	assert.ok(likely.score < related.score, `likely ${likely.score} < related ${related.score}`);
	assert.ok(related.score < clean.score, `related ${related.score} < clean ${clean.score}`);
	assert.ok(exact.rationale.some(r => r.includes('Exact Duplicate')));
});

test('model self-rating is a weak, capped signal', () => {
	const high = scoreConfidence(candidate({ confidenceInputs: { modelSelfRating: 1 } }), { resolution: { tier: 'id' }, context });
	const low = scoreConfidence(candidate({ confidenceInputs: { modelSelfRating: 0 } }), { resolution: { tier: 'id' }, context });
	assert.ok(high.score - low.score <= 0.11, `self-rating delta must be ≤ 0.10 weight, got ${high.score - low.score}`);
});

test('scores are bounded 0..1 and rationale always present', () => {
	const record = candidate();
	for (const duplicate of [null, { kind: 'Exact Duplicate' }, { kind: 'Likely Duplicate' }]) {
		const result = scoreConfidence(record, { resolution: { tier: 'extension' }, context, duplicate });
		assert.ok(result.score >= 0 && result.score <= 1);
		assert.ok(result.rationale.length >= 4);
	}
});

test('CONFIDENCE_CLASSES matches the 4 required classes', () => {
	assert.deepEqual([...CONFIDENCE_CLASSES], ['High', 'Medium', 'Low', 'Insufficient Evidence']);
});

// --- classifyRisk ------------------------------------------------------------

test('irreversible language → Destructive', () => {
	const result = classifyRisk(candidate({ steps: ['Delete the record (irreversible)'] }));
	assert.equal(result.level, 'Destructive');
	assert.equal(result.requiresApproval, true);
});

test('delete-class operations → High', () => {
	assert.equal(classifyRisk(candidate({ steps: ['Click the delete button'] })).level, 'High');
	assert.equal(classifyRisk(candidate({ title: 'Remove the account record' })).level, 'High');
});

test('payment-class operations → High', () => {
	assert.equal(classifyRisk(candidate({ steps: ['Complete the checkout with a real card'] })).level, 'High');
	assert.equal(classifyRisk(candidate({ title: 'Purchase the subscription' })).level, 'High');
});

test('publish-class operations → High', () => {
	assert.equal(classifyRisk(candidate({ steps: ['Publish the article'] })).level, 'High');
	assert.equal(classifyRisk(candidate({ title: 'Deploy the release to production' })).level, 'High');
});

test('submit/confirm/send/reset → Medium (approval required)', () => {
	assert.equal(classifyRisk(candidate({ steps: ['Submit the form'] })).level, 'Medium');
	assert.equal(classifyRisk(candidate({ steps: ['Confirm the order'] })).level, 'Medium');
	assert.equal(classifyRisk(candidate({ steps: ['Reset the password'] })).level, 'Medium');
	assert.equal(classifyRisk(candidate({ steps: ['Send the message'] })).level, 'Medium');
});

test('auth material → Medium with synthetic-data note', () => {
	// base candidate's steps contain 'submit' (Medium via destructive list);
	// swap them for read-only steps so the AUTH branch is what fires.
	const result = classifyRisk(candidate({ steps: ['Navigate to the page', 'Observe the login form'], testData: 'password=hunter2' }));
	assert.equal(result.level, 'Medium');
	assert.ok(result.reasons.some(r => r.includes('synthetic')));
});

test('read-only observation → Low, no approval', () => {
	const result = classifyRisk(candidate({ steps: ['Observe the chart renders', 'Verify data points'], testData: null, title: 'Chart renders on dashboard' }));
	assert.equal(result.level, 'Low');
	assert.equal(result.requiresApproval, false);
});

test('generator riskHint escalates when text alone looks benign', () => {
	const record = candidate({ steps: ['Click the button'], title: 'Click the control', riskHint: 'high' });
	assert.equal(classifyRisk(record).level, 'High');
	// candidate() base steps contain 'Attempt to submit' → Medium via the
	// destructive list fires BEFORE the riskHint branch; use benign steps so
	// the hint itself is what escalates.
	assert.equal(classifyRisk(candidate({ steps: ['Observe the control'], riskHint: 'destructive' })).level, 'Destructive');
	assert.equal(classifyRisk(candidate({ steps: ['Observe the control'], riskHint: 'review' })).level, 'Manual Review');
});

test('RISK_LEVELS matches the 5 required levels', () => {
	assert.deepEqual([...RISK_LEVELS], ['Low', 'Medium', 'High', 'Destructive', 'Manual Review']);
});

// --- execution gate ----------------------------------------------------------

test('forcesReview: Low / Insufficient confidence OR uncertain validated source', () => {
	const high = { score: 0.9, class: 'High', rationale: [] };
	const low = { score: 0.3, class: 'Low', rationale: [] };
	const insufficient = { score: 0.1, class: 'Insufficient Evidence', rationale: [] };
	assert.equal(forcesReview(high, { source: 'observed' }), false);
	assert.equal(forcesReview(low, { source: 'observed' }), true);
	assert.equal(forcesReview(insufficient, { source: 'observed' }), true);
	assert.equal(forcesReview(high, { source: 'unknown' }), true);
	assert.equal(forcesReview(high, { source: 'ai_inferred' }), true);
	assert.equal(forcesReview(high, null), false); // no validation performed: confidence alone decides
});

test('executionAllowed: only Low-risk, evidence-backed records pass', () => {
	// read-only steps so risk is genuinely Low (base candidate has 'Attempt to submit' → Medium)
	assert.equal(executionAllowed(candidate({ steps: ['Navigate to the page', 'Observe the field', 'Count the characters accepted'] })), true);
	assert.equal(executionAllowed(candidate({ steps: ['Submit the form'] })), false); // Medium risk
	assert.equal(executionAllowed(candidate({ expected: { text: 'Guess.', source: 'unknown', evidenceRefs: [] } })), false); // review required
	assert.equal(executionAllowed(candidate({ steps: ['Delete everything'] })), false);
});

test('executionAllowed reads the VALIDATED source — demotions cannot be bypassed', () => {
	const record = candidate({ steps: ['Observe the field'] });
	const validation = validateExpectedResult(record); // observed + refs → stays observed
	assert.equal(executionAllowed(record, { validationResult: validation }), true);
	// A raw 'requirement' claim that validation DEMOTES to unknown:
	const claimed = candidate({ steps: ['Observe the field'], expected: { text: 'Asserted requirement.', source: 'requirement', evidenceRefs: ['REQ-404'] } });
	const demoted = validateExpectedResult(claimed); // → unknown, reviewRequired
	assert.equal(demoted.source, 'unknown');
	assert.equal(executionAllowed(claimed, { validationResult: demoted }), false, 'gate must see the demoted source');
	// Without the validation result passed, the raw claim still gates closed for
	// uncertain sources only — the wiring contract requires the validated input:
	assert.equal(executionAllowed(claimed), true, 'raw-claim path is unvalidated; #22676 MUST pass validationResult');
	// Low confidence also blocks:
	assert.equal(executionAllowed(record, { confidenceResult: { class: 'Low' } }), false);
	assert.equal(executionAllowed(record, { confidenceResult: { class: 'Insufficient Evidence' } }), false);
});

test('auth material with plurals ("Enter credentials") → Medium', () => {
	const result = classifyRisk(candidate({ steps: ['Enter credentials', 'Click sign in'], testData: null }));
	assert.equal(result.level, 'Medium');
	assert.ok(result.reasons.some(r => r.includes('synthetic')));
});

test('EXPECTED_RESULT_VERSION exported', () => {
	assert.equal(EXPECTED_RESULT_VERSION, '1.0.0');
});
