import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDefectReport, consolidateDefects, functionalFingerprint, observationFrom } from './findings.js';
import { FINDING_CLASS } from './status.js';

function step(overrides = {}) {
	return {
		status: 'failed', interactionType: 'click', testCaseId: 'TC-1', testStepId: 'fs-1',
		elementId: 'e1', pageUrl: 'https://a.test/signin',
		expected: { kind: 'state', state: 'toggles' },
		actual: 'dispatched; no observable change (non-responsive)',
		errorDetails: null,
		observation: { dispatched: true, channels: {} },
		...overrides,
	};
}

function scenario(overrides = {}) {
	return { scenarioId: 'fs-1', elementId: 'e1', elementType: 'button', accessibleName: 'Sign in', cssSelector: '#signin-btn', pageUrl: 'https://a.test/signin', testCaseId: 'TC-1', interactionType: 'click', ...overrides };
}

test('verified defects build the full Requirement-14 report shape', () => {
	const report = buildDefectReport(step(), scenario(), { record: { consoleErrors: ['TypeError'], screenshotArtifactId: 'ART-1' } });
	assert.ok(report);
	assert.equal(report.category, 'functional');
	assert.ok(report.title.includes('Sign in'));
	assert.ok(report.data.priority, 'priority recorded');
	assert.equal(report.data.severityLabel, 'Critical', 'severity recorded');
	assert.equal(report.data.module, 'signin');
	assert.equal(report.data.elementType, 'button');
	assert.equal(report.data.testCaseId, 'TC-1');
	assert.ok(report.steps.length >= 3);
	assert.ok(report.expected);
	assert.ok(report.actual);
	assert.equal(report.artifactId, 'ART-1');
	assert.deepEqual(report.data.consoleErrors, ['TypeError']);
	assert.ok(report.fingerprint);
});

test('non-verified classes never become findings', () => {
	assert.equal(buildDefectReport(step({ status: 'inconclusive' }), scenario(), null), null);
	assert.equal(buildDefectReport(step({ status: 'passed' }), scenario(), null), null);
	assert.equal(buildDefectReport(step({ status: 'blocked', errorDetails: 'sync failure: timeout' }), scenario(), null), null);
	const potential = buildDefectReport(step({ observation: { dispatched: false, channels: {} } }), scenario(), null);
	assert.equal(potential, null);
});

test('same defect twice → ONE merged finding with union of evidence', () => {
	const a = buildDefectReport(step({ testStepId: 'fs-1' }), scenario(), { record: { screenshotArtifactId: 'ART-1' } });
	const b = buildDefectReport(step({ testStepId: 'fs-2' }), scenario({ scenarioId: 'fs-2' }), null);
	const consolidated = consolidateDefects([a, b]);
	assert.equal(consolidated.length, 1);
	assert.equal(consolidated[0].occurrences, 2);
	assert.deepEqual(consolidated[0].scenarioIds, ['fs-1', 'fs-2']);
	assert.equal(consolidated[0].artifactId, 'ART-1', 'first artifact kept');
});

test('different failure on the same element → TWO findings (distinct fingerprints)', () => {
	const nonResponsive = buildDefectReport(step(), scenario());
	const wrongAction = buildDefectReport(step({ actual: 'dispatched; navigation went to /wrong-page' }), scenario());
	assert.notEqual(nonResponsive.fingerprint, wrongAction.fingerprint);
	const consolidated = consolidateDefects([nonResponsive, wrongAction]);
	assert.equal(consolidated.length, 2);
});

test('worst severity wins on merge', () => {
	const medium = buildDefectReport(step({ pageUrl: 'https://a.test/settings', testStepId: 'fs-1' }), scenario({ pageUrl: 'https://a.test/settings' }));
	const critical = buildDefectReport(step({ pageUrl: 'https://a.test/settings', testStepId: 'fs-2' }), scenario({ pageUrl: 'https://a.test/settings' }));
	// Both same failure description → same fingerprint; force one to critical.
	critical.severity = 'critical';
	const consolidated = consolidateDefects([medium, critical]);
	assert.equal(consolidated.length, 1);
	assert.equal(consolidated[0].severity, 'critical');
});

test('cross-run recurrence surfaces the prior unresolved finding', () => {
	const report = buildDefectReport(step(), scenario());
	const prior = [{ fingerprint: report.fingerprint, id: 'prior-1', status: 'open', ts: 12345 }];
	const consolidated = consolidateDefects([report], prior);
	assert.equal(consolidated.length, 1);
	assert.ok(consolidated[0].priorFinding);
	assert.equal(consolidated[0].priorFinding.id, 'prior-1');
	assert.equal(consolidated[0].priorFinding.unresolved, true);
});

test('fingerprint is stable across identical inputs', () => {
	const one = functionalFingerprint(step(), scenario());
	const two = functionalFingerprint(step({ testStepId: 'fs-9' }), scenario({ scenarioId: 'fs-9' }));
	assert.equal(one, two, 'step ids do not change the defect fingerprint');
});

test('observations recorded for non-verified classes, with evidence, never promoted', () => {
	const observation = observationFrom(step({ status: 'inconclusive' }), scenario(), { record: { collectedAt: 'now' } });
	assert.equal(observation.kind, 'observation');
	assert.equal(observation.class, FINDING_CLASS.INCONCLUSIVE);
	assert.ok(observation.evidence);
	assert.equal(observationFrom(step(), scenario()), null, 'verified defects are not observations');
});
