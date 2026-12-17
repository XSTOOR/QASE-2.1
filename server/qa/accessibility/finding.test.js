import assert from 'node:assert/strict';
import { test } from 'node:test';
import { a11yFinding, toCandidateInput, A11Y_CHECK_STATUSES } from './finding.js';
import { domElementFingerprint } from './elementMap.js';

function mappedFinding(overrides = {}) {
	return a11yFinding({
		rule: 'names.button_unnamed',
		title: 'Button has no accessible name',
		description: 'The button exposes no accessible name to assistive technology.',
		actual: 'Button <button></button> has empty accessible name.',
		expected: 'Buttons expose an accessible name via text content, aria-label or a label element.',
		fix: 'Add descriptive text content or aria-label.',
		evidence: '<button></button>',
		url: 'https://example.test/',
		stepId: 'step-1',
		elementMapping: {
			element: {
				elementId: 'el-1', domFingerprint: 'button#el-1', tag: 'button', role: 'button',
				accessibleName: '', cssSelector: 'button:nth-of-type(2)', xpathSelector: '(//button)[2]',
				frameRef: 'main', aria: {}
			},
			mappingStatus: 'mapped', confidence: 'exact', ruleId: 'names.button_unnamed',
			pageUrl: 'https://example.test/', frameRef: 'main', stepId: 'step-1'
		},
		data: { sources: ['custom'] },
		...overrides
	});
}

test('a11yFinding normalizes a raw detection into the shared shape', () => {
	const f = mappedFinding();
	assert.equal(f.source, 'a11y');
	assert.equal(f.detector, 'a11y.names.button_unnamed');
	assert.equal(f.category ?? 'accessibility', 'accessibility'); // category implied by source
	assert.equal(f.classification, 'potential_violation'); // default until classify.js runs
	assert.equal(f.severity, 'medium'); // default until classify.js runs
	assert.equal(f.element.tag, 'button');
	assert.equal(f.mappingStatus, 'mapped');
	assert.equal(f.data.ruleId, 'names.button_unnamed');
	assert.deepEqual(f.data.sources, ['custom']);
	assert.ok(f.id && f.ts > 0);
});

test('a11yFinding rejects a detection without a rule id', () => {
	assert.throws(() => a11yFinding({ title: 'x' }), /rule id/);
});

test('a11yFinding clips overly long fields', () => {
	const f = a11yFinding({ rule: 'x', title: 't'.repeat(5000), description: 'd'.repeat(5000), evidence: 'e'.repeat(9000) });
	assert.ok(f.title.length <= 240);
	assert.ok(f.description.length <= 2000);
	assert.ok(f.evidence.length <= 4000 + 10);
});

test('a11yFinding accepts only known classifications and severities, else defaults', () => {
	assert.equal(a11yFinding({ rule: 'x', classification: 'bogus' }).classification, 'potential_violation');
	assert.equal(a11yFinding({ rule: 'x', severity: 'catastrophic' }).severity, 'medium');
	assert.equal(a11yFinding({ rule: 'x', classification: 'verified_violation', severity: 'critical' }).classification, 'verified_violation');
});

test('a11yFinding tolerates a detection with no element mapping', () => {
	const f = a11yFinding({ rule: 'landmarks.duplicate_navigation', title: 'Two navs', elementMapping: null });
	assert.equal(f.element, null);
	assert.equal(f.mappingStatus, 'unmapped');
});

test('A11Y_CHECK_STATUSES exports the four §8 statuses', () => {
	assert.deepEqual(A11Y_CHECK_STATUSES, ['completed', 'partially-completed', 'failed', 'skipped']);
});

test('toCandidateInput coerces a finding into the QA candidate() input shape', () => {
	const input = toCandidateInput(mappedFinding());
	assert.equal(input.source, 'a11y');
	assert.equal(input.detector, 'a11y.names.button_unnamed');
	assert.equal(input.category, 'accessibility');
	assert.equal(input.severity, 'medium');
	assert.equal(input.selector, 'button:nth-of-type(2)');
	assert.equal(input.title, 'Button has no accessible name');
	assert.equal(input.data.classification, 'potential_violation');
	assert.ok(Array.isArray(input.data.wcag));
	assert.equal(input.data.mappingStatus, 'mapped');
	assert.equal(input.data.domFingerprint, 'button#el-1');
});

test('toCandidateInput works for an unmapped finding', () => {
	const input = toCandidateInput(a11yFinding({ rule: 'landmarks.missing_main', title: 'No main' }));
	assert.equal(input.selector, undefined);
	assert.equal(input.data.mappingStatus, 'unmapped');
	assert.equal(input.data.domFingerprint, 'unmapped');
});

test('finding severity/confidence ladder: verified > potential > best-practice > informational > inconclusive', () => {
	const conf = c => toCandidateInput(a11yFinding({ rule: 'x', classification: c })).confidence;
	assert.ok(conf('verified_violation') > conf('potential_violation'));
	assert.ok(conf('potential_violation') > conf('best_practice'));
	assert.ok(conf('best_practice') > conf('informational'));
	assert.ok(conf('informational') > conf('inconclusive'));
});

test('dedupe metadata: multiple sources are preserved verbatim', () => {
	const f = a11yFinding({ rule: 'names.input_unlabeled', data: { sources: ['axe', 'custom', 'cdp'] } });
	assert.deepEqual(f.data.sources, ['axe', 'custom', 'cdp']);
});
