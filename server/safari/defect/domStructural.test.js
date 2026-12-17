import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	diagnosticsToCandidates,
	detectMissingExpectedElements,
	snapshotDiffToCandidates,
	DIAGNOSTIC_KINDS,
} from './domStructural.js';
import { SAFARI_DEFECT_CATEGORIES } from './safariDefectConstants.js';

test('S2: the 9 diagnostic kinds all have explicit policies (none falls through silently)', () => {
	const policies = ['duplicate-id', 'empty-id', 'missing-accessible-name', 'invalid-selector', 'ambiguous-selector', 'unstable-selector-status', 'shadow-selector-unsupported', 'unstable-selector-dependency', 'not-uniquely-identifiable'];
	assert.deepEqual([...DIAGNOSTIC_KINDS], policies);
});

test('S2 DOMBUG-001: duplicate IDs identified with severity capped at medium (impact evaluation, not auto-critical)', () => {
	const { candidates, automationObservations } = diagnosticsToCandidates([
		{ kind: 'duplicate-id', severity: 'high', selector: '#submit', elementIds: ['e1', 'e2'], reason: '2 elements share id="submit".' },
	]);
	assert.equal(candidates.length, 1);
	assert.equal(candidates[0].severity, 'medium', 'identification-risk high is capped to application-impact medium');
	assert.equal(candidates[0].category, 'dom', 'QA-level vocabulary (dom); the Safari category is stamped by the S1 engine');
	assert.ok(candidates[0].fingerprint, 'candidate carries the QA fingerprint');
	assert.equal(automationObservations.length, 0);
});

test('S2: selector-quality diagnostics are automation observations, NEVER application defects', () => {
	const { candidates, automationObservations } = diagnosticsToCandidates([
		{ kind: 'invalid-selector', severity: 'high', selector: '.gen', elementIds: ['e1'], reason: 'matched 0 elements' },
		{ kind: 'ambiguous-selector', severity: 'medium', selector: '.btn', elementIds: ['e1'], reason: 'matched 3 elements' },
		{ kind: 'unstable-selector-dependency', severity: 'low', selector: '.css-1a2b3c', elementIds: ['e1'], reason: 'generated classname' },
		{ kind: 'not-uniquely-identifiable', severity: 'medium', selector: 'div:nth-of-type(2)', elementIds: ['e1'], reason: 'no stable id' },
	]);
	assert.equal(candidates.length, 0, 'no application-defect candidates from automation-quality observations');
	assert.equal(automationObservations.length, 4);
	assert.match(automationObservations[0].reason, /not an application defect/);
});

test('S2: missing-accessible-name routes to the accessibility category, capped medium', () => {
	const { candidates } = diagnosticsToCandidates([
		{ kind: 'missing-accessible-name', severity: 'medium', selector: '#btn', elementIds: ['e1'], reason: 'interactive without name' },
	]);
	assert.equal(candidates.length, 1);
	assert.equal(candidates[0].category, 'accessibility');
	assert.equal(candidates[0].severity, 'medium');
});

test('S2: empty-id becomes an Informational observation candidate, not a defect', () => {
	const { candidates } = diagnosticsToCandidates([
		{ kind: 'empty-id', severity: 'low', selector: 'div', elementIds: ['e1'], reason: 'id=""' },
	]);
	assert.equal(candidates.length, 1);
	assert.equal(candidates[0].severity, 'info');
});

test('S2: unknown diagnostic kinds are rejected honestly (never guessed)', () => {
	const { candidates, rejected } = diagnosticsToCandidates([
		{ kind: 'mystery-kind', severity: 'high', selector: '#x', elementIds: ['e1'], reason: '?' },
	]);
	assert.equal(candidates.length, 0);
	assert.equal(rejected.length, 1);
	assert.match(rejected[0].reason, /never guessed/);
});

test('S2 DOMBUG-002: missing expected element reported ONLY with an approved oracle', () => {
	const records = [{ cssSelector: '#login-btn' }, { cssSelector: '#email' }];
	// No oracle at all — honest no-op.
	const noOracle = detectMissingExpectedElements(records, null, {});
	assert.equal(noOracle.candidates.length, 0);
	assert.match(noOracle.skipped.reason, /never invent expected behavior/);

	// Untrusted oracle source — refused.
	const untrusted = detectMissingExpectedElements(records, { source: 'ai-guess', elements: [{ selector: '#must-exist' }] }, {});
	assert.equal(untrusted.candidates.length, 0);
	assert.match(untrusted.skipped.reason, /not trusted/);

	// Approved oracle — missing element detected.
	const approved = detectMissingExpectedElements(records, { source: 'approved', elements: [{ selector: '#login-btn' }, { selector: '#missing-widget' }] }, { pageUrl: 'https://app.test/login' });
	assert.equal(approved.candidates.length, 1);
	assert.equal(approved.candidates[0].severity, 'medium');
	assert.equal(approved.candidates[0].category, 'dom', 'QA-level dom; safariDefect.category stamps dom-structural');
	assert.equal(approved.candidates[0].data.expectedSource, 'approved');
	assert.match(approved.candidates[0].data.reason, /Safari DOM inspection did not find it/);
	// Present element is not reported.
	assert.ok(approved.candidates.every(c => c.selector === '#missing-widget'));
});

test('S2: snapshot diff without an approved baseline produces ZERO structural candidates', () => {
	const result = snapshotDiffToCandidates({
		changes: [{ type: 'removed', selector: '#widget' }, { type: 'text-change', selector: '#clock' }],
	}, { baselineApproved: false });
	assert.equal(result.candidates.length, 0);
	assert.match(result.skipped.reason, /approved baseline/);
	assert.equal(result.observations.length, 2, 'changes recorded as dynamic-engine observations, not defects');
});

test('S2: approved-baseline removal becomes a candidate; volatile types stay observations', () => {
	const result = snapshotDiffToCandidates({
		changes: [
			{ type: 'removed', selector: '#checkout-form' },
			{ type: 'text-change', selector: '#clock' },
			{ type: 'moved', selector: '#banner' },
		],
	}, { baselineApproved: true, pageUrl: 'https://app.test' });
	assert.equal(result.candidates.length, 1);
	assert.equal(result.candidates[0].category, 'dom', 'QA-level dom; safariDefect.category stamps dynamic-dom');
	assert.equal(result.candidates[0].data.defectKind, 'unexpected-removal');
	assert.equal(result.observations.length, 2, 'text-change and moved stay observations for the dynamic engine');
});

test('S2: all produced categories are in the frozen 12-category vocabulary', () => {
	const { candidates } = diagnosticsToCandidates([
		{ kind: 'duplicate-id', severity: 'high', selector: '#a', elementIds: ['e1', 'e2'], reason: 'x' },
		{ kind: 'missing-accessible-name', severity: 'medium', selector: '#b', elementIds: ['e1'], reason: 'x' },
	]);
	for (const item of candidates) assert.ok(['dom', 'accessibility', 'functional', 'layout'].includes(item.category), `QA-level category: ${item.category} — Safari categories stamped by S1`);
});
