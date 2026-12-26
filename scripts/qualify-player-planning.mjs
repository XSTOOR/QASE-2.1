import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createSqaTestServer, launchSqaTestBrowser } from './sqa-test-runtime.mjs';
import { createPlayerPilotCatalog } from './fixtures/player-pilot-catalog.mjs';
import { PLAYER_PILOT_CASES, playerPilotCaseInput } from '../public/qaPlayerPilotCases.js';

const output = process.env.QASE_TEST_OUTPUT_DIR ?? tmpdir();
const pilotEvents = {
	'USER-005': ['search', 'clear'],
	'USER-006': ['filter', 'detail', 'back'],
	'USER-020': ['dates']
};
const workflows = [
	{ name: 'inventory-search', target: '/inventory/', pinned: 'USER-005', checks: ['search'], candidates: ['USER-020'] },
	{ name: 'appointment-date-range', target: '/appointments/', pinned: 'USER-020', checks: ['navigation', 'search', 'forms'],
		candidates: ['USER-005', 'USER-006'] },
	{ name: 'help-center-discovery', target: '/help/', observed: '/help/articles/', checks: ['navigation', 'search'],
		candidates: ['USER-005', 'USER-006', 'USER-020'] },
	{ name: 'navigation-only', target: '/help/', checks: ['navigation'], candidates: [] }
];

function createWorkflowSite(events, requests) {
	const [catalog] = createPlayerPilotCatalog({ onEvent: item => events.push(item) }).listeners('request');
	const routes = [
		{ root: '/inventory/', title: 'Inventory', category: 'Supply category' },
		{ root: '/appointments/', title: 'Appointments', category: 'Appointment type' },
		{ root: '/help/articles/', title: 'Articles', category: 'Topic' }
	];
	return createServer((request, response) => {
		const url = new URL(request.url, 'http://127.0.0.1');
		requests.push({ method: request.method, path: url.pathname, query: url.search });
		if (url.pathname === '/help/') {
			response.setHeader('Content-Type', 'text/html; charset=utf-8');
			response.end('<!doctype html><title>Help Center</title><nav><a href="/help/articles/">Articles</a></nav><main><h1>Help Center</h1></main>');
			return;
		}
		const route = routes.find(item => url.pathname.startsWith(item.root));
		if (!route) return catalog(request, response);
		request.url = '/catalog/' + url.pathname.slice(route.root.length) + url.search;
		const end = response.end.bind(response);
		response.end = body => end(typeof body === 'string'
			? body.replaceAll('/catalog/', route.root)
				.replace('const mode = "catalog";', 'const mode = ' + JSON.stringify(route.root.slice(1, -1)) + ';')
				.replaceAll('Pilot catalog', route.title)
				.replaceAll('Reviewed pilot catalog', route.title)
				.replaceAll('Search catalog', 'Search ' + route.title.toLowerCase())
				.replaceAll('>Catalog<', '>' + route.title + '<')
				.replaceAll('>Category ', '>' + route.category + ' ')
				.replace('</main><script>', route.title === 'Appointments'
					? '<form method="post" action="/appointments/request"><label>Contact email <input type="email" required name="email"></label><button>Request appointment</button></form></main><script>'
					: '</main><script>')
			: body);
		return catalog(request, response);
	});
}

