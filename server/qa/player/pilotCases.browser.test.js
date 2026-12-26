import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createSqaTestServer, launchSqaTestBrowser } from '../../../scripts/sqa-test-runtime.mjs';
import { createPlayerPilotCatalog } from '../../../scripts/fixtures/player-pilot-catalog.mjs';
import { PLAYER_PILOT_CASES, playerPilotCaseInput } from '../../../public/qaPlayerPilotCases.js';

test('reviewed catalog cases run through the QA launcher and retain each step in refreshed Results', { timeout: 360_000 }, async t => {
	const dir = await mkdtemp(path.join(process.env.QASE_TEST_OUTPUT_DIR || tmpdir(), 'qase-reviewed-'));
	const events = [];
	const catalog = createPlayerPilotCatalog({ onEvent: event => events.push(event) });
	const shadowRequests = [];
	let invalidRanking = false;
	const models = createServer(async (request, response) => {
		let body = '';
		for await (const chunk of request) body += chunk;
		const { questions = {}, messages } = JSON.parse(body);
		if (messages) {
			const shadow = messages[0].content.includes('Rank optional QA cases');
			if (shadow) shadowRequests.push(JSON.parse(messages.at(-1).content));
			const reply = shadow ? { version: 1, ranked: [{ candidateId: invalidRanking ? 'unknown' : 'c2', reason: 'boundary' }] } : { summary: 'Catalog checks complete.' };
			response.writeHead(200, { 'Content-Type': 'application/json' });
			return response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) }, finish_reason: 'stop' }],
				usage: { prompt_tokens: 50, completion_tokens: 20 } }));
		}
		const answers = Object.fromEntries(Object.keys(questions).map(id => [id, { type: 'noul', noul: 0.95 }]));
		response.writeHead(200, { 'Content-Type': 'application/json' });
		response.end(JSON.stringify({ model: 'jev-1.13', answers, usage: { input_tokens: 31, output_tokens: 12 } }));
	});
	await new Promise(resolve => models.listen(0, '127.0.0.1', resolve));
	t.after(() => new Promise(resolve => { models.close(resolve); models.closeAllConnections(); }));
	await new Promise(resolve => catalog.listen(0, '127.0.0.1', resolve));
	t.after(() => new Promise(resolve => { catalog.close(resolve); catalog.closeAllConnections(); }));
	const origin = 'http://127.0.0.1:' + catalog.address().port;
	const env = {
		QASE_QA_ENGINE: 'player', QASE_REPLAY: 'false', QASE_PLAYER_MAX_PAGES: '3',
		QASE_PLAYER_PARALLEL: '1', QASE_PLAYER_JOURNEYS: '0', QASE_PLAYER_SUITES: 'true',
		QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1', QASE_QA_ASK_CREDENTIALS: 'false',
		QASE_QA_REASONER: 'true', QASE_REASONER_VISION: 'false', QASE_REASONER_BASE_URL: 'http://127.0.0.1:' + models.address().port,
		JEV_API_KEY: 'fixture-key', QASE_JEV_BASE_URL: 'http://127.0.0.1:' + models.address().port + '/decisions', QASE_API_KEY: 'fixture-key',
		QASE_PROVIDER: 'custom', QASE_MODEL: 'fixture-model', QASE_BASE_URL: origin
	};
	const runtime = await createSqaTestServer(dir, { env });
	t.after(() => runtime.stop());
	await runtime.start();
	const browser = await launchSqaTestBrowser('chromium');
	t.after(() => browser.close());
	const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
	page.setDefaultTimeout(15_000);
	await page.addLocatorHandler(page.locator('#feedback-modal[open]'), dialog => dialog.locator('#feedback-close').click());
	const records = [];
	for (const definition of PLAYER_PILOT_CASES) {
		const created = await page.request.post(runtime.base + '/api/test-cases', { data: {
			...playerPilotCaseInput(definition), environmentIds: ['ENV-MAC-MACIMAC24-M1-VENTURA-CHR-151']
		} });
		assert.equal(created.status(), 201, await created.text());
		records.push(await created.json());
	}
	const runs = [];
	async function run(index, mode, expectedState, order) {
		const definition = PLAYER_PILOT_CASES[index];
		const record = records[index];
		events.length = 0;
		await page.goto(runtime.base + '/#/runs/new');
		await page.locator('#qa-target-url').fill(origin + '/' + mode + '/');
		await page.locator('#qa-player-profile').selectOption('focused');
		await page.locator('#nav-test-cases').click();
		await page.locator('#tc-tbody tr').filter({ hasText: record.caseNumber }).getByRole('button', { name: 'Run', exact: true }).click();
		await page.locator('#qa-selected-case').filter({ hasText: record.caseNumber }).waitFor();
		await page.locator('#journey-next').click();
		await page.locator('#journey-next').click();
		t.diagnostic(JSON.stringify({ checks: await page.locator('input[name="qa-test"]:checked').evaluateAll(inputs => inputs.map(input => input.value)), hint: await page.locator('#journey-footer-hint').innerText() }));
		const [created] = await Promise.all([
			page.waitForResponse(r => r.url() === runtime.base + '/api/sessions' && r.request().method() === 'POST'),
			page.locator('#qa-submit').click()
		]);
		assert.equal(created.status(), 201, await created.text());
		const session = await created.json();
		assert.equal(session.testCaseId, record.caseNumber);
		assert.deepEqual(session.hybrid.launchPlan.checks.slice().sort(), definition.checks.slice().sort());
		const url = runtime.base + '/api/sessions/' + session.id;
		let result;
		const deadline = Date.now() + 70_000;
		while (Date.now() < deadline) {
			result = await (await page.request.get(url)).json();
			if (['done', 'error', 'interrupted', 'awaiting_input'].includes(result.status)) break;
			await new Promise(resolve => setTimeout(resolve, 250));
		}
		assert.equal(result.status, 'done', JSON.stringify(result.hybrid?.limitations));
		const selection = result.report.qaEngine.caseSelection;
		assert.deepEqual(result.hybrid.caseSelection, selection);
		assert.equal(selection.status, 'selected');
		assert.deepEqual(selection.requiredChecks, session.hybrid.launchPlan.checks);
		assert.equal(selection.requiredCase, record.caseNumber);
		assert.equal(selection.requiredBinding.caseNumber, record.caseNumber);
		assert.equal(selection.requiredBinding.pageId, 'page-0');
		assert.equal(selection.requiredBinding.viewKey, session.hybrid.launchPlan.views[0].key);
		assert.deepEqual(selection.candidates.map(item => item.pilotId), index === 1
			? ['USER-005', 'USER-020'] : [index === 0 ? 'USER-020' : 'USER-005']);
		assert.ok(result.report.qaEngine.plan.scenarios.some(item => item.unit === 'search'));
		if (index === 1) assert.ok(result.report.qaEngine.plan.scenarios.some(item => item.toolEvidence?.navigation?.tested > 0));
		const scenario = result.report.qaEngine.plan.scenarios.find(x => x.unit === 'reviewed_case');
		const reviewed = scenario.reviewedCase;
		assert.equal(selection.requiredBinding.recordRevision, reviewed.recordRevision);
		const reviewedCases = result.report.qaEngine.plan.scenarios.filter(item => item.unit === 'reviewed_case').map(item => item.reviewedCase);
		const assisted = env.QASE_PLAYER_PLANNER === 'assisted';
		assert.equal(reviewedCases.length, assisted ? 3 : 1);
		if (assisted) {
			assert.deepEqual(result.hybrid.optionalCases, reviewedCases.slice(1));
			assert.deepEqual(result.hybrid.optionalCases.map(item => item.pilotId), result.report.qaEngine.planning.execution.started);
			for (const item of result.hybrid.optionalCases) {
				const binding = selection.candidates.find(candidate => candidate.pilotId === item.pilotId);
				assert.equal(item.recordRevision, binding.recordRevision);
				assert.equal(item.view.key, binding.viewKey);
				assert.equal(item.pageId, binding.pageId);
				const history = await (await page.request.get(runtime.base + '/api/test-cases/' + item.caseNumber)).json();
				assert.equal(history.lastExecution.runId, session.id);
				assert.equal(history.lastExecution.expected, records.find(record => record.caseNumber === item.caseNumber).expected);
				assert.equal(history.lastExecution.url, origin + '/' + mode + '/');
				assert.equal(history.lastExecution.executionStatus, item.state === 'failed' ? 'Failed' : 'Passed');
			}
		}
		const observed = events.filter((event, i) => event.kind !== 'detail' || (index === 1 && i > 0 && events[i - 1].kind === 'filter'));
		t.diagnostic(JSON.stringify({ id: definition.id, mode, state: reviewed.state, events: observed, verdict: result.report.verdict, gaps: result.report.notCovered }));
		assert.equal(reviewed.state, expectedState, JSON.stringify(reviewed));
		assert.equal(reviewed.pilotId, definition.id);
		assert.deepEqual(reviewed.steps.map(step => step.label), record.steps);
		assert.deepEqual(result.hybrid.plan.scenarios.find(item => item.id === scenario.id).reviewedCase, reviewed);
		assert.equal(result.report.engine.replayEnabled, false);
		assert.ok(!events.some(event => event.kind === 'write'));
		assert.deepEqual(observed.map(event => event.kind), order);
		assert.equal(result.report.verdict, reviewedCases.some(item => item.state === 'failed') ? 'fail' : 'pass');
		const saved = await (await page.request.get(runtime.base + '/api/test-cases/' + record.caseNumber)).json();
		assert.equal(saved.lastExecution.runId, session.id);
		assert.equal(saved.lastExecution.executionStatus, expectedState === 'failed' ? 'Failed' : 'Passed');
		if (expectedState === 'failed') {
			assert.equal(reviewed.steps.at(-1).state, 'failed');
			assert.notDeepEqual(reviewed.steps.at(-1).actual, reviewed.steps.at(-1).expected);
		}
		await page.goto(runtime.base + '/#/runs/' + session.id + '/results');
		await page.reload();
		const rows = page.locator('#pane-report.is-active [data-case-step]');
		await rows.first().waitFor();
		const steps = reviewedCases.flatMap(item => item.steps);
		assert.equal(await rows.count(), steps.length);
		const screenshots = [];
		for (const step of steps) {
			const row = rows.and(page.locator('[data-case-step="' + step.id + '"]'));
			assert.equal(await row.getAttribute('data-case-step'), step.id);
			assert.equal(await row.getAttribute('data-state'), step.state);
			assert.match(await row.innerText(), /Expected/);
			if (step.state === 'not_executed') continue;
			assert.match(await row.innerText(), /Observed/);
			const link = await row.getByRole('link', { name: 'View step screenshot' }).getAttribute('href');
			assert.equal(link, '/api/sessions/' + session.id + '/artifacts/' + step.artifactId);
			const artifact = await page.request.get(runtime.base + link);
			assert.equal(artifact.status(), 200);
			assert.match(artifact.headers()['content-type'], /^image\//);
			const name = runs.length + '-' + mode + '-' + step.id.replace(':', '-') + '.png';
			await writeFile(path.join(dir, name), await artifact.body());
			screenshots.push(name);
		}
		assert.equal(new Set(steps.map(step => step.artifactId)).size, screenshots.length);
		const panel = page.locator('#pane-report.is-active .qx-row').filter({ has: page.locator('[data-case-step]') }).first();
		const planning = result.report.qaEngine.planning;
		assert.deepEqual(result.hybrid.planning, planning);
		const comparison = page.locator('#pane-report.is-active [data-shadow-planning]');
		assert.equal(await comparison.count(), planning ? 1 : 0);
		if (planning) {
			await comparison.locator('summary').click();
			assert.match(await comparison.innerText(), /Rules · USER-005 → USER-020/);
			if (invalidRanking) assert.match(await comparison.innerText(), /No AI ranking · invalid/);
			else assert.match(await comparison.innerText(), /AI · USER-020 → USER-005/);
			if (assisted) assert.match(await comparison.innerText(), /Started · USER-/);
		}
		await panel.evaluate(row => row.scrollIntoView({ block: 'center' }));
		await panel.screenshot({ path: path.join(dir, mode + '-' + definition.id + '-results.png') });
		runs.push({ runId: session.id, mode, selection, planning, reviewed, optional: result.hybrid.optionalCases, observed, screenshots, verdict: result.report.verdict, gaps: result.report.notCovered });
		await writeFile(path.join(dir, 'verification.json'), JSON.stringify(runs, null, 2));
		// Each run checks its own fingerprint above. Recording lastExecution and
		// creating fresh fixtures change record IDs and timestamps across runs.
		const binding = ({ recordRevision, ...entry }) => entry;
		return {
			selection: { ...selection, requiredBinding: binding(selection.requiredBinding), candidates: selection.candidates.map(binding) },
			observed: observed.filter(event => !assisted || !['dates', 'search', 'clear'].includes(event.kind)), verdict: result.report.verdict, gaps: result.report.notCovered,
			coverage: result.report.qaEngine.selectedCoverage,
			steps: reviewed.steps.map(({ id, state, expected, actual }) => ({ id, state, expected, actual })),
			scenarios: result.report.qaEngine.plan.scenarios.filter(item => item.origin !== 'optional').map(({ unit, state }) => ({ unit, state })),
			calls: result.report.engine.modelCalls.map(({ role, purpose }) => ({ role, purpose }))
		};
	}
	await run(0, 'catalog', 'passed', ['search', 'clear']);
	const baseline = await run(1, 'catalog', 'passed', ['filter', 'detail', 'back']);
	await run(2, 'catalog', 'passed', ['dates']);
	await run(0, 'bad-clear', 'failed', ['search', 'clear']);
	await run(1, 'bad-back', 'failed', ['filter', 'detail', 'back']);
	await run(2, 'bad-dates', 'failed', ['dates']);
	assert.equal(shadowRequests.length, 0);
	await runtime.stop();
	env.QASE_PLAYER_PLANNER = 'shadow';
	await runtime.start();
	const shadow = await run(1, 'catalog', 'passed', ['filter', 'detail', 'back']);
	assert.deepEqual(shadow, baseline);
	assert.equal(shadowRequests.length, 1);
	assert.equal(runs.at(-1).planning.calls, 1);
	assert.deepEqual(runs.at(-1).planning.rules, runs.at(-1).selection.candidates);
	assert.deepEqual(runs.at(-1).planning.order, ['USER-020', 'USER-005']);
	await runtime.stop();
	env.QASE_PLAYER_PLANNER = 'assisted';
	await runtime.start();
	const assisted = await run(1, 'catalog', 'passed', ['filter', 'detail', 'back', 'dates', 'search', 'clear']);
	assert.deepEqual(assisted, baseline);
	assert.equal(runs.at(-1).planning.execution.source, 'ai');
	assert.deepEqual(runs.at(-1).planning.execution.started, ['USER-020', 'USER-005']);
	assert.equal(runs.at(-1).screenshots.length, 9);
	await run(1, 'bad-dates', 'passed', ['filter', 'detail', 'back', 'dates', 'search', 'clear']);
	assert.deepEqual(runs.at(-1).optional.map(item => item.state), ['failed', 'passed']);
	assert.equal(runs.at(-1).verdict, 'fail');
	invalidRanking = true;
	const fallback = await run(1, 'catalog', 'passed', ['filter', 'detail', 'back', 'search', 'clear', 'dates']);
	assert.deepEqual(fallback, baseline);
	assert.equal(runs.at(-1).planning.execution.source, 'rules');
	assert.deepEqual(runs.at(-1).planning.execution.started, ['USER-005', 'USER-020']);
	assert.equal(shadowRequests.length, 4);
	t.diagnostic('Browser evidence in ' + dir);
});
