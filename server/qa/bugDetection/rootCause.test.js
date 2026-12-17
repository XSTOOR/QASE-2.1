/**
 * Phase 12 (#22879) · Root cause assessment record tests.
 *
 * Ticket requirements covered:
 * - 4 classes: Confirmed / Probable / Possible / Unknown
 * - Confirmed requires TECHNICAL evidence (≥2 distinct directly-supporting
 *   signal types); AI hint NEVER confirms (max probable)
 * - Unknown when no corroborating signals at all
 * - Alternative explanations listed from observed evidence with a
 *   distinguishing observation, never invented
 * - Correlation confidence carried over from the correlation hint, capped
 * - advisory only: finding never mutated
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { ROOT_CAUSE_VERSION, ROOT_CAUSE_CLASSES, assessRootCause, rootCauseLabel } from './rootCause.js';

function correlationFixture({ type = 'api_failure', types = ['network', 'dom_snapshot'], confidence = 0.7, refCount = 3 } = {}) {
	return {
		evidenceRefs: Array.from({ length: refCount }, (_, i) => ({ type: types[i % types.length], id: `ref-${i}`, ref: `ref ${i}`, ts: 1 })),
		rootCause: { type, confidence, hint: 'Correlation hint (not verified).', evidenceRefIds: ['ref-0', 'ref-1'] },
	};
}

test('ROOT_CAUSE_CLASSES are the four requested classes', () => {
	assert.deepEqual([...ROOT_CAUSE_CLASSES], ['confirmed', 'probable', 'possible', 'unknown']);
	assert.equal(ROOT_CAUSE_VERSION, '1.0.0');
});

test('two distinct directly-supporting types → Confirmed with technical-evidence rationale', () => {
	const assessment = assessRootCause({ finding: { id: 'f1' }, correlation: correlationFixture() });
	assert.equal(assessment.rootCauseClass, 'confirmed');
	assert.equal(assessment.type, 'api_failure');
	assert.ok(assessment.rationale.includes('evidenced'));
	assert.ok(assessment.signalTypes.includes('network'));
	assert.ok(assessment.signalTypes.includes('dom_snapshot'));
	assert.equal(assessment.correlationConfidence, 0.7);
});

test('one supporting type + ≥2 refs → Probable (single directly-explaining signal cannot confirm)', () => {
	const assessment = assessRootCause({ finding: { id: 'f1' }, correlation: correlationFixture({ types: ['network', 'network', 'dom_snapshot'] }) });
	// network appears twice + dom_snapshot once — but support filter for
	// api_failure requires BOTH network and dom_snapshot: distinct = 2 →
	// actually confirmed. Use a correlation whose types only partially support.
	const partial = assessRootCause({
		finding: { id: 'f1' },
		correlation: {
			evidenceRefs: [{ type: 'network', id: 'r1', ref: 'r', ts: 1 }, { type: 'interaction', id: 'r2', ref: 'r', ts: 1 }],
			rootCause: { type: 'js_exception', confidence: 0.6, hint: 'hint', evidenceRefIds: ['r1'] },
		},
	});
	// js_exception support = page_error, interaction, dom_snapshot, console —
	// only 'interaction' present (1 distinct) + 2 refs → probable.
	assert.equal(partial.rootCauseClass, 'probable');
	assert.ok(partial.rationale.includes('cannot alone confirm'));
});

test('weak support (one type, one ref) → Possible', () => {
	const assessment = assessRootCause({
		finding: { id: 'f1' },
		correlation: {
			evidenceRefs: [{ type: 'interaction', id: 'r1', ref: 'r', ts: 1 }],
			rootCause: { type: 'interaction_dead', confidence: 0.5, hint: 'hint', evidenceRefIds: ['r1'] },
		},
	});
	// interaction_dead support includes interaction: 1 distinct + 1 ref → possible
	assert.equal(assessment.rootCauseClass, 'possible');
	assert.ok(assessment.rationale.includes('Weak support'));
});

test('no corroborating signals → Unknown with honest reason', () => {
	const assessment = assessRootCause({ finding: { id: 'f1' }, correlation: null });
	assert.equal(assessment.rootCauseClass, 'unknown');
	assert.equal(assessment.type, null);
	assert.ok(assessment.rationale.includes('No corroborating'));
	assert.ok(assessment.alternativeExplanations.length >= 1);
});

test('correlation without root-cause hint but with signal types still assesses', () => {
	const assessment = assessRootCause({
		finding: { id: 'f1' },
		correlation: { evidenceRefs: [{ type: 'network', id: 'r1', ref: 'r', ts: 1 }, { type: 'dom_snapshot', id: 'r2', ref: 'r', ts: 1 }] },
	});
	// type defaults to mixed (no hint): mixed's support list is empty, so no
	// observed signal directly supports 'mixed' — non-explaining → unknown.
	assert.equal(assessment.rootCauseClass, 'unknown');
	assert.equal(assessment.type, 'mixed');
	assert.ok(assessment.rationale.includes('do not directly support'));
});

test('AI hint cannot lift a refs-only possible (no explaining signal type) to probable', () => {
	const assessment = assessRootCause({
		finding: { id: 'f1' },
		correlation: {
			evidenceRefs: [{ type: 'console', id: 'r1', ref: 'r', ts: 1 }, { type: 'interaction', id: 'r2', ref: 'r', ts: 1 }],
			rootCause: { type: 'api_failure', confidence: 0.6, hint: 'h', evidenceRefIds: ['r1'] },
		},
		aiHint: { text: 'Likely an API outage.', source: 'bug-analysis' },
	});
	// api_failure support = network + dom_snapshot — neither observed →
	// non-explaining → unknown; the AI hint must NOT change that.
	assert.equal(assessment.rootCauseClass, 'unknown');
	assert.ok(assessment.aiAssisted.effect.includes('no technical evidence'));
});

test('AI hint raises Possible → Probable but NEVER Confirmed', () => {
	const weak = {
		finding: { id: 'f1' },
		correlation: {
			evidenceRefs: [{ type: 'interaction', id: 'r1', ref: 'r', ts: 1 }],
			rootCause: { type: 'interaction_dead', confidence: 0.5, hint: 'hint', evidenceRefIds: ['r1'] },
		},
		aiHint: { text: 'The handler may be unbound because the element was re-rendered.', source: 'bug-analysis' },
	};
	const assessment = assessRootCause(weak);
	assert.equal(assessment.rootCauseClass, 'probable');
	assert.ok(assessment.aiAssisted.text.includes('re-rendered'));
	assert.ok(assessment.aiAssisted.effect.includes('raised possible → probable'));
	// the class-change path itself enforces never-confirmed (see rationale)
	assert.ok(assessment.rationale.includes('never reaches confirmed'));

	// A confirmed-level assessment with an AI hint stays confirmed (hint
	// records no class change).
	const strong = assessRootCause({
		finding: { id: 'f2' },
		correlation: correlationFixture(),
		aiHint: { text: 'API outage is consistent.', source: 'bug-analysis' },
	});
	assert.equal(strong.rootCauseClass, 'confirmed');
	assert.ok(strong.aiAssisted.effect.includes('no class change'));
});

test('AI hint cannot rescue an Unknown (no technical evidence)', () => {
	const assessment = assessRootCause({ finding: { id: 'f1' }, correlation: null, aiHint: { text: 'Likely a race condition.', source: 'bug-analysis' } });
	assert.equal(assessment.rootCauseClass, 'unknown');
	assert.equal(assessment.aiAssisted.effect.includes('no technical evidence'), true);
});

test('alternative explanations come only from observed signal types, with distinguishing observations', () => {
	const assessment = assessRootCause({ finding: { id: 'f1' }, correlation: correlationFixture({ type: 'js_exception', types: ['page_error', 'interaction'] }) });
	for (const alt of assessment.alternativeExplanations) {
		assert.ok(alt.type);
		assert.ok(alt.description.length > 20);
		assert.ok(alt.distinguishingObservation.length > 30);
	}
	const types = assessment.alternativeExplanations.map(a => a.type);
	// api_failure requires network — not observed here → must not appear
	assert.ok(!types.includes('api_failure'));
});

test('assessment is advisory — the finding is never mutated', () => {
	const finding = { id: 'f1', title: 'x' };
	assessRootCause({ finding, correlation: correlationFixture() });
	assert.deepEqual(Object.keys(finding), ['id', 'title']);
});

test('correlationConfidence capped at 0.9 and floored at 0', () => {
	const high = assessRootCause({ finding: {}, correlation: correlationFixture({ confidence: 1.4 }) });
	assert.equal(high.correlationConfidence, 0.9);
	const none = assessRootCause({ finding: {}, correlation: { evidenceRefs: [{ type: 'network', id: 'r', ref: 'r', ts: 1 }] } });
	assert.equal(none.correlationConfidence, null);
});

test('falls back to finding.correlation when correlation argument is absent', () => {
	const finding = { id: 'f1', correlation: { evidenceRefs: [{ type: 'interaction', id: 'r1', ref: 'r', ts: 1 }], rootCause: { type: 'interaction_dead', confidence: 0.5, hint: 'h', evidenceRefIds: [] } } };
	const fromFinding = assessRootCause({ finding });
	const explicit = assessRootCause({ finding: { id: 'f1' }, correlation: finding.correlation });
	assert.equal(fromFinding.rootCauseClass, explicit.rootCauseClass);
	assert.equal(fromFinding.type, 'interaction_dead');
});

test('rootCauseLabel title-cases the classes', () => {
	assert.equal(rootCauseLabel('confirmed'), 'Confirmed');
	assert.equal(rootCauseLabel('probable'), 'Probable');
	assert.equal(rootCauseLabel('possible'), 'Possible');
	assert.equal(rootCauseLabel('unknown'), 'Unknown');
	assert.equal(rootCauseLabel('nonsense'), 'Unknown');
});

test('AI hint text is redacted (token-like values masked)', () => {
	const assessment = assessRootCause({
		finding: { id: 'f1' },
		correlation: null,
		aiHint: { text: 'key=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc.def leaked in handler', source: 'x' },
	});
	assert.ok(!assessment.aiAssisted.text.includes('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9'));
});

test('malformed inputs never throw', () => {
	assert.doesNotThrow(() => assessRootCause({}));
	assert.doesNotThrow(() => assessRootCause({ finding: null, correlation: 'garbage' }));
	assert.doesNotThrow(() => assessRootCause({ finding: {}, correlation: { evidenceRefs: 'nope' } }));
});
