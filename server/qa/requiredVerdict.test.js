import test from 'node:test';
import assert from 'node:assert/strict';
import { bindPassEvidence } from '../../public/qaPassEvidence.js';
import { completedQaCoverage } from '../../public/qaResultCoverage.js';
import { capabilityCoverage } from './capabilities.js';
import { evaluateCompletion } from './completionGate.js';
import { unitOutcomes } from './planner.js';
import { buildReport } from './report.js';
import { openResults } from '../../scripts/fixtures/qa-results.mjs';

const runId = 'c845fd6b-8374-4430-a106-324518c4aed2';
const url = 'https://fixture.test/catalog';
function check(unit, state, extra) {
	const cap = unit === 'history' ? 'back_forward' : 'search';
	const item = { id: unit + ':/catalog', title: unit === 'history' ? 'Navigate back' : 'Catalog search', unit,
		capabilities: [cap], state, tested: ['passed', 'failed'].includes(state) ? 1 : 0,
		reason: { blocked: 'Test account unavailable.', unsupported: 'Search executor unavailable.', not_executed: 'Outside this run.' }[state], ...extra };
	if (state === 'passed') item.passEvidence = bindPassEvidence(runId, item, [{ capabilityId: cap,
		expected: unit === 'history' ? 'Restore the catalog' : 'Display matching catalog entries',
		actual: unit === 'history' ? 'Reached /catalog' : 'Three matching entries displayed' }]);
	return item;
}

function publish(items) {
	const plan = { scenarios: items, revisions: [] };
	const graph = { pages: { [url]: {} }, transitions: [], roles: [], features: { search: 1 }, auth: {} };
	const state = { version: 2, loaded: true, observation: { at: 1 }, plan };
	const findings = items.filter(s => s.state === 'failed').map(s => ({ id: 'F-nav', scenarioIds: [s.id], severity: 'medium', category: 'navigation',
		detector: 'state.history_mismatch', title: 'Back opened the wrong route', actual: 'Reached /settings', expected: 'Restore /catalog',
		steps: ['Open the catalog', 'Press Back'], evidence: 'Browser history ended at /settings.', url }));
	const coverageRows = capabilityCoverage({ runId, scenarios: items, graph, units: unitOutcomes(plan), findings });
	const gate = evaluateCompletion({ runId, state, plan, graph, coverageRows, findings, triaged: true });
	const session = { id: runId, mode: 'qa', qaExecutionMode: 'hybrid', status: 'done', targetUrl: url, findings, hybrid: { ...state, gate } };
	const model = { calls: 0, inputTokens: 0, outputTokens: 0 };
	session.report = buildReport({ session, findings, loaded: true, dismissed: [], limitations: [], coverage: { pages: 1, viewports: ['desktop'] },
		models: { state: { reasoner: model, jev: model } }, adaptive: { plan, gate, graph, coverageRows,
			routing: { tokens: {}, decisions: [] }, routingSummary: { byModel: {} } } });
	return JSON.parse(JSON.stringify(session));
}

const cases = [
	['all required pass', 'passed', 'passed', {}, 'pass', 'Pass'],
	['pass and blocked', 'passed', 'blocked', {}, 'partial', 'Incomplete'],
	['pass and unsupported', 'passed', 'unsupported', {}, 'partial', 'Incomplete'],
	['verified failure and blocked', 'failed', 'blocked', {}, 'fail', 'Fail'],
	['all unfinished', 'blocked', 'unsupported', {}, 'partial', 'Incomplete'],
	['all blocked', 'blocked', 'blocked', {}, 'partial', 'Incomplete'],
	['all unsupported', 'unsupported', 'unsupported', {}, 'partial', 'Incomplete'],
	['optional skipped', 'passed', 'not_executed', { required: false }, 'pass', 'Pass'],
	['outside selected scope', 'passed', 'not_executed', { reason: 'Outside the selected or authorized test scope.' }, 'pass', 'Pass']
];
for (const [label, navigation, search, extra, stored, displayed] of cases) test(label, () => {
	const session = publish([check('history', navigation), check('search', search, extra)]);
	const result = completedQaCoverage(session);
	assert.deepEqual([session.report.verdict, result.verdict], [stored, displayed]);
	assert.equal(result.passes.length, Number(navigation === 'passed') + Number(search === 'passed'));
	assert.equal(result.coverageLabel, search === 'passed' || search === 'not_executed' ? 'Complete' : 'Incomplete');
	assert.equal(result.gaps.length, session.report.qaEngine.completion.requiredCoverage.gaps.length);
});

test('a pass without same-run evidence cannot complete required coverage', () => {
	const nav = check('history', 'passed');
	nav.passEvidence[0].runId = 'earlier-run';
	const session = publish([nav, check('search', 'passed')]);
	assert.equal(session.report.verdict, 'partial');
	const result = completedQaCoverage(session);
	assert.equal(result.passes.length, 1);
	assert.equal(result.gaps[0].title, nav.title);
	assert.match(result.gaps[0].reason, /lacks linked evidence/);
});

for (const navState of ['passed', 'failed']) test('local Results shows ' + navState + ' navigation and blocked search', async t => {
	const session = publish([check('history', navState), check('search', 'blocked')]);
	const results = await openResults(t, session);
	const verdict = navState === 'passed' ? 'Incomplete' : 'Fail';
	assert.equal(await results.page().locator('#results-page-status').isVisible(), false);
	assert.equal(await results.page().locator('#report-view .verdict-label').count(), 0);
	assert.deepEqual(await results.locator('.qe-outcomes span').allTextContents(), ['Finished', verdict, 'Incomplete']);
	const assessment = results.locator('.qe-outcomes');
	assert.ok(await assessment.isVisible());
	assert.match(await assessment.innerText(), new RegExp('Test verdict\\s+' + verdict + '\\s+Required coverage\\s+Incomplete'));
	assert.match(await results.locator('.qe-result-coverage li').first().innerText(), /Catalog search[\s\S]*Test account unavailable/);
	const blocked = results.locator('.qx-row[data-state="blocked"]');
	assert.match(await blocked.innerText(), /Catalog search[\s\S]*Test account unavailable/);
	assert.equal(await blocked.getByRole('link').count(), 0);
	const row = results.locator(navState === 'passed' ? '.qe-pass-row' : '.qe-fail-row');
	assert.equal(await row.count(), 1);
	assert.ok(await row.getByText(navState === 'passed' ? /· Passed$/ : /· Failed$/).isVisible());
	const link = row.getByRole('link', { name: 'View evidence' });
	await link.click();
	const evidence = row.locator('section');
	assert.ok(await evidence.isVisible());
	const text = await evidence.innerText();
	for (const value of [runId, 'history:/catalog', navState === 'passed' ? 'Reached /catalog' : 'Reached /settings']) assert.ok(text.includes(value), value);
	const href = await link.getAttribute('href');
	await results.page().goto(href);
	await evidence.waitFor({ state: 'visible' });
	assert.equal(await evidence.innerText(), text);
});

test('saved report with no required plan or linked pass evidence displays unverified', async t => {
	const session = publish([check('history', 'passed')]);
	session.report = { verdict: 'pass', qaEngine: { version: 2, completion: { status: 'complete' } } };
	session.hybrid = { version: 2 };
	const results = await openResults(t, session);
	assert.deepEqual(await results.locator('.qe-outcomes span').allTextContents(), ['Finished', 'Unverified', 'Unverified']);
	assert.match(await results.innerText(), /Pass count cannot be verified/);
	assert.deepEqual(await results.locator('.qe-outcomes span').allTextContents(), ['Finished','Unverified','Unverified']);
});
