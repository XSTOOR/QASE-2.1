import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateStep, nonResponsive, summarizeSteps } from './validation.js';
import { navigationOracle, contentOracle, observeOutcome } from './oracles.js';

function execution(overrides = {}) {
	return { dispatched: true, verb: 'click', elementId: 'e1', label: 'Save', startedAt: Date.now() - 5, endedAt: Date.now(), channels: {}, evidenceRefs: [], error: null, syncFailure: null, elementState: {}, ...overrides };
}

function scenario(overrides = {}) {
	return { scenarioId: 'fs-1', elementId: 'e1', interactionType: 'click', title: 'Click response', expected: null, expectedSource: 'observation', pageUrl: 'https://a.test/', ...overrides };
}

test('working click with a navigation expectation → passed with evidence', () => {
	const record = validateStep(
		scenario({ expected: { kind: 'navigation', hrefAttribute: true } }),
		execution({ channels: { navigation: navigationOracle({ url: 'https://a.test/x' }, { url: 'https://a.test/y' }) } }),
	);
	assert.equal(record.status, 'passed');
	assert.match(record.actual, /navigation/);
	assert.ok(record.durationMs >= 0);
	assert.ok(record.timestamp);
});

test('no-op click WITH expectation → failed (non-responsive)', () => {
	const record = validateStep(scenario({ expected: { kind: 'state', state: 'toggles' } }), execution());
	assert.equal(record.status, 'failed');
	assert.match(record.actual, /non-responsive/);
});

test('no-op click WITHOUT expectation → inconclusive, never failed', () => {
	const record = validateStep(scenario(), execution());
	assert.equal(record.status, 'inconclusive');
	assert.match(record.actual, /no expectation/);
});

test('value acceptance: filled value verified → passed; missing value state → inconclusive', () => {
	const good = validateStep(scenario({ expected: { kind: 'value', accepted: true }, interactionType: 'type' }), execution({ elementState: { value: 'John Tester' }, verb: 'fill' }));
	assert.equal(good.status, 'passed');
	const unknown = validateStep(scenario({ expected: { kind: 'value', accepted: true } }), execution({ elementState: {} }));
	assert.equal(unknown.status, 'inconclusive');
});

test('refused action → blocked with the refusal recorded', () => {
	const record = validateStep(scenario(), execution({ refused: 'Refused before dispatch: "Delete account" looks destructive', dispatched: false }));
	assert.equal(record.status, 'blocked');
	assert.match(record.errorDetails, /Refused/);
});

test('sync failure → blocked, separate from functional defects', () => {
	const record = validateStep(scenario(), execution({ dispatched: false, syncFailure: 'timeout', error: 'Timeout 5000ms exceeded' }));
	assert.equal(record.status, 'blocked');
	assert.match(record.errorDetails, /sync failure: timeout/);
});

test('nonResponsive captures the dispatched-but-nothing distinction', () => {
	const observation = observeOutcome({ dispatched: true, channels: { navigation: navigationOracle({ url: 'a' }, { url: 'a' }) } });
	const detected = nonResponsive(observation);
	assert.ok(detected);
	assert.equal(detected.dispatched, true);
	assert.equal(detected.observableChange, false);

	const observation2 = observeOutcome({ dispatched: true, channels: { content: contentOracle({ text: 'x' }, { text: 'y' }) } });
	assert.equal(nonResponsive(observation2), null, 'observable change is not non-responsive');
	assert.equal(nonResponsive(observeOutcome({ dispatched: false, channels: {} })), null, 'undispatched is not non-responsive');
});

test('summarize never folds skipped/blocked/inconclusive into passed', () => {
	const counts = summarizeSteps([
		{ status: 'passed' }, { status: 'passed' }, { status: 'failed', observation: { dispatched: true } },
		{ status: 'skipped' }, { status: 'blocked', errorDetails: 'sync failure: timeout' }, { status: 'inconclusive' },
	]);
	assert.equal(counts.total, 6);
	assert.equal(counts.passed, 2);
	assert.equal(counts.failed, 1);
	assert.equal(counts.skipped, 1);
	assert.equal(counts.blocked, 1);
	assert.equal(counts.inconclusive, 1);
	assert.equal(counts.verifiedDefects, 1);
	assert.equal(counts.syncFailures, 1);
	assert.notEqual(counts.passed, counts.total);
});

test('undispatched with no sync failure → blocked (honest)', () => {
	const record = validateStep(scenario(), execution({ dispatched: false }));
	assert.equal(record.status, 'blocked');
	assert.equal(record.errorDetails, null);
	assert.match(record.actual, /did not dispatch/);
});
