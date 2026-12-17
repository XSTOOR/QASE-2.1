import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSqaTestServer, launchSqaTestBrowser } from '../../scripts/sqa-test-runtime.mjs';
import { demoSite } from '../../scripts/demo-qa-replay.mjs';

test('record, reopen and revise a navigation journey through QA Results', { timeout: 300000 }, async t => {
	const site = await demoSite();
	t.after(site.close);
	const gateway = createServer(async (req, res) => {
		let body = '';
		for await (const chunk of req) body += chunk;
		const input = JSON.parse(body);
		res.setHeader('Content-Type', 'application/json');
		if (input.messages) return res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
			order: ['navigation', 'forms', 'scroll', 'layout'], summary: 'Fixture report.'
		}) } }] }));
		const criteria = input.questions?.tool?.criteria ?? {};
		const choice = ['navigation_header','navigation_main','layout_scroll_document','scroll_document','forms_main','forms_document','layout_document'].find(k => criteria[k]);
		res.end(JSON.stringify({ answers: choice ? { tool: { type: 'choice', choice } } : { g0: { type: 'noul', noul: 0.95 } } }));
	});
	await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
	t.after(() => gateway.close());
	const model = 'http://127.0.0.1:' + gateway.address().port;
	const dir = await mkdtemp(join(tmpdir(), 'qa-replay-dashboard-'));
	const runtime = await createSqaTestServer(dir, { env: {
		QASE_ALLOW_PRIVATE_NETWORK: 'true', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1',
		QASE_QA_REASONER: 'true', QASE_REASONER_BASE_URL: model + '/v1', QASE_QA_ASK_CREDENTIALS: 'false', QASE_QA_MAX_PAGES: '3',
		QASE_API_KEY: 'fixture', QASE_BASE_URL: model + '/v1', JEV_API_KEY: 'fixture', QASE_JEV_BASE_URL: model + '/decisions',
		QASE_QA_JEV_CALLS: '18', QASE_QA_JEV_TRIAGE_RESERVE: '1', QASE_QA_MAX_SCENARIOS: '55'
	} });
	t.after(async () => { await runtime.stop(); await rm(dir, { recursive: true, force: true }); });
	await runtime.start();
	const ui = await launchSqaTestBrowser('chromium');
	t.after(() => ui.close());
	const page = await ui.newPage();
	const errors = [];
	page.on('pageerror', err => errors.push(err.message));
	page.setDefaultTimeout(18000);
	await page.addLocatorHandler(page.locator('#feedback-modal[open]'), () => page.click('#feedback-close'));
	await page.goto(runtime.base + '/#/runs');
	await page.waitForFunction(() => document.body.dataset.page && !document.body.dataset.pageLoading);
	if (!await page.locator('#qa-start[open]').count()) await page.click('#sidebar-new-run');
	await page.fill('#qa-target-url', site.spec.start);
	await page.click('#journey-next');
	if (await page.isVisible('#journey-next')) await page.click('#journey-next');
	const [created] = await Promise.all([
		page.waitForResponse(r => r.url() === runtime.base + '/api/sessions' && r.request().method() === 'POST'),
		page.click('#qa-submit')
	]);
	const { id } = await created.json();
	assert.ok(id);
	const api = runtime.base + '/api/sessions/' + id;
	const endpoint = api + '/qa-journeys';
	const get = async url => (await page.request.get(url)).json();
	let run;
	for (let i = 0; i < 720; i++) {
		run = await get(api);
		if (['done','error','interrupted','awaiting_input'].includes(run.status)) break;
		await page.waitForTimeout(250);
	}
	assert.equal(run.status, 'done', run.statusDetail);
	const source = await get(endpoint);
	assert.equal(source.links?.length, 2, JSON.stringify([source.reason, errors]));
	const panel = page.locator('.qa-journeys');
	const open = async () => {
		await page.goto(runtime.base + '/#/runs/' + id + '/results');
		await page.reload();
		await panel.locator('summary').first().click();
	};
	const submit = async name => {
		const [response] = await Promise.all([page.waitForResponse(r => r.url() === endpoint && r.request().method() === 'POST'),
			panel.getByRole('button', { name, exact: true }).click()]);
		const result = await response.json();
		assert.ok(response.ok(), JSON.stringify(result));
		return result;
	};
	site.events.length = 0;
	await open();
	for (const label of ['Catalog','Details']) {
		await panel.getByLabel('Add verified link').selectOption(source.links.find(s => s.label === label).artifactId);
	}
	const saved = await submit('Save journey');
	assert.deepEqual(site.events, []);
	assert.equal(saved.runId, id);
	await open();
	const replay = await submit('Replay journey');
	assert.ok(replay.recording, JSON.stringify(replay));
	assert.deepEqual(replay.recording.steps, saved.recording.steps);
	site.setMode('renamed');
	const stale = await submit('Replay journey');
	assert.deepEqual(stale.results.map(r => r.state), ['passed','blocked']);
	await panel.getByText('Replay blocked', { exact: true }).waitFor();
	await panel.getByText('Update one link label').click();
	await panel.getByLabel('Step to revise').selectOption(saved.recording.steps[1].id);
	await panel.getByLabel('New link label').fill('View details');
	const revised = await submit('Retry saved journey');
	assert.ok(revised.recording, JSON.stringify(revised));
	assert.deepEqual(revised.recording.steps.map(s => s.revision), [1,2]);
	assert.equal(new Set([id,replay.runId,stale.runId,revised.runId]).size, 4);
	assert.equal(new Set([saved,replay,revised].flatMap(entry => entry.results.map(item => item.artifactId))).size, 6);
	assert.equal(revised.parentRunId, replay.runId);
	assert.deepEqual(revised.viewport, saved.viewport);
	assert.equal(revised.runtime, saved.runtime);
	assert.ok(site.events.every(([method]) => method === 'GET'));
	assert.equal(site.events.filter(([,url]) => url === '/details').length, 2);
	site.events.length = 0;
	await page.setViewportSize({ width: 390, height: 844 });
	await open();
	await panel.getByText('Replay passed', { exact: true }).waitFor();
	const capture = async name => {
		if (process.env.QASE_REPLAY_SCREENSHOTS) await panel.screenshot({ path: join(process.env.QASE_REPLAY_SCREENSHOTS, name + '.png') });
	};
	await page.setViewportSize({ width: 390, height: 1400 });
	await capture('journey-phone');
	await page.setViewportSize({ width: 390, height: 844 });
	await panel.getByText('Update one link label').click();
	await panel.getByLabel('Step to revise').selectOption(saved.recording.steps[1].id);
	assert.equal(await panel.getByLabel('New link label').inputValue(), 'View details');
	await panel.getByText('Update one link label').click();
	assert.ok(await panel.evaluate(node => node.scrollWidth <= node.clientWidth + 1), JSON.stringify(await panel.evaluate(node =>
		[node, ...node.querySelectorAll('*')].filter(e => e.scrollWidth > e.clientWidth).map(e => [e.tagName, e.scrollWidth, e.clientWidth]))));
	await page.setViewportSize({ width: 1440, height: 960 });
	await capture('journey-desktop');
	for (const result of [revised, replay, saved]) {
		await panel.getByLabel('Journey history').selectOption(result.id);
		for (const [i, item] of result.results.entries()) {
			const href = await panel.getByText('View screenshot').nth(i).getAttribute('href');
			assert.equal(href, '/api/sessions/' + id + '/artifacts/' + item.artifactId);
			const shot = await page.request.get(runtime.base + href);
			assert.ok(shot.ok());
			assert.match(shot.headers()['content-type'], /^image\//);
		}
	}
	assert.deepEqual(site.events, []);
	await panel.getByLabel('Journey history').selectOption(revised.id);
	site.setMode('unavailable');
	const unavailable = await submit('Replay journey');
	assert.deepEqual(unavailable.startFailure, {
		category: 'http_error_status', reason: 'The start page returned HTTP 503.', status: 503
	});
	assert.deepEqual(unavailable.results.map(item => item.state), ['not_executed', 'not_executed']);
	assert.ok(unavailable.results.every(item => item.artifactId == null));
	assert.deepEqual(site.events, [['GET', '/']]);
	await open();
	await panel.getByText('The start page returned HTTP 503.', { exact: true }).waitFor();
	assert.equal((await get(endpoint)).history[0].sourceId, revised.id);
	assert.deepEqual((await get(api)).report.qaEngine.plan, run.report.qaEngine.plan);
	assert.deepEqual(errors, []);
});
