/**
 * UIC-05 (#24547) — rule engine & variant/exception management unit tests.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	RULE_SEVERITIES,
	RULE_SOURCES,
	RULE_STATUSES,
	EXCEPTION_KINDS,
	normalizeRule,
	normalizeVariant,
	normalizeException,
	evaluateDiff,
	evaluateComparison,
	discoverCandidatesFromEvidence
} from './rules.js';

function diff(property, expected, actual, extra = {}) {
	return { property, expected, actual, group: 'A_typography', pages: { baseline: 'https://a.test', candidate: 'https://b.test' }, ...extra };
}

test('normalizers enforce bounded, whitelisted shapes (#24547)', () => {
	const rule = normalizeRule({ id: 'r1', property: 'border-radius', expected: '6px', tolerance: 1, severity: 'high' });
	assert.equal(rule.id, 'r1');
	assert.equal(rule.property, 'border-radius');
	assert.equal(rule.severity, 'high');
	assert.equal(rule.source, 'design-system');
	assert.equal(rule.status, 'approved');
	assert.equal(normalizeRule(null), null);
	assert.equal(normalizeRule({}), null);
	assert.equal(normalizeRule({ id: '', property: 'x' }), null);
	assert.equal(normalizeRule({ id: 'r', property: 'x', severity: 'bogus' }).severity, 'medium', 'unknown severity degrades to medium');
	// Auto-discovered rules default to pending-review.
	assert.equal(normalizeRule({ id: 'auto-1', property: 'width', source: 'auto-discovered' }).status, 'pending-review');

	const variant = normalizeVariant({ id: 'v1', properties: ['border-radius'], reason: 'compact variant' });
	assert.equal(variant.properties.length, 1);
	assert.equal(variant.reason, 'compact variant');
	assert.equal(variant.approved, false, 'variants are never approved by default');
	assert.equal(normalizeVariant({ id: 'v2', properties: [] }), null);
	assert.equal(normalizeVariant({ id: 'v2', properties: 'border-radius' }), null, 'non-array properties refused');

	const exception = normalizeException({ id: 'e1', kind: 'page', pages: ['https://legacy.test'], reason: 'legacy page exempt' });
	assert.equal(exception.kind, 'page');
	assert.equal(normalizeException({ id: 'e2', kind: 'bogus' }), null);
	assert.deepEqual(EXCEPTION_KINDS, ['page', 'responsive', 'browser', 'component']);
	assert.deepEqual(RULE_STATUSES, ['pending-review', 'approved', 'rejected']);
});

test('rule violation: expected value mismatch → defect with rule id and severity (#24547)', () => {
	const rules = [normalizeRule({ id: 'radius-rule', property: 'border-radius', expected: '6px', tolerance: 1, severity: 'high' })];
	const verdict = evaluateDiff(diff('border-radius', '6px', '20px'), { rules });
	assert.equal(verdict.verdict, 'defect');
	assert.equal(verdict.ruleId, 'radius-rule');
	assert.equal(verdict.severity, 'high');
	assert.equal(verdict.expected, '6px');
	assert.equal(verdict.actual, '20px');
});

test('rule tolerance absorbs small deltas (#24547)', () => {
	const rules = [normalizeRule({ id: 'radius-rule', property: 'border-radius', expected: '6px', tolerance: 2, severity: 'medium' })];
	const verdict = evaluateDiff(diff('border-radius', '6px', '7px'), { rules });
	assert.equal(verdict.verdict, 'no-rule', 'within tolerance → not a defect');
});

test('cross-page diff with no pinned expected → defect at rule severity (#24547)', () => {
	const rules = [normalizeRule({ id: 'font-rule', property: 'font-size', severity: 'high' })];
	const verdict = evaluateDiff(diff('font-size', '14px', '18px'), { rules });
	assert.equal(verdict.verdict, 'defect');
	assert.equal(verdict.severity, 'high');
	assert.equal(verdict.expected, '14px');
});

test('approved variant suppresses the diff (never a defect) (#24547)', () => {
	const rules = [normalizeRule({ id: 'radius-rule', property: 'border-radius', expected: '6px', severity: 'high' })];
	const variants = [normalizeVariant({ id: 'compact', properties: ['border-radius'], reason: 'compact buttons on pricing', approved: true, scope: { pages: ['https://b.test'] } })];
	const verdict = evaluateDiff(diff('border-radius', '6px', '20px'), { rules, variants, page: 'https://b.test' });
	assert.equal(verdict.verdict, 'variant');
	assert.equal(verdict.variantId, 'compact');
	assert.equal(verdict.reason, 'compact buttons on pricing');
});

test('UN-approved variant never suppresses (#24547)', () => {
	const rules = [normalizeRule({ id: 'radius-rule', property: 'border-radius', expected: '6px', severity: 'high' })];
	const variants = [normalizeVariant({ id: 'pending-variant', properties: ['border-radius'], reason: 'someone proposed', approved: false })];
	const verdict = evaluateDiff(diff('border-radius', '6px', '20px'), { rules, variants });
	assert.equal(verdict.verdict, 'defect', 'un-approved variant does not suppress');
});

test('variant out of scope does not suppress (#24547)', () => {
	const rules = [normalizeRule({ id: 'r', property: 'border-radius', expected: '6px', severity: 'high' })];
	const variants = [normalizeVariant({ id: 'v', properties: ['border-radius'], approved: true, scope: { pages: ['https://other.test'] } })];
	const verdict = evaluateDiff(diff('border-radius', '6px', '20px'), { rules, variants, page: 'https://b.test' });
	assert.equal(verdict.verdict, 'defect');
});

test('page exception exempts matching pages with reason (never a defect) (#24547)', () => {
	const rules = [normalizeRule({ id: 'r', property: 'border-radius', expected: '6px', severity: 'high' })];
	const exceptions = [normalizeException({ id: 'legacy', kind: 'page', pages: ['https://b.test'], reason: 'legacy page awaiting redesign' })];
	const verdict = evaluateDiff(diff('border-radius', '6px', '20px'), { rules, exceptions });
	assert.equal(verdict.verdict, 'excepted');
	assert.equal(verdict.exceptionId, 'legacy');
	assert.equal(verdict.reason, 'legacy page awaiting redesign');
	// Exception on an unrelated page does NOT apply.
	const unrelated = evaluateDiff(diff('border-radius', '6px', '20px'), { rules, exceptions: [normalizeException({ id: 'other', kind: 'page', pages: ['https://c.test'], reason: 'nope' })] });
	assert.equal(unrelated.verdict, 'defect');
});

test('page matching is trailing-slash and query insensitive (#24547)', () => {
	const rules = [normalizeRule({ id: 'r', property: 'x', severity: 'high' })];
	const exceptions = [normalizeException({ id: 'e', kind: 'page', pages: ['https://b.test/'], reason: 'slash match' })];
	const verdict = evaluateDiff(diff('x', 'a', 'b', { pages: { baseline: 'https://a.test', candidate: 'https://b.test?x=1' } }), { rules, exceptions });
	assert.equal(verdict.verdict, 'excepted');
});

test('pending-review auto rules are informational only — never enforce (#24547)', () => {
	const rules = [normalizeRule({ id: 'auto-1', property: 'border-radius', expected: '6px', source: 'auto-discovered' })];
	const verdict = evaluateDiff(diff('border-radius', '6px', '20px'), { rules });
	assert.equal(verdict.verdict, 'rule-vacated', 'pending auto rule never escalates to defect');
	assert.match(verdict.reason, /pending review/);
	// Approved rule DOES enforce the same diff.
	const approved = evaluateDiff(diff('border-radius', '6px', '20px'), { rules: [normalizeRule({ id: 'r', property: 'border-radius', expected: '6px', severity: 'high' })] });
	assert.equal(approved.verdict, 'defect');
});

test('rule appliesTo scope: out-of-scope rules never fire (#24547)', () => {
	const rules = [normalizeRule({ id: 'scoped', property: 'border-radius', expected: '6px', severity: 'high', appliesTo: { pages: ['https://a.test'] } })];
	// Diff context page = candidate page b — rule scoped to a only.
	const verdict = evaluateDiff(diff('border-radius', '6px', '20px'), { rules, page: 'https://b.test' });
	assert.equal(verdict.verdict, 'no-rule', 'rule scoped to another page never fires');
});

test('evaluateComparison aggregates verdicts and counts (#24547)', () => {
	const rules = [
		normalizeRule({ id: 'r-radius', property: 'border-radius', expected: '6px', severity: 'high' }),
		normalizeRule({ id: 'r-font', property: 'font-size', severity: 'medium' })
	];
	const variants = [normalizeVariant({ id: 'v', properties: ['color'], reason: 'brand accent', approved: true })];
	// Page exception for the CANDIDATE page exempts every diff on that page —
	// including rule violations (page-level exemption, by design). Use a
	// DIFFERENT page for the exception to exercise per-diff classification.
	const exceptions = [normalizeException({ id: 'e', kind: 'page', pages: ['https://c.test'], reason: 'legacy' })];
	const result = evaluateComparison({
		differences: [
			diff('border-radius', '6px', '20px'),
			diff('font-size', '14px', '18px'),
			diff('color', 'rgb(0,0,0)', 'rgb(255,0,0)'),
			diff('cursor', 'pointer', 'default')
		]
	}, { rules, variants, exceptions, page: 'https://b.test' });
	assert.equal(result.counts.defects, 2, 'radius + font-size rule violations');
	assert.equal(result.counts.variants, 1, 'color variant');
	assert.equal(result.counts.excepted, 0, 'exception scoped to another page — nothing excepted');
	assert.equal(result.counts.noRule, 1, 'cursor has no rule');
	assert.equal(result.verdicts.length, 4);
});

test('auto-discovery: ≥3 consistent + divergence → pending-review candidate (#24547)', () => {
	const evidence = [
		{ category: 'button', property: 'border-radius', value: '6px' },
		{ category: 'button', property: 'border-radius', value: '6px' },
		{ category: 'button', property: 'border-radius', value: '6px' },
		{ category: 'button', property: 'font-size', value: '14px' }
	];
	const candidates = discoverCandidatesFromEvidence(evidence, [{ property: 'border-radius', value: '20px' }]);
	assert.equal(candidates.length, 1, 'only border-radius has ≥3 consistent occurrences');
	const candidate = candidates[0];
	assert.equal(candidate.status, 'pending-review');
	assert.equal(candidate.source, 'auto-discovered');
	assert.equal(candidate.expected, '6px');
	assert.equal(candidate.severity, 'low');
	assert.match(candidate.id, /^auto-button-border-radius$/);
	// Fewer than 3 consistent occurrences → no candidate.
	assert.equal(discoverCandidatesFromEvidence(evidence.slice(0, 2)).length, 0);
	// Inconsistent evidence (mixed values) → no candidate.
	assert.equal(discoverCandidatesFromEvidence([
		{ property: 'width', value: '100px' }, { property: 'width', value: '120px' }, { property: 'width', value: '100px' }
	]).length, 0);
	assert.deepEqual(discoverCandidatesFromEvidence(null), []);
});

test('degenerate inputs degrade honestly (#24547)', () => {
	assert.equal(evaluateDiff(null, {}).verdict, 'no-rule');
	const empty = evaluateComparison(null, {});
	assert.equal(empty.counts.defects, 0);
	assert.equal(empty.verdicts.length, 0);
});

test('page-kind exception without named pages is never a global suppressor (#24547)', () => {
	// Normalization refuses it; evaluateDiff must also refuse it defensively,
	// otherwise one malformed exception record would suppress ALL page diffs.
	const rules = [normalizeRule({ id: 'radius-rule', property: 'border-radius', expected: '6px', severity: 'high' })];
	const unnormalized = { id: 'malformed', kind: 'page', pages: [], reason: 'bad record' };
	const suppressed = evaluateDiff(diff('border-radius', '6px', '20px'), { rules, exceptions: [unnormalized] });
	assert.equal(suppressed.verdict, 'defect', 'empty pageList must NOT suppress a defect');
	const nullPages = { id: 'malformed2', kind: 'page', reason: 'no pages at all' };
	const suppressed2 = evaluateDiff(diff('border-radius', '6px', '20px'), { rules, exceptions: [nullPages] });
	assert.equal(suppressed2.verdict, 'defect', 'missing pages must NOT suppress a defect');
});
