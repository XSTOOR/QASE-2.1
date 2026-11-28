import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyStep, severityRank } from './classification.js';
import { FINDING_CLASS } from './status.js';

function step(overrides = {}) {
	return { status: 'failed', interactionType: 'click', observation: { dispatched: true, channels: {} }, pageUrl: 'https://a.test/dashboard', errorDetails: null, expected: { kind: 'state', state: 'toggles' }, ...overrides };
}

test('dispatched failure with expectation → Verified Functional Defect', () => {
	const result = classifyStep(step());
	assert.equal(result.class, FINDING_CLASS.VERIFIED_DEFECT);
	assert.ok(result.severity);
});

test('failure explained by a network error → Environment Issue, not a defect', () => {
	const result = classifyStep(step({ errorDetails: 'net::ERR_CONNECTION_REFUSED' }), { environmentErrors: ['net::ERR_CONNECTION_REFUSED'] });
	assert.equal(result.class, FINDING_CLASS.ENVIRONMENT_ISSUE);
	assert.equal(result.severity, null);
});

test('inconclusive stays inconclusive — never a defect, never a pass', () => {
	const result = classifyStep(step({ status: 'inconclusive' }));
	assert.equal(result.class, FINDING_CLASS.INCONCLUSIVE);
});

test('blocked (sync) is informational — sync failures are not functional defects', () => {
	const result = classifyStep(step({ status: 'blocked', errorDetails: 'sync failure: timeout' }));
	assert.equal(result.class, FINDING_CLASS.INFORMATIONAL);
});

test('passed is Expected Behavior', () => {
	const result = classifyStep(step({ status: 'passed' }));
	assert.equal(result.class, FINDING_CLASS.EXPECTED_BEHAVIOR);
});

test('undispatched failure is a Potential Defect needing triage', () => {
	const result = classifyStep(step({ observation: { dispatched: false, channels: {} } }));
	assert.equal(result.class, FINDING_CLASS.POTENTIAL_DEFECT);
});

test('severity is by workflow impact, not by element tag or message presence', () => {
	// A broken login-path click is Critical; a cosmetic hover failure Low.
	const login = classifyStep(step({ pageUrl: 'https://a.test/signin' }));
	assert.equal(login.severity, 'Critical');
	const hover = classifyStep(step({ interactionType: 'hover' }));
	assert.equal(hover.severity, 'Medium');
	const obscure = classifyStep(step({ interactionType: 'unknown-verb', expected: null }));
	assert.equal(obscure.severity, 'Low');
});

test('severityRank orders the ladder', () => {
	assert.ok(severityRank('Critical') < severityRank('High'));
	assert.ok(severityRank('High') < severityRank('Medium'));
	assert.ok(severityRank('Medium') < severityRank('Low'));
	assert.equal(severityRank('nonsense'), 4);
});
