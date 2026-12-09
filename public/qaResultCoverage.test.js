import test from 'node:test';
import assert from 'node:assert/strict';
import { completedQaCoverage } from './qaResultCoverage.js';

function run(scenarios, verdict = 'fail', status = 'partial') {
	return { status: 'done', report: { verdict, qaEngine: { plan: { scenarios }, completion: { status } } } };
}

test('a finished run distinguishes site failures, untested checks, and out-of-scope scenarios', () => {
	const session = run([
		{ state: 'passed' }, { state: 'failed' }, { state: 'not_applicable' },
		{ state: 'not_executed', title: 'Menu — /campus?utm_source=header&lang=en#menu', reason: 'The run time budget ended.' },
		{ state: 'inconclusive', title: 'Business form', reason: 'Required-field feedback could not be verified.' },
		{ state: 'inconclusive', title: 'Campus form', reason: 'Required-field feedback could not be verified.' }
	]);
	session.hybrid = { limitations: [{ phase: 'signin', message: 'No test account was provided.', affectsCoverage: true },
		{ phase: 'forms', message: 'Write requests blocked.', affectsCoverage: false }] };
	session.report.notCovered = session.hybrid.limitations.map(x => x.message);
	const result = completedQaCoverage(session);
	assert.equal(result.verdict, 'Fail');
	assert.equal(result.coverage, 'Finished with coverage gaps');
	assert.equal(result.counts.get('Inconclusive'), 2);
	assert.equal(result.gaps.length, 4);
	assert.equal(result.gaps[0].title, 'Menu — /campus?lang=en#menu');
	assert.match(result.gaps[0].action, /focused run/);
	assert.match(result.gaps[3].action, /secure form/);
	assert.deepEqual(result.notes, ['Write requests blocked.']);
});

test('a failed check can have complete coverage, including a documented read-only boundary', () => {
	const session = run([{ id: 'nav', state: 'failed' }, { state: 'not_applicable', reason: 'No search on this page.' }], 'fail', 'complete');
	session.findings = [{ id: 'F-nav', scenarioIds: ['nav'], actual: 'Opened the wrong route', steps: ['Press Back'] }];
	session.hybrid = { limitations: [{ message: 'Read-only test.', affectsCoverage: false }] };
	assert.equal(completedQaCoverage(session).coverage, 'Planned coverage complete');
	assert.deepEqual(completedQaCoverage(session).gaps, []);
});

test('older reports show missing detail honestly and partial coverage retains recorded reasons', () => {
	const session = { status: 'done', report: { verdict: 'pass' } };
	assert.equal(completedQaCoverage(session).coverage, 'Coverage unverified');
	session.report.verdict = 'partial';
	assert.match(completedQaCoverage(session).gaps[0].reason, /without a specific reason/);
	session.report.notCovered = ['Runtime diagnostics: Event retention limit reached.'];
	assert.match(completedQaCoverage(session).gaps[0].action, /diagnostic log/);
	session.status = 'interrupted';
	assert.equal(completedQaCoverage(session), null);
});
