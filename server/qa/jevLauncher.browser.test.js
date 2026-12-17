import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSqaTestServer, launchSqaTestBrowser } from '../../scripts/sqa-test-runtime.mjs';
import { pageToolsFixture } from '../../scripts/fixtures/qa-page-tools.mjs';

async function serve(t, handler) {
	const server = createServer(handler);
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	t.after(() => { server.closeAllConnections(); server.close(); });
	return 'http://127.0.0.1:' + server.address().port;
}

async function launch(page, base, url, tests, scopes, goal = '') {
	await page.goto(base + '/#/runs');
	await page.waitForFunction(() => document.body.dataset.page && !document.body.dataset.pageLoading);
	if (!await page.locator('#qa-start[open]').count()) await page.click('#sidebar-new-run');
	await page.fill('#qa-target-url', url);
	await page.fill('#qa-goal', goal);
	await page.click('#journey-next');
	if (tests) {
		if (!await page.locator('#qa-customize[open]').count()) await page.click('#qa-customize > summary');
		await page.click('#qa-scope-deselect-all');
		for (const scope of scopes) await page.check('.qa-scope[value="' + scope + '"]');
		await page.click('#qa-deselect-all');
		for (const testId of tests) await page.check('input[name="qa-test"][value="' + testId + '"]');
	}
	if (await page.isVisible('#journey-next')) await page.click('#journey-next');
	await page.locator('#qa-submit:enabled').waitFor();
	const [created] = await Promise.all([
		page.waitForResponse(r => r.url() === base + '/api/sessions' && r.request().method() === 'POST'),
		page.click('#qa-submit')
	]);
	const session = await created.json();
	if (tests) assert.deepEqual([...session.selectedTests].sort(), [...tests].sort());
	if (scopes) assert.deepEqual([...session.scopeSelection].sort(), [...scopes].sort());
	const api = base + '/api/sessions/' + session.id;
	let run;
	for (let i = 0; i < 780; i++) {
		run = await (await page.request.get(api)).json();
		if (['done', 'error', 'interrupted', 'awaiting_input'].includes(run.status)) break;
		await page.waitForTimeout(250);
	}
	assert.equal(run.status, 'done', run.statusDetail);
	return run;
}

test('URL-only launch selects page tools through JEV and retains standard checks', { timeout: 240000 }, t => verifyDefaultLaunch(t, false));
test('URL-only four-page rehearsal reconciles fixture events and over 40 saved outcomes', { timeout: 240000 }, t => verifyDefaultLaunch(t, true));
test('URL-only launcher saves explicit gaps without dispatching tools during a model outage', { timeout: 240000 }, t => verifyDefaultLaunch(t, true, { outage: true }));

async function verifyRehearsalEvidence(page, run, checks, summary) {
	const api = '/api/sessions/' + run.id + '/artifacts';
	const response = await page.request.get(new URL(api, page.url()).href);
	assert.equal(response.status(), 200);
	const artifacts = new Map((await response.json()).artifacts.map(item => [item.artifactId, item]));
	const expected = new Map(checks.map(check => [check.id, check]));
	const seen = new Set();
	const controls = new Set();
	let mobileShots = 0;
	for (const tab of await summary.locator('.rs-filter').all()) {
		await tab.click();
		for (const row of await summary.locator('.rs-row').all()) {
			const id = await row.getAttribute('data-check-id');
			const check = expected.get(id);
			assert.ok(check && !seen.has(id), id);
			seen.add(id);
			const links = check.navigation?.controls ?? [];
			const shots = await row.locator('img.rs-shot, .rs-links a').all();
			assert.equal(shots.length, Number(Boolean(check.artifactId)) + links.length, id);
			if (!shots.length) continue;
			if (!await row.locator('details[open]').count()) await row.locator('summary').click();
			for (const shot of shots) {
				const href = await shot.getAttribute('href');
				const path = href ?? await shot.getAttribute('src');
				const artifactId = path.split('/').at(-1);
				assert.equal(path, api + '/' + artifactId);
				const meta = artifacts.get(artifactId);
				assert.equal(meta?.sessionId, run.id);
				const mobile = id.endsWith(':mobile-layout');
				const viewport = mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 };
				assert.deepEqual(meta.viewport, viewport, id);
				if (mobile) mobileShots++;
				// Standard checks on Help share the discovery dialog. Page tools
				// instead capture evidence for their own check, even when blocked.
				if (['navigation', 'layout', 'scroll'].includes(check.unit)) assert.equal(meta.checkId, id);
				if (href) {
					const control = links.find(item => item.artifactId === artifactId);
					assert.ok(control && !controls.has(artifactId), id);
					controls.add(artifactId);
					assert.equal(meta.controlIndex, control.index);
					assert.equal(meta.label, 'Navigation · ' + control.label);
					assert.equal(await shot.getAttribute('aria-label'), 'Screenshot for ' + control.label + ' in ' + control.section);
				} else {
					assert.equal(artifactId, check.artifactId);
				}
				const pixels = await shot.evaluate(async node => {
					const image = new Image();
					image.src = node.href || node.src;
					await image.decode();
					return [image.naturalWidth, image.naturalHeight];
				});
				const scale = mobile ? 3 : 1;
				assert.deepEqual(pixels, [viewport.width * scale, viewport.height * scale], id);
			}
		}
	}
	assert.equal(seen.size, checks.length);
	assert.equal(controls.size, 4);
	assert.equal(mobileShots, 6);
}

