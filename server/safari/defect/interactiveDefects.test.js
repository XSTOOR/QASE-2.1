import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	classifyLinkCheck,
	linkChecksToDefects,
	formValidationToDefects,
	interactiveStepsToDefects,
} from './interactiveDefects.js';
import { candidate } from '../../qa/findings.js';

test('S3 LINKBUG: 404 internal link is an application defect; 404 external is environment, NOT a defect', () => {
	const internal = classifyLinkCheck({ status: 404, isInternal: true });
	assert.equal(internal.outcome, 'application_defect');
	const external = classifyLinkCheck({ status: 404, isInternal: false });
	assert.equal(external.outcome, 'insufficient_evidence');
	assert.match(external.reason, /environment/);
});

test('S3 LINKBUG-002: 403/401 are NEVER broken links (authorization is expected)', () => {
	for (const status of [401, 403]) {
		const result = classifyLinkCheck({ status, isInternal: true });
		assert.equal(result.outcome, 'browser_environment_issue');
		assert.match(result.reason, /not a broken link/);
	}
});

test('S3: 500 internal is an application defect; 500 external is environment', () => {
	assert.equal(classifyLinkCheck({ status: 500, isInternal: true }).outcome, 'application_defect');
	assert.equal(classifyLinkCheck({ status: 503, isInternal: false }).outcome, 'browser_environment_issue');
});

test('S3: network errors are environment issues, not application defects', () => {
	const result = classifyLinkCheck({ status: 'error: ECONNREFUSED', isInternal: true });
	assert.equal(result.outcome, 'browser_environment_issue');
});

test('S3: 200/3xx are expected behavior', () => {
	assert.equal(classifyLinkCheck({ status: 200, isInternal: true }).outcome, 'expected_behavior');
	assert.equal(classifyLinkCheck({ status: 302, isInternal: true }).outcome, 'expected_behavior');
});

test('S3: crawl candidates split into defects vs observations by the six-way outcome', () => {
	const linkCandidate404 = candidate({
		detector: 'links.broken', category: 'navigation', severity: 'medium', confidence: 0.9,
		title: 'Broken link "/missing" → 404', url: 'https://app.test/page',
		data: { key: '/missing', link: { source: 'https://app.test/page', href: 'https://app.test/missing', destination: null, status: 404 } },
	});
	const linkCandidate403 = candidate({
		detector: 'links.broken', category: 'navigation', severity: 'low', confidence: 0.6,
		title: 'External link restricted', url: 'https://app.test/page',
		data: { key: 'https://ext.test/x', link: { source: 'https://app.test/page', href: 'https://ext.test/x', destination: null, status: 403 } },
	});
	const { defects, observations } = linkChecksToDefects([linkCandidate404, linkCandidate403], { pageUrl: 'https://app.test/page' });
	assert.equal(defects.length, 1, 'internal 404 → defect');
	assert.equal(observations.length, 1, '403 → environment observation, not a defect');
	assert.equal(defects[0].category, 'broken-link-navigation');
	assert.equal(defects[0].link.status, 404);
});

test('S3: candidates without the structured link triple are honestly skipped', () => {
	const { defects, observations } = linkChecksToDefects([{ title: 'mystery' }]);
	assert.equal(defects.length, 0);
	assert.equal(observations.length, 1);
	assert.match(observations[0].reason, /never guessed/);
});

test('S3 FORMBUG-001: missing required validation detected ONLY with an approved oracle', () => {
	// No oracle: stays inconclusive.
	const noOracle = formValidationToDefects([
		{ field: 'email', selector: '#email', actual: { rejected: false, submittedWith: '""' } },
	]);
	assert.equal(noOracle.defects.length, 0);
	assert.equal(noOracle.inconclusive.length, 1);
	assert.match(noOracle.inconclusive[0].reason, /never a defect/);

	// Approved oracle: empty required field submitted → defect.
	const withOracle = formValidationToDefects([
		{
			field: 'email', selector: '#email', pageUrl: 'https://app.test/register',
			expectedValidation: { expectedSource: 'approved', rejectedWithMessage: true, invalidSample: '(empty)', message: 'Email is required.' },
			actual: { rejected: false, submittedWith: '(empty)' },
		},
	], { pageUrl: 'https://app.test/register' });
	assert.equal(withOracle.defects.length, 1);
	assert.equal(withOracle.defects[0].data.defectKind, 'form-validation-missing');
	assert.match(withOracle.defects[0].expected, /Email is required/);
	assert.match(withOracle.defects[0].actual, /accepted the invalid input/);
	assert.equal(withOracle.defects[0].data.expectedSource, 'approved');

	// Untrusted oracle source: inconclusive.
	const untrusted = formValidationToDefects([
		{
			field: 'email', selector: '#email',
			expectedValidation: { expectedSource: 'ai-guess', rejectedWithMessage: true },
			actual: { rejected: false },
		},
	]);
	assert.equal(untrusted.defects.length, 0);
	assert.equal(untrusted.inconclusive.length, 1);
});

test('S3 FORMBUG-002: valid input rejected is a defect with an approved oracle', () => {
	const result = formValidationToDefects([
		{
			field: 'phone', selector: '#phone', pageUrl: 'https://app.test/settings',
			expectedValidation: { expectedSource: 'reviewed', accepted: true, validSample: '+1 555 0100' },
			actual: { rejected: true, message: 'Invalid phone number.' },
		},
	], { pageUrl: 'https://app.test/settings' });
	assert.equal(result.defects.length, 1);
	assert.equal(result.defects[0].data.defectKind, 'form-validation-false-reject');
	assert.match(result.defects[0].actual, /Invalid phone number/);
});

test('S3 INTBUG: verified functional findings route to interactive defects; environment issues do not', () => {
	const report = {
		findings: [
			{ id: 'f1', title: 'Login button non-responsive', severity: 'high', selector: '#login', expected: 'Page navigates', actual: 'No state change', steps: ['Open /login', 'Click #login'], data: { findingClass: 'Verified Functional Defect' } },
			{ id: 'f2', title: 'Blocked by origin policy', severity: 'low', data: { findingClass: 'Environment Issue' } },
		],
	};
	const { defects, observations } = interactiveStepsToDefects([report]);
	assert.equal(defects.length, 1);
	assert.equal(defects[0].category, 'interactive-element');
	assert.equal(defects[0].outcome, 'application_defect');
	assert.equal(defects[0].selector, '#login');
	assert.equal(observations.length, 1);
	assert.equal(observations[0].outcome, 'browser_environment_issue');
});
