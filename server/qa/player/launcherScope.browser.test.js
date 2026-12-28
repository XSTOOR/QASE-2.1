import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createSqaTestServer, launchSqaTestBrowser } from '../../../scripts/sqa-test-runtime.mjs';

test('normal QA launch saves and enforces the selected profile, checks and views', { timeout: 240_000 }, async t => {
	const directory = await mkdtemp(path.join(process.env.QASE_TEST_OUTPUT_DIR || tmpdir(), 'qase-player-scope-'));
	const witnesses = [];
	const questions = [];
	const sections = ['/one', '/two', '/three', '/four', '/five'];
	const fixture = createServer(async (request, response) => {
		const url = new URL(request.url, 'http://localhost');
		if (url.pathname === '/decisions' && request.method === 'POST') {
			let body = '';
			for await (const chunk of request) body += chunk;
			const input = JSON.parse(body);
			questions.push(...Object.keys(input.questions));
			const answers = Object.fromEntries(Object.entries(input.questions).map(([id, question]) => [
				id, question.type === 'noul' ? { type: 'noul', noul: question.instructions.startsWith('Does this page') ? 0.01 : 0.95 }
					: question.type === 'score' ? { type: 'score', score: 2 }
						: { type: 'choice', choice: Object.keys(question.criteria)[0] }
			]));
			response.writeHead(200, { 'Content-Type': 'application/json' });
			return response.end(JSON.stringify({ model: 'jev-1.13', answers, usage: { input_tokens: 31, output_tokens: 12 } }));
		}
		if (url.pathname === '/witness') {
			witnesses.push(Object.fromEntries(url.searchParams));
			return response.writeHead(204).end();
		}
		if (request.method === 'POST') {
			witnesses.push({ write: url.pathname });
			return response.writeHead(200).end('Unexpected write');
		}
		if (!['/', ...sections].includes(url.pathname)) return response.writeHead(404).end();
		const title = url.pathname === '/' ? 'Home' : url.pathname.slice(1);
		const links = ['/', ...sections].map(entry => `<a href="${entry}">${entry === '/' ? 'Home' : entry.slice(1)}</a>`).join(' ');
		response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
		response.end(`<!doctype html><html lang="en"><head><title>${title}</title><meta name="viewport" content="width=device-width, initial-scale=1"></head>
			<body><nav>${links}</nav><main><h1>${title}</h1><form method="post" action="/save"><label>Email <input name="email" type="email" required></label><button>Send</button></form></main>
			<script>function record(kind) { fetch('/witness?' + new URLSearchParams({kind, path: location.pathname, width: screen.width, height: screen.height})); }
			record('open'); document.querySelector('input').addEventListener('input', () => record('form')); document.querySelector('form button').addEventListener('click', () => record('form'));</script></body></html>`);
	});
	await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
	t.after(() => new Promise(resolve => { fixture.close(resolve); fixture.closeAllConnections(); }));
	const target = `http://127.0.0.1:${fixture.address().port}/`;
	const fixedRoutes = ['/', ...sections.slice(-4)];
	const runtime = await createSqaTestServer(directory, { env: {
		QASE_QA_ENGINE: 'player', QASE_REPLAY: 'false', QASE_PLAYER_MAX_PAGES: '5',
		QASE_PLAYER_AUDIT_URLS: JSON.stringify(fixedRoutes.map(route => new URL(route, target).href)),
		QASE_PLAYER_PARALLEL: '2', QASE_PLAYER_JOURNEYS: '0', QASE_PLAYER_SUITES: 'true',
		QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1', QASE_QA_ASK_CREDENTIALS: 'false',
		QASE_API_KEY: 'fixture-key', QASE_PROVIDER: 'custom', QASE_MODEL: 'fixture-model', QASE_BASE_URL: target,
		QASE_QA_REASONER: 'false', JEV_API_KEY: 'fixture-key', QASE_JEV_BASE_URL: target + 'decisions'
	} });
	t.after(() => runtime.stop());
	await runtime.start();
	const browser = await launchSqaTestBrowser('chromium');
	t.after(() => browser.close());

	async function run(profile, maxPages, responsive) {
		const before = witnesses.length;
		const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
		page.setDefaultTimeout(20_000);
		try {
			await page.addLocatorHandler(page.locator('#feedback-modal[open]'), dialog => dialog.locator('#feedback-close').click());
			await page.goto(runtime.base + '/#/runs/new');
			await page.locator('#qa-target-url').fill(target);
			await page.locator('#qa-player-profile').selectOption(profile);
			await page.locator('#qa-goal').fill('Only test navigation');
			await page.locator('#journey-next').click();
			await page.locator('#journey-custom').click();
			await page.getByLabel('Filter operating system').selectOption('windows');
			await page.getByLabel('Filter device type').selectOption('desktop');
			await page.locator('.mp-device').filter({ hasText: 'Surface Laptop 5' }).first().click();
			await page.locator('.mp-browser').filter({ hasText: /Chrome/ }).first().click();
			await page.locator('#journey-back').click();
			await page.locator('#journey-next').click();
			if (responsive) {
				await page.locator('#qa-customize > summary').click();
				await page.locator('input[name="qa-test"][value="responsive"]').check();
				await page.locator('input.qa-scope[value="desktop-layout"]').check();
				await page.locator('input.qa-scope[value="mobile-layout"]').check();
			}
			await page.locator('#journey-next').click();
			const scope = await page.locator('#journey-review-scope').innerText();
			assert.match(scope, new RegExp('up to ' + maxPages + ' pages'));
			const devices = await page.locator('#journey-review-devices').innerText();
			assert.match(devices, /Surface Laptop 5/);
			assert.equal(devices.includes('additional mobile viewport'), responsive);
			await page.locator('.journey-review-card').screenshot({ path: path.join(directory, profile + '-review.png') });
			const [createdResponse] = await Promise.all([
				page.waitForResponse(r => r.url() === runtime.base + '/api/sessions' && r.request().method() === 'POST'),
				page.locator('#qa-submit').click()
			]);
			assert.equal(createdResponse.status(), 201, await createdResponse.text());
			const payload = createdResponse.request().postDataJSON();
			assert.equal(payload.qaPlayerProfile, profile);
			const expectedChecks = responsive ? ['navigation', 'responsive'] : ['navigation'];
			assert.deepEqual(payload.selectedTests, expectedChecks);
			const created = await createdResponse.json();
			const saved = created.hybrid.launchPlan;
			assert.equal(saved.profile, profile);
			assert.equal(saved.maxPages, maxPages);
			assert.deepEqual(saved.checks, expectedChecks);
			assert.deepEqual(saved.suiteIds, responsive ? ['history','dark_mode','i18n','performance'] : []);
			assert.deepEqual(saved.views.map(v => v.key), responsive ? ['chromium:1504x1003:p','chromium:390x844:t'] : ['chromium:1504x1003:p']);
			const route = `${runtime.base}/api/sessions/${created.id}`;
			let result;
			const until = Date.now() + 95_000;
			while (Date.now() < until) {
				result = await (await page.request.get(route)).json();
				if (['done','error','awaiting_input','interrupted'].includes(result.status)) break;
				await new Promise(resolve => setTimeout(resolve, 350));
			}
			assert.equal(result.status, 'done', JSON.stringify(result.hybrid?.limitations));
			assert.equal(result.report.engine.replayEnabled, false);
			const plan = result.report.qaEngine.launchPlan;
			assert.equal(plan.profile, profile);
			assert.equal(plan.maxPages, maxPages);
			assert.deepEqual(plan.checks, expectedChecks);
			assert.deepEqual(plan.views.map(v => v.key), saved.views.map(v => v.key));
			const checks = result.report.qaEngine.plan.scenarios;
			const audited = checks.filter(check => check.unit === 'page');
			assert.equal(audited.length, maxPages);
			assert.equal(result.report.qaEngine.unvisitedPages.length, sections.length + 1 - maxPages);
			assert.deepEqual(checks.filter(check => check.origin === 'suite').map(check => check.unit).sort(), [...saved.suiteIds].sort());
			assert.ok(!checks.some(check => check.unit === 'site'));
			assert.ok(audited.some(check => check.toolEvidence?.navigation?.tested > 0));
			for (const check of audited) {
				assert.ok(!check.toolEvidence?.forms, 'form validation was outside the selection');
				if (responsive) assert.equal(check.toolEvidence?.page_audit?.auditedViews?.length, 2);
				else assert.deepEqual(Object.keys(check.toolEvidence ?? {}), ['navigation']);
			}
			const events = witnesses.slice(before);
			assert.ok(!events.some(event => event.write || event.kind === 'form'));
			assert.deepEqual([...new Set(events.map(event => event.width))].sort(), responsive ? ['1504','390'] : ['1504']);
			await page.goto(runtime.base + '/#/runs/' + created.id + '/results');
			await page.reload();
			const savedPanel = page.locator('#pane-report.is-active details.rs-selections').filter({ hasText: 'Page limit · ' + maxPages });
			await savedPanel.locator('summary').click();
			assert.match(await savedPanel.innerText(), /Surface Laptop 5/);
			if (responsive) assert.match(await savedPanel.innerText(), /Mobile 390×844/);
			await savedPanel.screenshot({ path: path.join(directory, profile + '-saved-scope.png') });
			return { id: created.id, profile, scope, checks: saved.checks, plan, audited: audited.map(check => new URL(check.page).pathname),
				suites: checks.filter(check => check.origin === 'suite').map(check => [check.unit, check.state]), events };
		} finally {
			await page.close();
		}
	}
	const focused = await run('focused', 3, false);
	const audit = await run('site-audit', 5, true);
	assert.deepEqual([...audit.audited].sort(), [...fixedRoutes].sort());
	assert.notDeepEqual([...focused.audited].sort(), [...fixedRoutes.slice(0, 3)].sort());
	assert.ok(questions.some(id => id.startsWith('nav_')), 'JEV received real browser-derived link questions');
	await writeFile(path.join(directory, 'scope-verification.json'), JSON.stringify({ focused, audit }, null, 2));
	t.diagnostic('Browser verification artifacts are in ' + directory);
});
