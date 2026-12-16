import assert from 'node:assert/strict';
import test from 'node:test';
import { reportBriefModel } from './reportBrief.js';

const finding = (severity, title, url = 'https://d.test/') => ({ id: title, severity, title, url });
const run = (findings, report = {}, extra = {}) => ({
	status: 'done', mode: 'qa', qaExecutionMode: 'hybrid', findings, durationSeconds: 576,
	hybrid: { coverage: { pages: 30, interactions: 97, securityChecks: 74 }, views: [{ label: 'Chrome · Desktop 1440×900' }, { label: 'Chrome · Tablet 820×1180' }, { label: 'Chrome · Mobile 390×844' }] },
	report: { verdict: 'pass_with_issues', summary: 'A long written summary.', notCovered: [], coverageGaps: false, ...report },
	...extra
});

test('drytis.com: medium and low issues read as "passed with issues", with the medium ones first', () => {
	const model = reportBriefModel(run([finding('low', 'No main landmark'), finding('medium', 'No CSP header'), finding('info', 'No security.txt'), finding('medium', 'No HSTS header'), finding('low', 'Uncompressed HTML')]));
	assert.equal(model.verdict, 'Passed with issues');
	assert.equal(model.tone, 'warn');
	assert.equal(model.headline, 'No serious issues. 2 medium issues worth fixing and 3 minor ones.');
	assert.deepEqual(model.top.map(item => item.title), ['No CSP header', 'No HSTS header', 'No main landmark'], 'fix-first is ordered by severity and never lists info');
	assert.deepEqual(model.scope, ['30 pages', 'Desktop, Tablet, Mobile', 'Chrome', '97 controls', '74 security checks', '9 min 36 s']);
	assert.deepEqual(model.counts, { critical: 0, high: 0, medium: 2, low: 2, info: 1 });
});

test('serious issues fail the run and say how many', () => {
	const model = reportBriefModel(run([finding('high', 'Checkout button does nothing'), finding('critical', 'Admin route open'), finding('low', 'x')], { verdict: 'fail' }));
	assert.equal(model.verdict, 'Failed');
	assert.equal(model.headline, '2 serious issues to fix before release, plus 1 smaller one.');
	assert.equal(model.top[0].title, 'Admin route open');
});

test('a clean run says so with its scope; a blocked run says why', () => {
	assert.equal(reportBriefModel(run([], { verdict: 'pass' })).headline, 'No issues found on the 30 pages tested.');
	const blocked = reportBriefModel(run([], { verdict: 'blocked', notCovered: ['https://d.test/ could not be opened: net::ERR_CONNECTION_REFUSED'], coverageGaps: true }));
	assert.equal(blocked.verdict, 'Could not test');
	assert.match(blocked.headline, /ERR_CONNECTION_REFUSED/);
});

test('real gaps are listed as "not tested"; informational lines are notes', () => {
	const gaps = reportBriefModel(run([finding('low', 'x')], { verdict: 'partial', coverageGaps: true, notCovered: ['Sign-in failed: pages behind sign-in were not tested.'] }));
	assert.deepEqual(gaps.gaps, ['Sign-in failed: pages behind sign-in were not tested.']);
	assert.match(gaps.headline, /could not be tested/);
	const notes = reportBriefModel(run([finding('low', 'x')], { coverageGaps: false, notCovered: ['Click-through stopped: links reach every page.'], notes: ['Not compared with the last run.'] }));
	assert.deepEqual(notes.gaps, []);
	assert.deepEqual(notes.notes, ['Click-through stopped: links reach every page.', 'Not compared with the last run.']);
});

test('no brief while the run is still going', () => {
	assert.equal(reportBriefModel(run([], {}, { status: 'running' })), undefined);
	assert.equal(reportBriefModel({ status: 'done', findings: [] }), undefined);
});

test('site-wide findings say "Whole site", page findings say their page', async () => {
	const { whereOf } = await import('./reportBrief.js');
	assert.equal(whereOf({ detector: 'security.csp_missing', url: 'https://d.test/' }), 'Whole site');
	assert.equal(whereOf({ detector: 'page.low_contrast', url: 'https://d.test/' }), '/');
	assert.equal(whereOf({ detector: 'page.broken_anchor', url: 'https://d.test/blog/' }), '/blog/');
});