async function verifyDefaultLaunch(t, rehearsal, { outage = false } = {}) {
	const events = [], decisions = [], order = ['forms', 'scroll', 'layout', 'navigation'];
	const target = await serve(t, rehearsal ? pageToolsFixture(event => events.push(event)) : (req, res) => {
		events.push(req.method + ' ' + req.url);
		if (req.url === '/clicked') return res.writeHead(204).end();
		res.setHeader('Content-Type', 'text/html');
		res.end(req.url === '/about' ? `<h1>About</h1><dialog><p>Select a workspace</p><button onclick="fetch('/unsafe')">Continue</button></dialog>
			<script>document.querySelector('dialog').showModal()</script><a href="/behind" onclick="fetch('/unsafe')">More</a>` :
			`<!doctype html><header><a href="/about" onclick="fetch('/clicked',{keepalive:true})">About</a></header>
			<dialog><p>Welcome to the site</p><button type="button" onclick="fetch('/closed');this.parentNode.close()">Close</button></dialog>
			<script>document.querySelector('dialog').showModal()</script>
			<main style="height:2500px"><h1>Home</h1><form method="post" action="/write">
			<label>Email <input name="email" type="email" required></label><button>Save</button></form></main>`);
	});
	const gateway = await serve(t, async (req, res) => {
		let body = '';
		for await (const part of req) body += part;
		const request = JSON.parse(body);
		res.setHeader('Content-Type', 'application/json');
		if (outage) {
			decisions.push(request.messages ? 'reasoner' : 'jev');
			return res.writeHead(503).end('{}');
		}
		if (request.messages) {
			const planning = request.messages[0].content.includes('Plan the order');
			const content = JSON.stringify(planning ? { order } : { summary: 'Fixture report.' });
			return res.end(JSON.stringify({ choices: [{ message: { content } }] }));
		}
		if (!request.questions.tool) return res.end(JSON.stringify({ answers: { g0: { type: 'noul', noul: 0.95 } } }));
		decisions.push(request);
		const criteria = request.questions.tool.criteria;
		const choice = ['navigation_header', 'layout_scroll_document', 'scroll_document', 'forms_main', 'forms_document', 'layout_document'].find(id => criteria[id]);
		res.end(JSON.stringify({ answers: { tool: { type: 'choice', choice } } }));
	});
	const dir = await mkdtemp(join(tmpdir(), 'qa-jev-tools-'));
	const runtime = await createSqaTestServer(dir, { env: {
		QASE_ALLOW_PRIVATE_NETWORK: 'true', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1',
		QASE_QA_REASONER: 'true', QASE_REASONER_BASE_URL: gateway + '/v1', QASE_QA_ASK_CREDENTIALS: 'false', QASE_QA_MAX_PAGES: rehearsal ? '6' : '2',
		QASE_API_KEY: 'fixture', QASE_BASE_URL: gateway + '/v1',
		JEV_API_KEY: 'fixture', QASE_JEV_BASE_URL: gateway + '/decisions', QASE_QA_JEV_CALLS: '18', QASE_QA_JEV_TRIAGE_RESERVE: '1',
		QASE_QA_MAX_SCENARIOS: rehearsal ? '80' : '40'
	} });
	t.after(async () => { await runtime.stop(); await rm(dir, { recursive: true, force: true }); });
	await runtime.start();
	const ui = await launchSqaTestBrowser('chromium');
	t.after(() => ui.close());
	const page = await ui.newPage();
	await page.addLocatorHandler(page.locator('#feedback-modal[open]'), () => page.click('#feedback-close'));
	page.setDefaultTimeout(20000);
	const run = await launch(page, runtime.base, target + (rehearsal ? '/about-first' : '/'));
	const qa = run.report.qaEngine;
	assert.deepEqual(run.selectedTests, ['navigation', 'forms', 'authentication', 'search', 'responsive', 'console_health', 'broken_links', 'media']);
	assert.ok(!run.scopeSelection.includes('browser-compatibility'));
	assert.deepEqual(qa.selectedCoverage.map(item => item.id), run.selectedTests);
	if (outage) {
		assert.equal(run.report.verdict, 'partial');
		assert.equal(qa.plan.toolPriority.source, 'deterministic');
		for (const role of ['reasoner', 'jev']) {
			const count = decisions.filter(item => item === role).length;
			assert.ok(count >= 3 && count <= 4, JSON.stringify(decisions));
			assert.equal(qa.models[role].calls, count);
			assert.equal(qa.models[role].failures, count);
		}
		const missed = qa.plan.scenarios.filter(c => ['forms', 'navigation', 'layout', 'scroll'].includes(c.unit) && c.state !== 'blocked');
		assert.ok(missed.some(c => c.unit === 'navigation'));
		for (const check of missed) {
			assert.equal(check.state, 'inconclusive', check.id);
			assert.match(check.reason, /JEV HTTP 503/);
			assert.equal(check.tested, 0);
			assert.equal(check.toolResult, undefined);
		}
		assert.ok(!events.some(e => /^(POST |GET \/clicked\/|GET \/event\/(invalid|malformed|corrected))/.test(e)));
		assert.ok(qa.plan.scenarios.some(c => c.unit === 'page_audit' && c.tested));
		assert.ok(run.report.notCovered.some(line => line.includes('original check order')));
		assert.ok(run.report.notCovered.some(line => line.includes('for ' + missed.length + ' checks')));
		assert.ok(run.report.notCovered.some(line => line.includes('unavailable for the report')));
		await page.goto(runtime.base + '/#/runs/' + run.id + '/results');
		await page.reload();
		const summary = page.locator('.rs:visible').first();
		await summary.locator('.rs-filter[data-outcome=inconclusive]').click();
		const row = summary.locator('.rs-row[data-check-id="navigation:/about-first"]');
		if (!await row.locator('details[open]').count()) await row.locator('summary').click();
		assert.match(await row.innerText(), /JEV HTTP 503/);
		return;
	}
	const planning = run.hybrid.phases.find(phase => phase.id === 'plan');
	assert.equal(planning.status, 'done', planning.detail);
	assert.equal(run.hybrid.coverage.navigationClicks, rehearsal ? 4 : 1);
	assert.ok(run.hybrid.coverage.interactions >= 1);
	assert.deepEqual(qa.plan.toolPriority, { source: 'reasoner', order });
	assert.equal(qa.tokens.byTask.planning.reasonerCalls, 1);
	assert.equal(qa.tokens.byTask.report.reasonerCalls, 1);
	assert.ok(run.report.summary.includes('QASE recorded ' + qa.plan.scenarios.length + ' checks'));
	assert.ok(run.report.summary.includes(rehearsal ? '3 matched, 0 failed and 1 remains unverified' : '1 matched, 0 failed and 0 remain unverified'));
	assert.doesNotMatch(run.report.summary, /Fixture report/);
	assert.equal(decisions[0].state.preferred, 'forms_document');
	const checks = qa.plan.scenarios;
	const units = checks.map(c => c.unit);
	for (const unit of ['navigation', 'forms', 'layout', 'scroll', 'page_audit', 'links']) assert.ok(units.includes(unit), units.join(', '));
	assert.equal(new Set(checks.map(c => c.id)).size, checks.length);
	assert.equal(qa.tokens.byTask.action.jevCalls, decisions.length);
	assert.ok(decisions.some(r => r.questions.tool.criteria.navigation_header));
	for (const unit of ['navigation', 'forms', 'layout', 'scroll']) {
		const check = checks.find(c => c.unit === unit);
		assert.equal(check.toolResult?.checkId, check.id, JSON.stringify(check));
	}
	const nav = checks.find(c => c.unit === 'navigation');
	if (rehearsal) {
		assert.ok(checks.length > 40, 'Exercise the former Plan display limit');
		assert.equal(run.report.verdict, 'partial');
		assert.equal(nav.state, 'inconclusive');
		assert.equal(nav.navigation.eligible, 4);
		assert.deepEqual(events.filter(e => e.includes('/clicked/')).sort(),
			[1, 2, 3, 4].map(id => 'GET /clicked/' + id));
		assert.deepEqual(nav.navigation.controls.map(c => [c.label, c.actual, c.verdict]), [
			['About us', '/about', 'passed'], ['Contact us', '/about', 'inconclusive'],
			['News', '/news', 'passed'], ['Help', '/help', 'passed']
		]);
		assert.ok(nav.navigation.controls.every(c => c.artifactId && c.status === 200));
		assert.equal(checks.filter(c => c.id === 'page_audit:/about').length, 1);
		assert.ok(events.includes('GET /event/dismissed/1440'));
		for (const size of ['1440x900', '390x844']) assert.ok(events.includes('GET /event/viewport/' + size + '/about-first'));
		assert.equal(checks.find(c => c.id === 'layout:/about-first:mobile-layout')?.state, 'inconclusive');
		assert.deepEqual(events.filter(e => /\/event\/(invalid|malformed|corrected)\//.test(e)).map(e => e.split('/')[2]),
			['invalid', 'malformed', 'invalid', 'corrected']);
	} else {
		assert.equal(nav.state, 'passed', JSON.stringify(nav));
		assert.equal(nav.navigation.controls.length, 1);
		assert.ok(events.includes('GET /closed'));
		assert.ok(!events.includes('GET /unsafe'));
		assert.equal(events.filter(e => e === 'GET /clicked').length, 1, events.join(', '));
	}
	const email = checks.find(c => c.unit === 'forms');
	assert.equal(email.state, 'passed', JSON.stringify(email));
	assert.match(email.evidence.join(' '), /Empty email.*Malformed email.*Corrected email cleared/);
	const blocked = checks.find(c => c.id === (rehearsal ? 'navigation:/help' : 'navigation:/about'));
	assert.equal(blocked?.state, 'blocked', JSON.stringify(blocked));
	assert.ok(blocked.artifactId);
	assert.ok(!run.findings.some(item => item.scenarioIds?.includes(blocked.id)));
	await page.goto(runtime.base + '/#/runs/' + run.id + '/results');
	await page.reload();
	const summary = page.locator('.rs:visible').first();
	await summary.waitFor();
	const panel = summary.locator('.rs-selections');
	assert.doesNotMatch(await panel.locator(':scope > summary').innerText(), /0 with gaps/);
	await panel.locator(':scope > summary').click();
	assert.deepEqual(await panel.locator('.rs-selection').evaluateAll(rows => rows.map(row => row.dataset.testId)), run.selectedTests);
	const related = panel.locator('[data-test-id="forms"]');
	await related.locator('summary').click();
	await related.locator('button').first().click();
	assert.ok(await summary.locator('.rs-row[data-check-id="' + email.id + '"] details[open]').count());
	await panel.locator(':scope > summary').click();
	const expected = checks.map(c => [c.id, c.state]).sort();
	const observed = [];
	for (const tab of await summary.locator('.rs-filter').all()) {
		await tab.click();
		observed.push(...await summary.locator('.rs-row').evaluateAll(rows => rows.map(el => [el.dataset.checkId, el.dataset.outcome])));
	}
	assert.deepEqual(observed.sort(), expected);
	if (rehearsal) await verifyRehearsalEvidence(page, run, checks, summary);
	await summary.locator('.rs-filter[data-outcome=blocked]').click();
	const row = summary.locator('.rs-row[data-check-id="' + blocked.id + '"]');
	await row.locator('summary').click();
	assert.match(await row.innerText(), /dialog covers/);
	assert.ok((await row.locator('img').getAttribute('src')).endsWith('/' + blocked.artifactId));
	await page.reload();
	// Plan is visible in the initial HTML. Wait for the saved Results route
	// to finish selecting its tab before switching away from it.
	await summary.waitFor();
	await page.locator('#tab-plan').click();
	// The dashboard can replace the plan card between a visibility wait and
	// evaluateAll. Resolve the visible card and read all rows in one operation.
	const plan = page.locator('.qx-scenarios:visible');
	const snapshot = await plan.evaluate(card => Array.from(card.querySelectorAll('.qx-row'), el => [el.dataset.checkId, el.dataset.state]));
	assert.deepEqual(snapshot.sort(), expected);
	assert.ok(!events.some(e => e.startsWith('POST ')), events.join(', '));
}

test('normal QA launcher routes navigation to JEV and links the observed destination to Results', { timeout: 260000 }, async t => {
	const events = [], decisions = [];
	let choice;
	const target = await serve(t, (req, res) => {
		if (req.url !== '/favicon.ico') events.push(req.method + ' ' + req.url);
		res.setHeader('Content-Type', 'text/html');
		const titles = { '/about': 'About us', '/contact': 'Contact us', '/help': 'Help', '/news': 'News' };
		if (titles[req.url]) return res.end('<h1>' + titles[req.url] + '</h1>');
		if (req.url.startsWith('/clicked/')) return res.writeHead(204).end();
		const link = (path, label, key) => `<a href="${path}" onclick="fetch('/clicked/${key}',{keepalive:true})">${label}</a>`;
		const about = link('/about', 'About us', 'about');
		const contact = link(req.url === '/right' ? '/contact' : '/about', 'Contact us', 'contact');
		res.end(`<h1>Home</h1><header><a href="/logout">Log out</a>
			${req.url === '/about-first' ? about + contact : contact + about}</header><main>${link('/news', 'News', 'news')}</main>
			<form action="/search"><input name="q"><button>Search</button></form><footer>${link('/help', 'Help', 'help')}</footer>`);
	});
	const gateway = await serve(t, async (req, res) => {
		let body = '';
		for await (const part of req) body += part;
		const request = JSON.parse(body);
		decisions.push(request);
		res.setHeader('Content-Type', 'application/json');
		res.end(JSON.stringify({ answers: { tool: { type: 'choice', choice } } }));
	});
	const dir = await mkdtemp(join(tmpdir(), 'qa-jev-launch-'));
	const runtime = await createSqaTestServer(dir, { env: {
		QASE_ALLOW_PRIVATE_NETWORK: 'true', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1',
		QASE_QA_REASONER: 'false', QASE_QA_ASK_CREDENTIALS: 'false', QASE_QA_MAX_PAGES: '6',
		QASE_API_KEY: 'fixture', QASE_BASE_URL: gateway + '/v1',
		JEV_API_KEY: 'fixture', QASE_JEV_BASE_URL: gateway + '/decisions', QASE_QA_JEV_CALLS: '2', QASE_QA_JEV_TRIAGE_RESERVE: '1'
	} });
	t.after(async () => { await runtime.stop(); await rm(dir, { recursive: true, force: true }); });
	await runtime.start();
	const ui = await launchSqaTestBrowser('chromium');
	t.after(() => ui.close());
	const page = await ui.newPage();
	await page.addLocatorHandler(page.locator('#feedback-modal[open]'), () => page.click('#feedback-close'));
	page.setDefaultTimeout(20000);
	const errors = [];
	page.on('pageerror', err => errors.push(err.message));
	for (const [path, goal, expectedState] of [
		['/wrong', 'Contact us -> /contact', 'failed'],
		['/right', '', 'passed'],
		['/about-first', '', 'inconclusive'],
		['/contact-first', '', 'inconclusive'],
		['/invalid', '', 'inconclusive']
	]) {
		events.length = decisions.length = 0;
		choice = path === '/invalid' ? 'navigation_invented' : 'navigation_header';
		const run = await launch(page, runtime.base, target + path, ['navigation'], ['navigation'], goal);
		const session = run;
		const qa = run.report.qaEngine;
		assert.equal(qa.plan.scenarios.length, 1);
		const [check] = qa.plan.scenarios;
		assert.equal(check.id, 'navigation:' + path);
		assert.deepEqual(run.hybrid.plan.scenarios.map(item => item.id), [check.id]);
		assert.equal(qa.capabilityMatrix.length, 1);
		assert.equal(check.state, expectedState, JSON.stringify(check));
		assert.equal(qa.tokens.byTask.action.jevCalls, 1);
		assert.equal(decisions.length, 1);
		assert.ok(decisions[0].questions.tool.criteria.navigation_header);
		assert.doesNotMatch(JSON.stringify(decisions), /Contact us|127\.0\.0\.1/);
		assert.ok(events.every(event => event.startsWith('GET /clicked/') || ['GET ' + path, 'GET /contact', 'GET /about', 'GET /news', 'GET /help'].includes(event)), events.join(', '));
		const clicks = events.filter(event => event.startsWith('GET /clicked/')).map(e => e.split('/').at(-1)).sort();
		assert.equal(run.hybrid.coverage.navigationClicks, clicks.length);
		assert.equal(run.hybrid.coverage.interactions, clicks.length);
		assert.deepEqual(clicks, path === '/invalid' ? [] : path === '/wrong' ? ['contact'] : ['about', 'contact', 'help', 'news']);
		if (path === '/wrong') assert.ok(!events.includes('GET /help'));
		assert.equal(run.findings.length, path === '/wrong' ? 1 : 0);
		assert.equal(run.report.covered.length, expectedState === 'inconclusive' ? 0 : 1);
		assert.equal(run.report.verdict, { failed: 'fail', passed: 'pass', inconclusive: 'partial' }[expectedState], JSON.stringify({path,notCovered:run.report.notCovered,gate:qa.gate, limitations:qa.limitations}));
		const capability = qa.capabilityMatrix.find(item => item.id === 'navigation');
		assert.equal(capability.state, expectedState);
		assert.equal(qa.capabilityMatrix.filter(item => item.state === 'passed').length, path === '/right' ? 1 : 0);
		if (path === '/wrong') {
			assert.ok(run.findings[0].scenarioIds.includes(check.id));
			assert.equal(run.findings[0].artifactId, check.artifactId);
			assert.match(run.findings[0].expected, /\/contact/);
			assert.match(run.findings[0].actual, /\/about.*HTTP 200.*About us/);
		}
		await page.goto(runtime.base + '/#/runs/' + session.id + '/results');
		await page.reload();
		const row = page.locator('.rs-row[data-check-id="' + check.id + '"]').first();
		await row.locator('summary').waitFor();
		if (!await row.locator('details[open]').count()) await row.locator('summary').click();
		if (path === '/wrong') assert.match(await row.innerText(), /Expected.*contact[\s\S]*Observed.*about/);
		if (path === '/about-first') {
			const group = page.locator('.rs-review').first();
			await group.locator('summary').click();
			await group.locator('button').first().click();
			assert.ok(await row.locator('details[open]').count());
		}
		if (path === '/invalid') {
			assert.equal(check.tested, 0);
			assert.match(await row.innerText(), /valid tool selection/);
		} else {
			assert.equal(check.navigation.runId, run.id);
			assert.equal(check.navigation.checkId, check.id);
			assert.equal(check.navigation.section, 'header');
			assert.equal(qa.applicationGraph.transitions, path === '/wrong' ? 1 : path === '/right' ? 4 : 3);
			if (path !== '/wrong') {
				assert.equal(check.navigation.controls.length, 4);
				assert.equal(await row.locator('.rs-links li').count(), 4);
				assert.equal(await row.locator('.rs-links a').count(), 4);
				for (const control of check.navigation.controls) {
					const link = row.getByRole('link', { name: 'Screenshot for ' + control.label + ' in ' + control.section, exact: true });
					const href = await link.getAttribute('href');
					assert.equal(href, '/api/sessions/' + run.id + '/artifacts/' + control.artifactId);
					assert.ok((await page.request.get(runtime.base + href)).ok());
				}
			}
			assert.match(await row.innerText(), /JEV selected header/);
			assert.match(await row.innerText(), path === '/right' ? /Opened \/contact/ : /About us/);
			const image = row.locator('.rs-shot');
			await image.scrollIntoViewIfNeeded();
			assert.ok((await image.getAttribute('src')).includes('/' + session.id + '/artifacts/' + check.artifactId));
			assert.ok(await image.evaluate(async img => { await img.decode(); return img.naturalWidth > 0; }));
		}
	}
	assert.deepEqual(errors, []);
});

test('launcher runs only saved tools, with per-check evidence and browser witnesses', { timeout: 210000 }, async t => {
	const events = [], decisions = [];
	const target = await serve(t, (req, res) => {
		events.push(req.method + ' ' + req.url);
		if (req.url.startsWith('/event')) return res.writeHead(204).end();
		res.setHeader('Content-Type', 'text/html');
		if (req.url === '/outside') return res.end('<!doctype html><h1>Unselected link</h1>');
		res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
			<header><a href="/outside">Unselected link</a></header>
			<main style="height:2500px"><h1>Contact</h1>
				<form method="post" action="/write"><label>Reference <input name="private_reference" required oninvalid="note('invalid')"></label><button>Save</button></form>
				<form action="/search"><input required type="search" oninvalid="note('search')"></form>
				${req.url === '/overflow' ? '<div style="width:2000px">Wide</div>' : ''}
			</main>
			<script>
				// On oversized pages mobile innerWidth may exceed the layout viewport.
				function note(key) { fetch('/event/' + key + '/' + document.documentElement.clientWidth, { keepalive:true }); }
				note('load');
				addEventListener('scroll', () => {
					if (scrollY > 0 && scrollY + innerHeight >= document.scrollingElement.scrollHeight - 1) note('bottom');
					if (scrollY === 0) note('restored');
				});
			</script>`);
	});
	const gateway = await serve(t, async (req, res) => {
		let body = '';
		for await (const part of req) body += part;
		const request = JSON.parse(body);
		res.setHeader('Content-Type', 'application/json');
		if (!request.questions.tool) return res.end(JSON.stringify({ answers: { g0: { type: 'noul', noul: 0.95 } } }));
		decisions.push(request);
		const criteria = request.questions.tool.criteria;
		const choice = ['navigation_header', 'layout_scroll_document', 'scroll_document', 'forms_main', 'layout_document'].find(id => criteria[id]);
		res.end(JSON.stringify({ answers: { tool: { type: 'choice', choice } } }));
	});
	const dir = await mkdtemp(join(tmpdir(), 'qa-jev-tools-'));
	const runtime = await createSqaTestServer(dir, { env: {
		QASE_ALLOW_PRIVATE_NETWORK: 'true', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1',
		QASE_QA_REASONER: 'false', QASE_QA_ASK_CREDENTIALS: 'false', QASE_QA_MAX_PAGES: '2',
		QASE_API_KEY: 'fixture', QASE_BASE_URL: gateway + '/v1',
		JEV_API_KEY: 'fixture', QASE_JEV_BASE_URL: gateway + '/decisions', QASE_QA_JEV_CALLS: '7', QASE_QA_JEV_TRIAGE_RESERVE: '1',
		QASE_QA_MAX_SCENARIOS: '6'
	} });
	t.after(async () => { await runtime.stop(); await rm(dir, { recursive: true, force: true }); });
	await runtime.start();
	const ui = await launchSqaTestBrowser('chromium');
	t.after(() => ui.close());
	const page = await ui.newPage();
	await page.addLocatorHandler(page.locator('#feedback-modal[open]'), () => page.click('#feedback-close'));
	page.setDefaultTimeout(20000);
	const run = await launch(page, runtime.base, target + '/mixed', ['forms', 'responsive'], ['forms', 'desktop-layout']);
	const qa = run.report.qaEngine;
	const checks = qa.plan.scenarios;
	assert.equal(run.report.verdict, 'pass', JSON.stringify(checks));
	assert.equal(qa.tokens.byTask.action.jevCalls, 2);
	assert.deepEqual(decisions.map(r => Object.keys(r.questions.tool.criteria).sort()), [
		['forms_main', 'layout_scroll_document', 'skip'], ['forms_main', 'skip']
	]);
	assert.doesNotMatch(JSON.stringify(decisions), /private_reference|127\.0\.0\.1|Unselected link/);
	assert.equal(events.filter(e => e.includes('/invalid/')).length, 1, JSON.stringify(events));
	assert.equal(events.filter(e => e.includes('/bottom/')).length, 1, JSON.stringify(events));
	assert.equal(events.filter(e => e.includes('/restored/')).length, 1);
	assert.equal(events.filter(e => e.includes('/load/')).length, 4, JSON.stringify(events));
	assert.match(checks.find(c => c.unit === 'scroll').toolResult.actual, /0 → 1\d{3} → 0 CSS px/);
	assert.ok(events.every(e => /^GET \/(mixed|favicon.ico|event\/(load|invalid|bottom|restored)\/1440)$/.test(e)), JSON.stringify(events));
	assert.deepEqual(checks.map(c => c.unit).sort(), ['forms', 'layout', 'scroll']);
	assert.deepEqual(run.hybrid.plan.scenarios.map(c => c.id), checks.map(c => c.id));
	await page.goto(runtime.base + '/#/runs/' + run.id + '/results');
	await page.reload();
	for (const check of checks) {
		assert.equal(check.state, 'passed');
		assert.equal(check.toolResult.runId, run.id);
		assert.equal(check.toolResult.checkId, check.id);
		assert.equal(check.toolResult.tool, check.unit);
		assert.equal(check.toolResult.viewport.width, 1440);
		const row = page.locator('.rs-row[data-check-id="' + check.id + '"]').first();
		await row.locator('summary').waitFor();
		if (!await row.locator('details[open]').count()) await row.locator('summary').click();
		assert.ok((await row.innerText()).includes(check.toolResult.actual));
		const image = row.locator('img.rs-shot');
		await image.scrollIntoViewIfNeeded();
		assert.ok((await image.getAttribute('src')).includes('/' + run.id + '/artifacts/' + check.artifactId));
		await image.evaluate(img => img.decode());
	}
	events.length = decisions.length = 0;
	const mobile = await launch(page, runtime.base, target + '/overflow', ['responsive'], ['mobile-layout'], 'Only test layout');
	assert.equal(mobile.report.qaEngine.plan.scenarios.length, 1);
	const [layout] = mobile.report.qaEngine.plan.scenarios;
	assert.equal(layout.toolResult.viewport.width, 390);
	const loads = events.filter(event => event.includes('/load/'));
	assert.ok(loads.length && loads.every(event => event.endsWith('/390')), JSON.stringify(events));
	assert.equal(layout.state, 'failed', JSON.stringify(layout));
	assert.ok(mobile.findings.some(f => f.scenarioIds.includes(layout.id) && f.artifactId === layout.artifactId));
	assert.equal(decisions.length, 1);
	assert.deepEqual(Object.keys(decisions[0].questions.tool.criteria), ['layout_document', 'skip']);
	assert.ok(!events.some(event => /invalid|bottom|restored|write|search|outside/.test(event)), JSON.stringify(events));

	events.length = decisions.length = 0;
	const combined = await launch(page, runtime.base, target + '/mixed', ['navigation', 'forms', 'responsive'],
		['navigation', 'forms', 'desktop-layout']);
	const report = combined.report.qaEngine;
	const all = report.plan.scenarios;
	assert.deepEqual(all.map(check => check.id).sort(), [
		'forms:/mixed', 'layout:/mixed:desktop-layout', 'layout:/outside:desktop-layout', 'navigation:/mixed',
		'scroll:/mixed:desktop-layout', 'scroll:/outside:desktop-layout'
	], JSON.stringify(all.map(c => [c.id, c.state, c.reason])));
	assert.equal(report.applicationGraph.transitions, 1);
	assert.equal(decisions.length, 4);
	assert.equal(decisions[0].state.preferred, 'navigation_header');
	assert.ok(all.every(check => check.toolResult?.checkId === check.id && check.toolResult.runId === combined.id));
	assert.ok(all.every(check => check.state === (check.id === 'scroll:/outside:desktop-layout' ? 'not_applicable' : 'passed')),
		JSON.stringify(all.map(c => [c.id, c.state, c.reason])));
	assert.equal(events.filter(e => e.includes('/invalid/')).length, 1);
	assert.ok(!events.some(event => /write|search|POST/.test(event)), JSON.stringify(events));
});

test('scope guidance preserves browser, access, and edits when reviewing a launch', { timeout: 90000 }, async t => {
	const dir = await mkdtemp(join(tmpdir(), 'qa-launch-scope-'));
	const runtime = await createSqaTestServer(dir, { env: { QASE_API_KEY: 'fixture' } });
	t.after(async () => { await runtime.stop(); await rm(dir, { recursive: true, force: true }); });
	await runtime.start();
	const browser = await launchSqaTestBrowser('chromium');
	t.after(() => browser.close());
	const page = await browser.newPage();
	await page.addLocatorHandler(page.locator('#feedback-modal[open]'), () => page.click('#feedback-close'));
	await page.goto(runtime.base + '/#/runs');
	await page.waitForFunction(() => document.body.dataset.page && !document.body.dataset.pageLoading);
	if (!await page.locator('#qa-start[open]').count()) await page.click('#sidebar-new-run');
	await page.fill('#qa-target-url', 'https://example.com/');
	await page.locator('.qa-launch-options > summary').click();
	const account = { username: 'scope-test@example.test', password: 'fixture-password', authorized: true };
	await page.fill('#qa-account-username', account.username);
	await page.fill('#qa-account-password', account.password);
	await page.check('#qa-account-consent');
	await page.check('#qa-allow-test-writes');
	await page.click('#journey-next');
	await page.click('#journey-custom');
	await page.click('[data-picker-focus="browser-firefox"]');
	await page.fill('#qa-matrix-search', 'Surface Laptop 5');
	await page.locator('.mp-device').filter({ hasText: 'Surface Laptop 5' }).first().click();
	await page.click('#journey-back');
	await page.fill('#qa-goal', 'Only test navigation');
	await page.click('#journey-next');
	if (!await page.locator('#qa-customize[open]').count()) await page.click('#qa-customize > summary');
	assert.deepEqual(await page.locator('input[name="qa-test"]:checked').evaluateAll(inputs => inputs.map(input => input.value)), ['navigation']);
	await page.check('input[name="qa-test"][value="forms"]');
	assert.equal(await page.isChecked('.qa-scope[value="forms"]'), true);
	await page.click('#journey-back');
	await page.fill('#qa-goal', 'Only test navigation.');
	await page.click('#journey-next');
	await page.click('#journey-next');
	assert.equal(await page.locator('#journey-review-checks').innerText(), 'Navigation & links, Forms & validation');
	assert.equal(await page.locator('#journey-review-goal-row').isVisible(), false);
	assert.match(await page.locator('#journey-review-devices').innerText(), /Firefox.*Surface Laptop 5/);
	assert.match(await page.locator('#journey-review-access').innerText(), /Test account provided.*marked test records/);
	await page.route(runtime.base + '/api/sessions', route => route.fulfill({ status: 400, json: { error: 'Captured test request' } }));
	const [request] = await Promise.all([
		page.waitForRequest(req => req.url() === runtime.base + '/api/sessions' && req.method() === 'POST'),
		page.click('#qa-submit')
	]);
	const body = request.postDataJSON();
	assert.deepEqual(body.selectedTests, ['navigation', 'forms']);
	assert.deepEqual([...body.scopeSelection].sort(), ['forms', 'navigation']);
	assert.equal(body.engine, 'firefox');
	assert.match(body.environmentId, /SURFLAP5/);
	assert.equal(body.allowTestWrites, true);
	assert.deepEqual(body.testAccount, account);
});
