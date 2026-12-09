import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { capabilityCoverage } from './capabilities.js';
import { unitOutcomes } from './planner.js';
import { adaptiveReport } from './report.js';
import { openResults } from '../../scripts/fixtures/qa-results.mjs';
import { createQaState, runQaEngine } from './engine.js';
import { qaModelSettings } from './models.js';

// Before the fix at Push-SQA 97e1f03, Chromium rendered 44 passes for the
// original retry, 39 for the observation fixture and 43 with sign-in added.
const retryId = 'fb20f544-ca54-494c-be44-8eecd39b5619';
const fixtureRunId = '8145b287-47f8-4ab8-a11e-79a5728401ac';
const url = 'https://fixture.test/catalog';
const scenario = { id: 'search:/catalog', title: 'Search the catalog', unit: 'search', capabilities: ['search'],
	state: 'inconclusive', tested: 0, evidence: ['0 result views'], targets: [url] };

function reportSession(planItem, signedIn = false, findings = []) {
	const plan = { scenarios: [planItem].flat(), revisions: [] };
	const graph = { pages: { [url]: {} }, transitions: [], roles: [], features: { search: 1 }, auth: { detected: signedIn, signedIn } };
	const session = { id: fixtureRunId, mode: 'qa', status: 'done', targetUrl: url, hybrid: { version: 2, plan } };
	const coverageRows = capabilityCoverage({ graph, units: unitOutcomes(plan, { observe: true, page_audit: true, signin: signedIn }), signedIn,
		runId: session.id, scenarios: plan.scenarios, findings });
	const model = { calls: 0, inputTokens: 0, outputTokens: 0 };
	const qaEngine = adaptiveReport({ session, findings, coverage: {}, limitations: [], verdict: 'pass',
		models: { state: { reasoner: model, jev: model } }, adaptive: { plan, graph, coverageRows,
			gate: { status: 'complete', checks: [] }, routing: { tokens: {}, decisions: [] }, routingSummary: { byModel: {} } } });
	session.report = { verdict: 'pass', qaEngine };
	return JSON.parse(JSON.stringify(session));
}


test('a stored Studio retry cannot display unlinked category passes', async t => {
	const original = process.env.QASE_PASS_COUNT_REPLAY;
	if (!original) return t.skip('Set QASE_PASS_COUNT_REPLAY to the original session store for the optional replay.');
	const raw = JSON.parse(await readFile(original, 'utf8')).find(s => s.id === retryId);
	assert.equal(raw.report.qaEngine.plan.scenarios[0].tested, 0);
	assert.equal(raw.report.qaEngine.capabilitySummary.passed, 44);
	const results = await openResults(t, raw);
	assert.equal(await results.locator('.qx-key.qx-passed').allTextContents().then(x => x.join()), '');
	assert.match(await results.innerText(), /pass count cannot be verified/i);
	const last = results.locator('.qe-observation-row');
	await last.getByRole('link', {name:'View evidence'}).click();
	const observation = await last.locator('.qe-details').innerText();
	for (const value of [raw.id, raw.report.qaEngine.plan.scenarios[0].id, 'zero search result views', 'does not explain why', 'Welcome back.', '/login']) {
		assert.ok(observation.includes(value), value);
	}
	const state = raw.hybrid;
	const replay = capabilityCoverage({ runId: raw.id, scenarios: state.plan.scenarios, graph: state.graph, diagnostics: state.runtimeDiagnostics,
		units: unitOutcomes(state.plan, { observe: Boolean(state.observation), page_audit: state.coverage.pages > 0, signin: state.signedIn }),
		findings: raw.findings, signedIn: state.signedIn, viewportsTested: state.coverage.viewportNames });
	assert.equal(replay.filter(row => row.state === 'passed').length, 0);
});