test('Phase 5 live models: matched required outcomes and actual assisted order across app workflows', { timeout: 900_000 }, async t => {
	assert.ok(process.env.QASE_API_KEY, 'The configured Drytis gateway key is required.');
	const dir = await mkdtemp(path.join(output, 'phase5-matrix-'));
	const events = [];
	const requests = [];
	const site = createWorkflowSite(events, requests);
	await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
	t.after(() => new Promise(resolve => { site.close(resolve); site.closeAllConnections(); }));
	const base = 'http://127.0.0.1:' + site.address().port;
	const env = {
		QASE_QA_ENGINE: 'player', QASE_REPLAY: 'false', QASE_PLAYER_MAX_PAGES: '3',
		QASE_PLAYER_PARALLEL: '1', QASE_PLAYER_JOURNEYS: '0', QASE_PLAYER_SUITES: 'true',
		QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1', QASE_QA_ASK_CREDENTIALS: 'false',
		QASE_QA_REASONER: 'true', QASE_REASONER_VISION: 'false', QASE_QA_JEV_CALLS: '16',
		QASE_QA_JEV_TRIAGE_RESERVE: '3', QASE_QA_REASONER_CALLS: '4',
		QASE_REASONER_MODEL: 'z-ai/glm-5.2', QASE_REASONER_BASE_URL: 'https://llm.drytis.ai/v1',
		QASE_API_KEY: process.env.QASE_API_KEY, QASE_PROVIDER: 'custom', QASE_MODEL: 'z-ai/glm-5.2',
		QASE_BASE_URL: 'https://llm.drytis.ai/v1', QASE_PLAYER_PLANNER: 'off'
	};
	const runtime = await createSqaTestServer(dir, { env });
	t.after(() => runtime.stop());
	await runtime.start();
	const browser = await launchSqaTestBrowser('chromium');
	t.after(() => browser.close());
	const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
	page.setDefaultTimeout(20_000);
	await page.addLocatorHandler(page.locator('#feedback-modal[open]'), dialog => dialog.locator('#feedback-close').click());
	const records = new Map();
	for (const definition of PLAYER_PILOT_CASES) {
		const created = await page.request.post(runtime.base + '/api/test-cases', { data: {
			...playerPilotCaseInput(definition), environmentIds: ['ENV-MAC-MACIMAC24-M1-VENTURA-CHR-151']
		} });
		assert.equal(created.status(), 201);
		records.set(definition.id, await created.json());
	}
	const only = process.env.QASE_PHASE5_WORKFLOW;
	const selected = only ? workflows.filter(workflow => workflow.name === only) : workflows;
	assert.ok(selected.length, 'Unknown workflow');
	const runs = [];
	async function run(workflow) {
		const { name, checks, pinned, target, candidates } = workflow;
		const mode = env.QASE_PLAYER_PLANNER;
		events.length = 0;
		requests.length = 0;
		await page.goto(runtime.base + '/#/runs/new');
		await page.locator('#qa-target-url').fill(base + target);
		await page.locator('#qa-player-profile').selectOption('focused');
		const record = records.get(pinned);
		if (record) {
			await page.locator('#nav-test-cases').click();
			await page.locator('#tc-tbody tr').filter({ hasText: record.caseNumber }).getByRole('button', { name: 'Run', exact: true }).click();
			await page.locator('#qa-selected-case').filter({ hasText: record.caseNumber }).waitFor();
		}
		await page.locator('#journey-next').click();
		if (!record || checks.length !== PLAYER_PILOT_CASES.find(item => item.id === pinned).checks.length) {
			await page.locator('#qa-customize > summary').click();
			for (const input of await page.locator('input[name="qa-test"]').all()) {
				const id = await input.getAttribute('value');
				if (await input.isVisible() && await input.isEnabled()) await input.setChecked(checks.includes(id));
			}
			// Retain a matching kickoff hint for the search-only pinned preset.
			for (const input of await page.locator('input.qa-scope:checked').all()) {
				if (await input.isVisible() && !checks.includes(await input.getAttribute('value'))) await input.uncheck();
			}
			const nav = page.locator('input.qa-scope[value="navigation"]');
			if (checks.includes('navigation') && await nav.isVisible()) await nav.check();
		}
		await page.locator('#journey-next').click();
		const started = performance.now();
		const [created] = await Promise.all([
			page.waitForResponse(r => r.url() === runtime.base + '/api/sessions' && r.request().method() === 'POST'),
			page.locator('#qa-submit').click()
		]);
		assert.equal(created.status(), 201, await created.text());
		const session = await created.json();
		t.diagnostic(JSON.stringify({ name, mode, runId: session.id, checks: session.hybrid.launchPlan.checks }));
		assert.deepEqual(session.hybrid.launchPlan.checks.slice().sort(), checks.slice().sort());
		assert.equal(session.testCaseId ?? undefined, record?.caseNumber);
		const url = runtime.base + '/api/sessions/' + session.id;
		let result;
		const deadline = Date.now() + 140_000;
		while (Date.now() < deadline) {
			result = await (await page.request.get(url)).json();
			if (['done', 'error', 'interrupted', 'awaiting_input'].includes(result.status)) break;
			await new Promise(resolve => setTimeout(resolve, 500));
		}
		assert.equal(result.status, 'done', JSON.stringify(result.hybrid?.limitations));
		const { planning, caseSelection, plan, selectedCoverage } = result.report.qaEngine;
		const cases = plan.scenarios.filter(item => item.unit === 'reviewed_case').map(item => item.reviewedCase);
		const calls = result.report.engine.modelCalls;
		const traffic = requests.slice();
		const witness = events.filter((item, index) => item.kind !== 'detail' || events[index - 1]?.kind === 'filter');
		const details = { name, mode, runId: session.id, elapsedMs: Math.round(performance.now() - started),
			verdict: result.report.verdict, gaps: result.report.notCovered, launchPlan: result.report.qaEngine.launchPlan,
			selectedCoverage, planning, caseSelection, cases, calls, witness, traffic, requiredScenarios: plan.scenarios
				.filter(item => item.origin !== 'optional').map(({ id, unit, title, state, reason, toolEvidence, tested }) => ({
					id, unit, title, state, reason, tested,
					...(toolEvidence ? { tools: Object.fromEntries(Object.entries(toolEvidence).map(([key, value]) => [key, value.tested])) } : {})
				})) };
		runs.push(details);
		await writeFile(path.join(dir, 'verification.json'), JSON.stringify(runs, null, 2));
		t.diagnostic(JSON.stringify({ name, mode, verdict: details.verdict, coverage: selectedCoverage.map(({ id, status, gap }) => ({ id, status, gap })),
			gaps: details.gaps, planning: planning?.status, order: planning?.execution, witness: witness.map(item => item.kind) }));
		assert.equal(result.report.engine.replayEnabled, false);
		assert.deepEqual(caseSelection.candidates.map(item => item.pilotId), candidates);
		assert.deepEqual(result.hybrid.planning, planning);
		assert.ok(!traffic.some(item => !['GET', 'HEAD'].includes(item.method)), 'the fixture received a write');
		assert.deepEqual(selectedCoverage.map(item => item.id).sort(), checks.slice().sort());
		assert.ok(selectedCoverage.every(item => !item.gap), JSON.stringify(selectedCoverage));
		assert.equal(result.report.verdict, 'pass', JSON.stringify(details.gaps));
		assert.ok(calls.some(call => call.role === 'reasoner' && call.purpose === 'report' && !call.failure && call.usageReported));
		if (checks.includes('navigation')) assert.ok(calls.some(call => call.role === 'jev' && !call.failure && call.usageReported));
		let expected = pinned ? [pinned] : [];
		if (mode === 'assisted' && candidates.length) {
			assert.equal(planning.status, 'ranked', JSON.stringify(planning));
			assert.equal(planning.calls, 1);
			assert.ok(planning.inputTokens > 0 && planning.outputTokens > 0);
			assert.equal(planning.execution.source, 'ai');
			assert.deepEqual(planning.execution.started, planning.order);
			assert.deepEqual(planning.order.slice().sort(), candidates.slice().sort());
			expected = expected.concat(planning.order);
			assert.deepEqual(cases.filter(item => item.optional).map(item => item.path), candidates.map(() => workflow.observed ?? target));
			assert.deepEqual(result.hybrid.optionalCases, cases.filter(item => item.optional));
		} else if (mode === 'assisted') {
			assert.equal(planning?.calls ?? 0, 0);
			assert.equal(planning?.execution, undefined);
			assert.ok(!traffic.some(item => item.query.startsWith('?q=')));
		} else {
			assert.equal(planning, undefined);
		}
		assert.deepEqual(cases.map(item => item.pilotId), expected);
		assert.deepEqual(witness.map(item => item.kind), expected.flatMap(id => pilotEvents[id]));
		const sign = name + '-' + mode;
		await page.goto(runtime.base + '/#/runs/' + session.id + '/results');
		await page.reload();
		const report = page.locator('#pane-report.is-active');
		await report.waitFor();
		const stepHashes = {};
		for (const item of cases) {
			assert.equal(item.state, 'passed');
			assert.ok(item.steps.every(step => step.state === 'passed'));
			for (const step of item.steps) {
				const row = report.locator('[data-case-step="' + step.id + '"]');
				assert.equal(await row.getAttribute('data-state'), 'passed');
				const href = await row.getByRole('link', { name: 'View step screenshot' }).getAttribute('href');
				assert.equal(href, '/api/sessions/' + session.id + '/artifacts/' + step.artifactId);
				const image = await page.request.get(runtime.base + href);
				assert.equal(image.status(), 200);
				assert.match(image.headers()['content-type'], /^image\//);
				stepHashes[step.id] = createHash('sha256').update(await image.body()).digest('hex');
			}
		}
		const comparison = report.locator('[data-shadow-planning]');
		if (mode === 'assisted' && candidates.length) {
			await comparison.locator('summary').click();
			assert.match(await comparison.innerText(), /AI order/);
			await comparison.screenshot({ path: path.join(dir, sign + '-ranking.png') });
		}
		Object.assign(details, { stepHashes, refreshedResultsMs: Math.round(performance.now() - started) });
		await writeFile(path.join(dir, 'verification.json'), JSON.stringify(runs, null, 2));
		return details;
	}

	const baselines = new Map();
	for (const workflow of selected) baselines.set(workflow.name, await run(workflow));
	await runtime.stop();
	env.QASE_PLAYER_PLANNER = 'assisted';
	await runtime.start();

	for (const workflow of selected) {
		const assisted = await run(workflow);
		const baseline = baselines.get(workflow.name);
		if (!baseline) continue;
		assert.deepEqual(assisted.launchPlan, baseline.launchPlan);
		assert.deepEqual(assisted.requiredScenarios, baseline.requiredScenarios);
		assert.deepEqual(assisted.selectedCoverage, baseline.selectedCoverage);
		assert.deepEqual(assisted.witness.slice(0, baseline.witness.length), baseline.witness);
		for (const [step, hash] of Object.entries(baseline.stepHashes)) assert.equal(assisted.stepHashes[step], hash);
	}
	if (!only || only === 'help-center-discovery') {
		assert.ok(runs.some(item => item.planning?.execution && item.planning.order.some((id, index) => id !== item.caseSelection.candidates[index].pilotId)));
	}
	t.diagnostic('Evidence directory: ' + dir);
});
