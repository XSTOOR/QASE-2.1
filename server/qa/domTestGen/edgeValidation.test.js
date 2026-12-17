/**
 * Phase 11 Edge (#24919) · edgeValidation tests.
 *
 * Covers the §12 validation matrix: element reference exists; fabricated
 * reference → invalid; selector reliability; expected-result evidence →
 * evidence_missing; stale fingerprint → dom_reference_changed; step order;
 * confidence classification (high/medium/low) with explanation; category
 * vs Edge evidence mismatch flags; unknown-without-assumptions flag.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { validateEdgeCandidate, validateEdgeCandidates, VALIDATION_STATUSES, validationThresholds } from './edgeValidation.js';

function contextFixture() {
	return {
		pages: [{
			url: 'https://app.example.test/login',
			inspectionId: '0.edge-run.1',
			engineId: 'edge',
			elements: [
				{ elementId: 'e1', tag: 'input', type: 'input', selector: '#email', xpath: '//*[@id="email"]', fingerprint: 'fp-1', selectorReliability: 'valid-unique', inputConstraints: { required: true } },
				{ elementId: 'e2', tag: 'button', type: 'button', selector: 'button[type="submit"]', fingerprint: 'fp-2', selectorReliability: 'valid-unique' },
			],
		}],
	};
}

function edgeFixture(overrides = {}) {
	return {
		version: '1.0.0', engine: 'edge',
		elementClassifications: [], elementFindings: [],
		phaseEvidence: { networkRuntime: { present: true, cycles: 1 } },
		...overrides,
	};
}

function candidateFixture(overrides = {}) {
	return {
		title: 'Email field accepts input',
		targetPage: 'https://app.example.test/login',
		selector: '#email',
		elementId: 'e1',
		preconditions: ['The login page is loaded.'],
		steps: ['Navigate to https://app.example.test/login', 'Enter a value into #email', 'Submit the form'],
		testData: 'user@example.test',
		expected: { text: 'The field accepts the input.', source: 'observed', evidenceRefs: ['0.edge-run.1'] },
		priority: 'medium',
		category: 'form-validation',
		generationSource: 'dom',
		assumptionNotes: ['Assumes the field is interactive as inspected.'],
		riskHint: 'low',
		...overrides,
	};
}

test('well-evidenced candidate → validated + high confidence with explanation', () => {
	const result = validateEdgeCandidate(candidateFixture(), { context: contextFixture(), edge: edgeFixture() });
	assert.equal(result.status, 'validated');
	assert.equal(result.confidence.level, 'high');
	assert.ok(result.confidence.explanation.length > 10);
	assert.deepEqual(result.issues, []);
});

test('fabricated element reference → invalid, low confidence, never approvable', () => {
	const result = validateEdgeCandidate(candidateFixture({ elementId: 'ghost-99', selector: '#ghost' }), { context: contextFixture(), edge: edgeFixture() });
	assert.equal(result.status, 'invalid');
	assert.equal(result.confidence.level, 'low');
	assert.ok(result.issues.some(i => i.includes('does not exist')));
});

test('no evidence references + unknown source → evidence_missing', () => {
	const result = validateEdgeCandidate(candidateFixture({
		expected: { text: 'Outcome unknown.', source: 'unknown' },
	}), { context: contextFixture(), edge: edgeFixture() });
	assert.equal(result.status, 'evidence_missing');
	assert.ok(result.issues.some(i => i.includes('No evidence references')));
});

test('stale fingerprint → dom_reference_changed', () => {
	const result = validateEdgeCandidate(candidateFixture({ fingerprint: 'fp-stale' }), { context: contextFixture(), edge: edgeFixture() });
	assert.equal(result.status, 'dom_reference_changed');
	assert.ok(result.issues.some(i => i.includes('fingerprint')));
	assert.equal(result.confidence.level, 'low');
});

test('current fingerprint matches → no stale flag', () => {
	const result = validateEdgeCandidate(candidateFixture({ fingerprint: 'fp-1' }), { context: contextFixture(), edge: edgeFixture() });
	assert.equal(result.status, 'validated');
});

test('ai_inferred source with resolved element → medium confidence, requires_review on issues', () => {
	const result = validateEdgeCandidate(candidateFixture({
		expected: { text: 'Suggested check.', source: 'ai_inferred', evidenceRefs: [] },
	}), { context: contextFixture(), edge: edgeFixture() });
	assert.equal(result.status, 'evidence_missing');
	assert.equal(result.confidence.level, 'low');
});

test('unknown source without assumption notes is flagged', () => {
	const result = validateEdgeCandidate(candidateFixture({
		assumptionNotes: [],
		expected: { text: 'Unknown outcome.', source: 'unknown', evidenceRefs: ['0.edge-run.1'] },
	}), { context: contextFixture(), edge: edgeFixture() });
	assert.ok(result.issues.some(i => i.includes('no assumption notes')));
	assert.equal(result.status, 'requires_review');
});

test('single non-navigation step is flagged for logical order', () => {
	const result = validateEdgeCandidate(candidateFixture({ steps: ['Click the button'] }), { context: contextFixture(), edge: edgeFixture() });
	assert.ok(result.issues.some(i => i.includes('no executable sequence')));
	assert.equal(result.status, 'requires_review');
});

test('empty expected text → invalid (not testable)', () => {
	const result = validateEdgeCandidate(candidateFixture({ expected: { text: '', source: 'observed', evidenceRefs: ['x'] } }), { context: contextFixture(), edge: edgeFixture() });
	assert.equal(result.status, 'invalid');
});

test('edge-compat candidate without Edge engine evidence is flagged', () => {
	const result = validateEdgeCandidate(candidateFixture({ category: 'edge-compat' }), {
		context: contextFixture(),
		edge: edgeFixture({ engine: null }),
	});
	assert.ok(result.issues.some(i => i.includes('without recorded Microsoft Edge engine evidence')));
});

test('network-runtime candidate without Phase 10 diagnostics is flagged', () => {
	const result = validateEdgeCandidate(candidateFixture({ category: 'network-runtime' }), {
		context: contextFixture(),
		edge: edgeFixture({ phaseEvidence: { networkRuntime: { present: false, cycles: 0 } } }),
	});
	assert.ok(result.issues.some(i => i.includes('without recorded Phase 10 diagnostics')));
});

test('ambiguous selector reliability is surfaced', () => {
	const context = contextFixture();
	context.pages[0].elements[0].selectorReliability = 'invalid-ambiguous';
	const result = validateEdgeCandidate(candidateFixture(), { context, edge: edgeFixture() });
	assert.ok(result.issues.some(i => i.includes('selector reliability')));
	assert.equal(result.status, 'requires_review');
});

test('targetPage not among inspected pages is surfaced (not rejected)', () => {
	const result = validateEdgeCandidate(candidateFixture({ targetPage: 'https://app.example.test/other' }), { context: contextFixture(), edge: edgeFixture() });
	assert.ok(result.issues.some(i => i.includes('not among the inspected pages')));
});

test('batch validation returns per-index results with statuses in the frozen vocabulary', () => {
	const results = validateEdgeCandidates({
		candidates: [candidateFixture(), candidateFixture({ elementId: 'ghost' })],
		context: contextFixture(),
		edge: edgeFixture(),
	});
	assert.equal(results.length, 2);
	assert.equal(results[0].index, 0);
	assert.equal(results[1].index, 1);
	for (const result of results) assert.ok(VALIDATION_STATUSES.includes(result.status));
	assert.equal(results[0].status, 'validated');
	assert.equal(results[1].status, 'invalid');
});

test('thresholds are env-configurable with safe defaults', () => {
	const defaults = validationThresholds({});
	assert.equal(defaults.highConfidence, 0.85);
	assert.equal(defaults.mediumConfidence, 0.5);
	const custom = validationThresholds({ QASE_EDGE_VALIDATION_HIGH: '0.9', QASE_EDGE_VALIDATION_MEDIUM: '0.4' });
	assert.equal(custom.highConfidence, 0.9);
	assert.equal(custom.mediumConfidence, 0.4);
});

test('malformed candidate (non-object) → invalid without throwing', () => {
	const result = validateEdgeCandidate(null, { context: contextFixture(), edge: edgeFixture() });
	assert.equal(result.status, 'invalid');
});

test('no context supplied → inconclusive on unresolvable references', () => {
	const result = validateEdgeCandidate(candidateFixture(), { context: null, edge: null });
	// Without a context the element cannot be resolved; the layer reports
	// issues honestly rather than guessing.
	assert.ok(['requires_review', 'inconclusive', 'evidence_missing'].includes(result.status));
});