test('a verified search opens the observed responses in the same run', async t => {
	const site = http.createServer((req, res) => {
		const query = new URL(req.url, 'http://localhost').searchParams.get('q');
		const outcome = query === 'a' ? '3 results' : query ? 'No results found' : 'Catalog';
		res.writeHead(200, { 'content-type': 'text/html' }).end('<html lang="en"><title>Catalog</title><main><h1>Catalog</h1><form><label>Search<input name="q" type="search"></label></form><p>' + outcome + '</p></main></html>');
	});
	await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
	t.after(() => { site.closeAllConnections(); site.close(); });
	const targetUrl = 'http://127.0.0.1:' + site.address().port + '/catalog';
	const hybrid = createQaState({ accessMode: 'public' });
	hybrid.followUp = { scenario: { id: scenario.id, title: scenario.title, unit: 'search', targets: [targetUrl], start: targetUrl, capabilities: ['search'], priority: 1 } };
	const session = { id: fixtureRunId, mode: 'qa', targetUrl, engine: 'chromium', device: 'desktop', hybrid,
		scopeSelection: ['forms'], messages: [], activities: [], todos: [], findings: [] };
	let published;
	const runStore = {
		async commit(s, kind, body) { if (kind === 'report') published = JSON.parse(JSON.stringify(body.report)); },
		async addActivity(s, item) { s.activities.push(item); return item; },
		async updateActivity(s, id, patch) { Object.assign(s.activities.find(item => item.id === id) ?? {}, patch); },
		async addMessage(s, item) { s.messages.push(item); },
		async setStatus(s, status) { s.status = status; }
	};
	await runQaEngine({ session, runStore, record: {}, settings: qaModelSettings({}, {}), artifactStore: { save: () => ({ artifactId: 'fixture-shot' }) },
		env: { ...process.env, NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1', QASE_QA_ASK_CREDENTIALS: 'false', QASE_AGENT_CURSOR: 'false' } });
	assert.ok(published);
	session.report = published;
	const item = session.hybrid.plan.scenarios[0];
	assert.equal(item.passEvidence?.length, 3, item.reason);
	assert.equal(session.report.qaEngine.passedCheckCount, 1);
	const results = await openResults(t, session);
	assert.match(await results.innerText(), /1 verified check passed/i);
	const row = results.locator('.qe-pass-row');
	assert.equal(await row.count(), 1);
	const link = row.getByRole('link', { name: 'View evidence' });
	await link.click();
	const target = row.locator('section');
	assert.equal(await target.isVisible(), true);
	assert.equal(await link.getAttribute('aria-controls'), await target.getAttribute('id'));
	const text = await target.innerText();
	for (const value of [session.id, item.id, '3 results', 'No results found', ...item.passEvidence.map(e => e.id)]) assert.ok(text.includes(value), value);
	await results.page().goto(await link.getAttribute('href'));
	await target.waitFor({ state: 'visible' });
	assert.match(await target.innerText(), /3 results/);
	const pair = reportSession({ ...item, passEvidence: item.passEvidence.slice(0, 2) });
	assert.equal(pair.report.qaEngine.passedCheckCount, 1);
	const failed = { ...scenario, id: 'search:/other', state: 'failed', tested: 1 };
	const finding = { id: 'other-finding', detector: 'search.server_error', scenarioIds: [failed.id], title: 'Search failed', severity: 'high', url };
	const mixed = reportSession([item, failed], false, [finding]).report.qaEngine;
	assert.equal(mixed.capabilityMatrix.find(row => row.id === 'search').state, 'failed');
	assert.equal(mixed.passedCheckCount, 1);
	for (const wrong of [{ runId: 'previous-run' }, { scenarioId: 'signin' }, { capabilityId: 'login' }]) {
		const other = reportSession({ ...item, passEvidence: item.passEvidence.map(record => ({ ...record, ...wrong })) });
		assert.equal(other.report.qaEngine.passedCheckCount, 0);
	}
});

for (const signedIn of [false, true]) test('zero search actions with ' + (signedIn ? 'successful sign-in' : 'successful observation'), async t => {
	const session = reportSession(scenario, signedIn);
	const results = await openResults(t, session);
	const displayed = await results.locator('.qx-key.qx-passed strong').allTextContents();
	assert.equal(Number(displayed[0] ?? 0), 0);
	assert.equal(session.report.qaEngine.capabilitySummary.passed, 0);
	assert.match(await results.innerText(), /0 verified checks passed/i);
});
