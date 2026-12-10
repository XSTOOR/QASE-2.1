import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { createSqaTestServer } from '../../scripts/sqa-test-runtime.mjs';
import { QA_STANDARD_TESTS } from '../qaTestCatalog.js';
import { createQaState, runQaEngine } from './engine.js';
import { qaModelSettings } from './models.js';
import { getDevice } from '../environmentCatalog.js';
import { openResults } from '../../scripts/fixtures/qa-results.mjs';

const defaults = ['navigation', 'forms', 'authentication', 'search', 'responsive', 'console_health', 'broken_links', 'media'];
const defaultScope = ['desktop-layout', 'mobile-layout', 'ui-consistency', 'content-validation', 'forms', 'console-errors', 'navigation', 'accessibility'];
const screenshots = process.env.QASE_PHASE43_SCREENSHOTS;
async function capture(page, name) {
	if (screenshots) await page.screenshot({path:path.join(screenshots, name + '.png')});
}

test('launcher preserves signed-in access when applying suggested checks', async t => {
	const directory = await mkdtemp(path.join(tmpdir(), 'qase-launch-preview-'));
	const model = createServer((_req,res) => res.writeHead(200,{'content-type':'application/json'}).end('{"data":[{"id":"local-test"}]}'));
	await new Promise(resolve => model.listen(0,'127.0.0.1',resolve));
	t.after(() => { model.closeAllConnections(); model.close(); });
	const runtime = await createSqaTestServer(directory, {env:{QASE_API_KEY:'local-test', QASE_PROVIDER:'custom',
		QASE_MODEL:'local-test',QASE_BASE_URL:'http://127.0.0.1:'+model.address().port+'/v1'}});
	t.after(async () => { await runtime.stop(); await rm(directory,{recursive:true,force:true}); });
	await runtime.start();
	const browser = await chromium.launch();
	t.after(() => browser.close());
	for (const width of [1440,390]) await t.test(width + ' px', async t => {
		const page = await browser.newPage({viewport:{width,height:940}});
		t.after(() => page.close());
		// Inspect the real creation request without running the signed-in workflow.
		await page.route('**/api/sessions/*/message', route => route.fulfill({json:{ok:true}}));
		await page.goto(runtime.base + '/#/runs/new');
		await page.locator('#qa-demo-fill').click();
		const demoUrl = await page.locator('#qa-target-url').inputValue();
		assert.ok(demoUrl.startsWith('http'));
		assert.equal(await page.locator('#qa-launch-profile').inputValue(), 'standard');
		await page.locator('#qa-target-url').fill(runtime.base + '/');
		await page.waitForFunction(() => !document.querySelector('#qa-submit').disabled);
		await page.locator('#journey-next').click();
		await page.locator('#journey-custom').click();
		await page.getByLabel('Filter operating system').selectOption('windows');
		await page.getByLabel('Filter device type').selectOption('desktop');
		await page.locator('.mp-device').filter({hasText:'Surface Laptop 5'}).first().click();
		await page.locator('.mp-browser').filter({hasText:/Edge/}).click();
		await page.locator('#journey-back').click();
		await page.locator('#qa-access-mode').selectOption('signed-in');
		const browserBefore = await page.locator('#qa-launch-browser').innerText();
		await page.locator('#qa-public-smoke').click();
		const access = await page.locator('#qa-access-mode').inputValue();
		t.diagnostic(JSON.stringify({width, before:'signed-in', after:access, browser:browserBefore}));
		assert.equal(access, 'signed-in');
		assert.equal(await page.locator('#qa-launch-browser').innerText(), browserBefore);
		assert.equal(await page.locator('#qa-launch-profile').isVisible(), false);
		await capture(page,'launcher-'+width);
		await page.getByText('Advanced options',{exact:true}).click();
		await page.locator('#qa-launch-profile').selectOption('demo');
		assert.match(await page.locator('#qa-run-limits').innerText(), /reasoning calls.*JEV calls/);
		await page.locator('#qa-demo-fill').click();
		assert.equal(await page.locator('#qa-target-url').inputValue(), demoUrl);
		assert.equal(await page.locator('#qa-launch-profile').inputValue(),'demo');
		await page.locator('#qa-target-url').fill(runtime.base + '/');
		await page.locator('#qa-run-limits').scrollIntoViewIfNeeded();
		await capture(page,'advanced-'+width);
		await page.locator('#journey-next').click();
		await page.locator('#journey-next').click();
		const preview = await page.locator('.journey-review-card').innerText();
		assert.match(preview,/signed-in workflow/i);
		assert.match(preview,/Edge 124 · Surface Laptop 5/);
		await capture(page,'signed-in-preview-'+width);
		const launched = page.waitForResponse(r => r.url() === runtime.base+'/api/sessions' && r.request().method() === 'POST');
		await page.locator('#qa-submit').click();
		const response = await launched;
		assert.equal(response.status(),201);
		const {accessMode,environmentId,selectedTests,launchProfile} = response.request().postDataJSON();
		assert.equal(accessMode,'signed-in');
		assert.equal(launchProfile,'demo');
		assert.deepEqual(selectedTests,['navigation','responsive','console_health','broken_links','media']);
		const {id} = await response.json();
		const saved = await (await page.request.get(runtime.base+'/api/sessions/'+id)).json();
		assert.equal(saved.hybrid.accessMode,'signed-in');
		assert.equal(saved.hybrid.launchProfile,'demo');
		assert.equal(saved.environmentSnapshot.envId,environmentId);
		assert.equal(saved.environmentSnapshot.browser,'Edge');
		t.diagnostic(JSON.stringify({id,width,accessMode,environmentId,selectedTests,launchProfile}));
		const urlOnly = await browser.newPage({viewport:{width,height:940}});
		t.after(() => urlOnly.close());
		await urlOnly.route('**/api/sessions/*/message', route => route.fulfill({json:{ok:true}}));
		await urlOnly.goto(runtime.base + '/#/runs/new');
		await urlOnly.locator('#qa-target-url').fill(runtime.base+'/');
		await urlOnly.waitForFunction(() => !document.querySelector('#qa-submit').disabled);
		assert.equal(await urlOnly.locator('#qa-launch-profile').isVisible(),false);
		await capture(urlOnly,'url-only-'+width);
		const created = urlOnly.waitForResponse(r => r.url() === runtime.base+'/api/sessions' && r.request().method() === 'POST');
		await urlOnly.locator('#qa-submit').click();
		const urlOnlyResponse = await created;
		assert.equal(urlOnlyResponse.status(),201);
		const {selectedTests:defaultChecks, launchProfile:defaultProfile, accessMode:defaultAccess} = urlOnlyResponse.request().postDataJSON();
		assert.deepEqual(defaultChecks,defaults);
		assert.equal(defaultProfile,'standard');
		assert.equal(defaultAccess,'auto');
	});
});
const cases = [
	{ name: 'Windows navigation only', goal: 'Only test navigation', expected: ['navigation'] },
	{ name: 'Windows with responsive coverage', goal: 'Test navigation and responsive coverage', expected: ['navigation','responsive'] },
	{ name: 'Windows with mobile layout only', goal: 'Test navigation and responsive coverage', mobileLayoutOnly:true, expected: ['navigation','responsive'] },
	{ name: 'Remove responsive coverage', goal: 'Test navigation and responsive coverage', removeLayout: true, expected: ['navigation'] },
	{ name: 'Android phone navigation only', goal: 'Only test navigation', device: 'mobile', expected: ['navigation'] },
	{ name: 'Android tablet navigation only', goal: 'Only test navigation', device: 'tablet', expected: ['navigation'] },
	{ name: 'Navigation and forms', goal: 'Test navigation and forms', expected: ['navigation', 'forms'] },
	{ name: 'Remove forms', goal: 'Test navigation and forms', remove: true, expected: ['navigation'] },
	{ name: 'URL only', goal: '', expected: defaults }
];

async function publishedRun(page, base, id) {
	const deadline = Date.now() + 90000;
	while (Date.now() < deadline) {
		const saved = await (await page.request.get(base + '/api/sessions/' + id)).json();
		if (saved.report && saved.status === 'done') return saved;
		await new Promise(resolve => setTimeout(resolve, 500));
	}
	assert.fail('Timed out waiting for the completed QA run ' + id);
}

test('QA launch preview, request and saved plan', async t => {
	const directory = await mkdtemp(path.join(tmpdir(), 'qase-launch-scope-'));
	const events = [];
	const reloads = [];
	const samplesByRun = new Map();
	const expectedByRun = new Map();
	const telemetry = `<meta name="viewport" content="width=device-width,initial-scale=1"><script>
		function measure(type){
			const trace = {...window.__qaViewportTrace,url:location.href,event:type,w:innerWidth,h:innerHeight,
				visual:[visualViewport.width,visualViewport.height,visualViewport.scale],screen:[screen.width,screen.height],
				dpr:devicePixelRatio,visibility:document.visibilityState,ts:performance.timeOrigin+performance.now()};
			fetch('/size?trace='+encodeURIComponent(JSON.stringify(trace)),{keepalive:true});
		}
		for(const type of ['load','resize','click','input']) addEventListener(type,()=>measure(type),true);
	</script>`;
	let retryWitness = '';
	const fixture = createServer(async (req, res) => {
		const url = new URL(req.url, 'http://localhost');
		if (url.pathname === '/size') {
			const trace = JSON.parse(url.searchParams.get('trace'));
			if (!samplesByRun.has(trace.runId)) samplesByRun.set(trace.runId, []);
			samplesByRun.get(trace.runId).push({...trace, size:trace.w+'×'+trace.h});
			if (process.env.QASE_TRACE_FIXTURE_EVENTS === 'true') console.log('viewport-event', JSON.stringify(trace));
			return res.writeHead(204).end();
		}
		if (url.searchParams.has('q')) events.push(url.searchParams.get('q').includes('<i ') ? 'security-probe' : 'search-query');
		if (url.pathname === '/event') {
			events.push(url.searchParams.get('name'));
			if (url.searchParams.get('name') === 'reload') reloads.push({runId:url.searchParams.get('runId'), value:url.searchParams.get('value')});
			return res.writeHead(204).end();
		}
		if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'local-test' }] }));
		if (req.url === '/jev') {
			let body = '';
			for await (const chunk of req) body += chunk;
			const answers = {};
			for (const [id, q] of Object.entries(JSON.parse(body).questions)) {
				if (q.type === 'choice') answers[id] = { type:'choice', choice:Object.keys(q.criteria)[0] };
				if (q.type === 'noul') answers[id] = { type:'noul', noul:q.instructions.includes('state.reload_changed') ? 1 : 0 };
				if (q.type === 'score') answers[id] = { type:'score', score:1 };
			}
			return res.end(JSON.stringify({ answers }));
		}
		if (req.url === '/v1/chat/completions') {
			let body = '';
			for await (const chunk of req) body += chunk;
			const request = JSON.parse(body);
			const message = { role:'assistant', content:'{"journeys":[],"issues":[]}' };
			if (request.tools) {
				const turns = request.messages.filter(m => m.role === 'assistant').length;
				const schedule = [['type','Email'], ['click','Menu'], ['click','About']];
				const [name, label] = schedule[turns] ?? ['finish',''];
				const observation = request.messages.filter(m => typeof m.content === 'string').map(m => m.content).join('\n');
				const ref = [...observation.matchAll(/(e\d+) [^\n"]* "([^"]+)"/g)].filter(match => match[2] === label).at(-1)?.[1];
				message.tool_calls = [{ id:'proposal-' + turns, type:'function', function:{ name,
					arguments:JSON.stringify(name === 'type' ? {ref,text:'fixture'} : name === 'click' ? {ref,expect:'Navigate'} : {summary:'Done'}) }}];
				message.content = null;
			}
			return res.end(JSON.stringify({ model:'local-test', choices:[{message,finish_reason:message.tool_calls ? 'tool_calls' : 'stop'}] }));
		}
		res.setHeader('content-type', 'text/html');
		if (url.pathname === '/about') return res.end(telemetry+'<title>About</title><main><h1>About the directory</h1></main>');
		res.end(`${telemetry}<title>Directory</title><nav><button type="button" aria-expanded="false" aria-controls="links"
			onclick="const panel=document.getElementById('links');panel.hidden=!panel.hidden;this.setAttribute('aria-expanded',!panel.hidden);record('menu')">Menu</button>
			<span id="links" hidden><a href="/about" onclick="record('link')">About</a></span></nav>
			<main><h1>Directory</h1><form id="contact"><label>Email <input type="email" required></label><button>Validate</button></form>
			<form id="search" role="search"><label>Search <input type="search" name="q"></label></form>
			<button form="search">Find</button></main>
			<script>if(performance.getEntriesByType('navigation')[0]?.type==='reload'){document.querySelector('h1').textContent='${retryWitness || 'Reloaded directory'}';record('reload')}
			function record(name){fetch('/event?'+new URLSearchParams({name,runId:window.__qaViewportTrace?.runId,value:document.querySelector('h1').textContent}),{keepalive:true})}
			document.addEventListener('input',e=>record(e.target.form.id+'-input'));
			document.addEventListener('invalid',e=>record(e.target.form.id+'-validation'),true);
			document.addEventListener('submit',e=>{if(e.target.id!=='search')e.preventDefault();record(e.target.id+'-submit')})</script>`);
	});
	await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
	const target = 'http://127.0.0.1:' + fixture.address().port;
	const env = {
		QASE_PROVIDER: 'custom', QASE_API_KEY: 'local-test', QASE_MODEL: 'local-test', QASE_BASE_URL: target + '/v1',
		QASE_JEV_BASE_URL: target + '/jev', QASE_REASONER_BASE_URL: target + '/v1', QASE_REASONER_MODEL: 'local-test', QASE_ALLOW_PRIVATE_NETWORK: 'true',
		QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1', QASE_QA_MAX_PAGES: '1', QASE_QA_MAX_SCENARIOS: '3', QASE_QA_UI_SCREENS: '1',
		QASE_QA_LAYOUT_ANALYSIS:'true', QASE_LAYOUT_RESPONSIVE:'true', QASE_TEST_VIEWPORT_TRACE:'true'
	};
	const runtime = await createSqaTestServer(directory, { env });
	t.after(async () => {
		await runtime.stop();
		await new Promise(resolve => fixture.close(resolve));
		await rm(directory, { recursive: true, force: true, maxRetries: 4 });
		// Recheck after the fixture closes so late keepalive events count against their originating run.
		for (const [id, samples] of samplesByRun) {
			for (const sample of samples) {
				assert.ok(expectedByRun.get(id)?.includes(sample.size), JSON.stringify(sample));
				assert.equal(sample.size, sample.configured.width+'×'+sample.configured.height, JSON.stringify(sample));
			}
		}
	});
	await runtime.start();
	const browser = await chromium.launch();
	t.after(() => browser.close());
	for (const { name, goal, remove, removeLayout, mobileLayoutOnly, device = 'desktop', expected } of cases) await t.test(name, async t => {
		events.length = 0;
		const page = await browser.newPage();
		t.after(() => page.close());
		await page.route('**/*', route => new URL(route.request().url()).origin === runtime.base ? route.continue() : route.abort());
		await page.goto(runtime.base + '/#/runs/new');
		await page.locator('#qa-target-url').fill(target);
		await page.waitForFunction(() => !document.querySelector('#qa-submit').disabled);
		if (goal) {
			await page.locator('#journey-next').click();
			await page.locator('#journey-custom').click();
			await page.getByLabel('Filter operating system').selectOption(device === 'desktop' ? 'windows' : 'android');
			await page.getByLabel('Filter device type').selectOption(device);
			await page.locator('.mp-device').first().click();
			await page.locator('#journey-back').click();
			await page.locator('#qa-goal').fill(goal);
		}
		const edited = remove || removeLayout || mobileLayoutOnly;
		if (edited) {
			await page.locator('#journey-next').click();
			await page.locator('#qa-customize > summary').click();
			const removed = remove ? ['forms'] : mobileLayoutOnly ? ['desktop-layout'] : ['desktop-layout','mobile-layout'];
			for (const scope of removed) await page.locator('.qa-scope[value='+scope+']').uncheck();
		}
		const checked = await page.locator('input[name=qa-test]:checked').evaluateAll(items => items.map(i => i.value));
		const scope = await page.locator('.qa-scope:checked').evaluateAll(items => items.map(i => i.value));
		const previewChecks = edited ? (await page.locator('#qa-selection-summary').innerText()).split(' · ')[0]
			: await page.locator('#qa-launch-checks').innerText();
		const preview = await page.locator('[data-journey-panel]:visible').innerText();
		const launched = page.waitForResponse(r => r.url() === runtime.base + '/api/sessions' && r.request().method() === 'POST');
		const kickoff = page.waitForResponse(r => r.url().endsWith('/message') && r.request().method() === 'POST');
		await page.locator('#qa-submit').click();
		const response = await launched;
		assert.equal(response.status(), 201);
		const request = response.request().postDataJSON();
		const { id } = await response.json();
		const message = (await kickoff).request().postDataJSON().text;
		const saved = await (await page.request.get(runtime.base + '/api/sessions/' + id)).json();
		const profile = saved.environmentSnapshot;
		t.diagnostic(JSON.stringify({ id, checked, scope, request: request.selectedTests, requestScope: request.scopeSelection,
			saved: saved.selectedTests, savedScope: saved.scopeSelection, profile: profile?.envId, kickoff: message }));
		assert.deepEqual(checked, expected);
		assert.deepEqual(request.selectedTests, expected);
		assert.deepEqual(saved.selectedTests, expected);
		assert.deepEqual(request.scopeSelection, goal ? scope : defaultScope);
		assert.deepEqual(saved.scopeSelection, request.scopeSelection);
		const layouts = mobileLayoutOnly ? ['mobile-layout'] : ['desktop-layout','mobile-layout'];
		assert.deepEqual(scope.toSorted(), (goal ? expected.flatMap(id => id === 'responsive' ? layouts : [id]) : defaultScope).toSorted());
		assert.equal(request.environmentId, profile.envId);
		if (goal) assert.equal(profile.deviceType, device);
		if (remove) assert.doesNotMatch(message, /forms/i);
		assert.ok(preview.includes(profile.device), preview);
		assert.ok(preview.includes(profile.browser + ' ' + profile.browserVersion), preview);
		const titles = expected.map(id => QA_STANDARD_TESTS.find(test => test.id === id).title).join(', ');
		assert.equal(previewChecks.split(' · Additional coverage: ')[0], titles);
		if (!goal) assert.match(previewChecks, /Additional coverage: .*Accessibility Testing/);
		await page.goto(runtime.base + '/#/runs/' + id + '/results');
		await page.locator('#tab-plan').click();
		const planPanel = page.getByRole('region', { name: 'Launch plan', exact: true });
		await planPanel.waitFor();
		const planChecks = await planPanel.locator('p').first().innerText();
		if (mobileLayoutOnly) {
			assert.equal(planChecks.split(' · Additional coverage: ')[0], previewChecks);
			assert.match(planChecks, /Additional coverage: Mobile layout$/);
		} else assert.equal(planChecks, previewChecks);
		const environment = [profile.device, profile.os + ' ' + profile.osVersion, profile.browser + ' ' + profile.browserVersion].join(' · ');
		assert.equal(await planPanel.locator('p').last().innerText(), environment);
		const persisted = await (await page.request.get(runtime.base + '/api/sessions/' + id)).json();
		const plan = persisted.hybrid.plan.launch;
		assert.deepEqual(plan.checks.map(check => check.id), expected);
		assert.deepEqual(plan.scopeSelection, request.scopeSelection);
		assert.equal(plan.environmentId, request.environmentId);
		const finished = await publishedRun(page, runtime.base, id);
		assert.ok(finished.report?.qaEngine, 'Expected a published QA report, run status ' + finished.status);
		assert.deepEqual(finished.report.qaEngine.plan.launch, plan);
		const proposed = finished.report.qaEngine.plan.scenarios.map(s => s.unit);
		t.diagnostic(JSON.stringify({ id, selected: expected, proposed, events }));
		const {width,height} = getDevice(profile.device)?.emulation?.viewport ?? {width:1440,height:900};
		const expectedSizes = [width+'×'+height];
		if (expected.includes('responsive')) {
			expectedSizes.push('390×844');
			if (!mobileLayoutOnly) expectedSizes.push('820×1180');
		}
		function verifySizes(run, wanted) {
			expectedByRun.set(run.id, wanted);
			const sizes = samplesByRun.get(run.id) ?? [];
			const saved = run.report.qaEngine.plan.launch.viewports;
			const observed = [...new Set(sizes.map(event => event.size))];
			const contexts = run.hybrid.coverage.viewportContexts;
			t.diagnostic(JSON.stringify({id:run.id, device:profile.device, saved:saved.map(p=>p.label), observed, contexts, types:[...new Set(sizes.map(e=>e.event))]}));
			assert.deepEqual(saved.map(p=>p.viewport.width+'×'+p.viewport.height).sort(), [...wanted].sort());
			assert.deepEqual(observed.sort(), [...wanted].sort());
			assert.deepEqual(Object.keys(contexts).sort(), saved.map(p=>p.label).sort());
			assert.ok(sizes.some(e=>e.event==='load'));
		}
		verifySizes(finished, expectedSizes);
		assert.equal(Boolean(finished.hybrid.pageReview?.mobileMenu), device !== 'desktop' || expected.includes('responsive'));
		await page.reload();
		await page.locator('#tab-report').click();
		const resultRows = page.locator('#qa-report-evidence .qx-row');
		await resultRows.first().waitFor();
		const viewportRow = resultRows.filter({hasText:expected.includes('responsive') ? 'Responsive layout on other viewports' : 'Browser viewport'});
		for (const size of expectedSizes) assert.ok((await viewportRow.allTextContents()).some(text => text.includes(size)), size);
		assert.ok(!events.includes('security-probe'));
		assert.ok(events.includes('menu') && events.includes('link'), JSON.stringify(events));
		if (expected.includes('forms')) assert.ok(events.includes('contact-validation'), JSON.stringify(events));
		else assert.deepEqual(events.filter(name => /^(search|contact)-/.test(name)), []);
		if (!expected.includes('search')) assert.ok(!proposed.includes('search'));
		else assert.ok(events.includes('search-query'), 'Default search check must request a fixture result page');
		if (name === 'Windows navigation only') {
			const skipped = finished.report.qaEngine.plan.scenarios.find(s => s.unit === 'explore').skippedActions;
			assert.ok(skipped.some(s => s.action === 'type' && s.reason.includes('forms is outside')));
			assert.equal(finished.report.qaEngine.capabilityMatrix.some(row => ['search','required_fields','api_contracts'].includes(row.id) && row.state === 'passed'), false);
			await t.test('resume with a stale form scenario and replan a rejected model action', async t => {
				events.length = 0;
				const hybrid = createQaState({accessMode:'public'});
				const journey = {id:'resume-navigation', unit:'explore', title:'Navigate the directory', goal:'Open Menu and follow About',
					state:'pending', targets:[target], capabilities:[], priority:2};
				hybrid.plan = {launch:structuredClone(plan), revisions:[], scenarios:[
					{id:'stale-form', unit:'forms', title:'Fill form', state:'running', priority:1, targets:[target], capabilities:[]}, journey
				]};
				// A checkpoint from an interrupted run. Its saved launch plan must
				// win even when an older session field has broader coverage.
				const resumed = {id:randomUUID(), mode:'qa', targetUrl:target, engine:'chromium', device:'desktop',
					environmentSnapshot:profile, selectedTests:defaults, scopeSelection:defaultScope, hybrid,
					messages:[], activities:[], todos:[], findings:[]};
				const runStore = {
					async commit() {}, async addActivity(s, a) { s.activities.push(a); return a; },
					async updateActivity(s, id, patch) { Object.assign(s.activities.find(a => a.id === id) ?? {}, patch); },
					async addMessage(s, m) { s.messages.push(m); }, async setStatus(s, status) { s.status = status; }
				};
				await runQaEngine({session:resumed, runStore, record:{}, env:{...env,NODE_ENV:'test',QASE_AGENT_CURSOR:'false'},
					settings:qaModelSettings(env, {}), artifactStore:{ save:() => ({artifactId:randomUUID()}) }});
				assert.equal(hybrid.plan.scenarios[0].state, 'not_executed');
				assert.match(hybrid.plan.scenarios[0].reason, /scope/);
				assert.ok(journey.skippedActions.some(s => s.action === 'type' && s.reason.includes('forms')));
				assert.match(journey.trail.join('\n'), /Skipped type[\s\S]*Menu[\s\S]*About/);
				assert.ok(events.includes('link'));
				assert.deepEqual(events.filter(e => /^(contact|search)-/.test(e)), []);
				assert.equal(hybrid.coverage.securityChecks, 0);
				verifySizes(resumed, expectedSizes);
				const results = await openResults(t, resumed);
				assert.ok((await results.locator('.qx-row').filter({hasText:journey.title}).innerText()).includes(expectedSizes[0]));
				t.diagnostic(JSON.stringify({ id:resumed.id, scope:plan.scopeSelection, skipped:journey.skippedActions, events }));
			});
			const before = finished.report.qaEngine.plan.scenarios.find(s => s.unit === 'persistence');
			assert.equal(before.state, 'failed');
			assert.doesNotMatch(before.evidence.join(' '), /Retry reload witness/);
			retryWitness = 'Retry reload witness A';
			events.length = 0;
			await page.goto(runtime.base + '/#/runs/' + id);
			const feedback = page.locator('#feedback-modal[open] #feedback-close');
			if (await feedback.isVisible()) await feedback.click();
			const endpoint = runtime.base + '/api/sessions/' + id + '/message';
			const nextReply = () => page.waitForResponse(r => r.url() === endpoint && r.request().method() === 'POST');
			const ambiguous = nextReply();
			await page.locator('#composer-input').fill('Retry');
			await page.locator('#composer-input').press('Enter');
			assert.equal((await (await ambiguous).json()).followUpId, undefined);
			await page.getByText(/Choose a check by number/).last().waitFor();
			await page.locator('#composer-input').fill('Retry reload');
			const reply = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/' + id + '/message'));
			await page.locator('#composer-input').press('Enter');
			const { followUpId } = await (await reply).json();
			assert.ok(followUpId && followUpId !== id);
			await page.getByRole('link', {name:'Open previous retry · ' + followUpId}).waitFor();
			assert.equal(new URL(page.url()).hash, '#/runs/' + id);
			const child = await publishedRun(page, runtime.base, followUpId);
			retryWitness = '';
			assert.deepEqual(child.selectedTests, ['navigation']);
			assert.deepEqual(child.scopeSelection, ['navigation']);
			const retried = child.report.qaEngine.plan.scenarios;
			assert.deepEqual(retried.map(s => s.id), [before.id]);
			assert.match(retried[0].evidence.join(' '), /Retry reload witness/);
			assert.deepEqual([...new Set(events)], ['reload']);
			verifySizes(child, expectedSizes);
			const childResults = await browser.newPage();
			t.after(() => childResults.close());
			await childResults.goto(runtime.base + '/#/runs/' + child.id + '/results');
			await childResults.getByRole('tab', {name:'Results', exact:true}).click();
			assert.ok((await childResults.locator('#qa-report-evidence .qx-row').innerText()).includes(expectedSizes[0]));
			t.diagnostic(JSON.stringify({ parent:id, retry:followUpId, check:before.id, events, evidence:retried[0].evidence }));
			const evidenceLink = childResults.locator('#qa-report-evidence .qe-fail-row').filter({hasText:before.id}).getByRole('link', {name:'View evidence'});
			const openEvidence = async (childId, witness) => {
				await evidenceLink.click();
				const detail = childResults.locator('#qa-report-evidence .qe-fail-row .qe-details:visible');
				const observed = await detail.innerText();
				assert.ok(observed.includes('Run ' + childId) && observed.includes('Check ' + before.id) && observed.includes(witness), observed);
				assert.equal(new URL(childResults.url()).hash, '#/runs/' + childId + '/results');
				return evidenceLink.getAttribute('href');
			};
			const firstEvidence = await openEvidence(child.id, 'Retry reload witness A');
			let lastChild = child.id;
			let lastDelivery;
			let postCount = 0;
			page.on('request', request => { if (request.method() === 'POST' && request.url() === endpoint) postCount++; });
			for (const attempt of ['B','C']) {
				const width = attempt === 'B' ? 1440 : 390;
				await page.setViewportSize({width,height:940});
				await page.goto(runtime.base + '/#/runs/' + id);
				if (await feedback.isVisible()) await feedback.click();
				const previous = page.getByRole('link', {name:'Open previous retry · ' + lastChild});
				await previous.waitFor();
				const countBeforeOpen = [...samplesByRun.values()].flat().length;
				events.length = 0;
				await previous.click();
				await page.locator('#qa-report-evidence .qe-fail-row').first().waitFor();
				assert.equal(new URL(page.url()).hash, '#/runs/' + lastChild + '/results');
				assert.equal([...samplesByRun.values()].flat().length, countBeforeOpen);
				assert.deepEqual(events, []);
				await page.goto(runtime.base + '/#/runs/' + id);
				if (await feedback.isVisible()) await feedback.click();
				retryWitness = 'Retry reload witness ' + attempt;
				const again = nextReply();
				if (attempt === 'C') {
					await page.route(endpoint, async route => {
						const [one, two] = await Promise.all([route.fetch(), route.fetch()]);
						assert.equal(one.status(), 200);
						assert.deepEqual(await one.json(), await two.json());
						await route.fulfill({response:one});
					}, {times:1});
				}
				const sent = postCount;
				if (attempt === 'B') {
					// Repeat the original chat command after its first child finished.
					await page.locator('#composer-input').fill('Retry reload');
					await page.locator('#composer-input').press('Enter');
				} else {
					const button = previous.locator('..').getByRole('button', {name:'Run again'});
					await button.evaluate(node => { node.click(); node.click(); });
				}
				const response = await again;
				const payload = response.request().postDataJSON();
				lastDelivery = payload;
				const second = (await response.json()).followUpId;
				assert.ok(second && second !== child.id && second !== lastChild);
				const newLink = page.getByRole('link', {name:'Open previous retry · ' + second});
				await newLink.waitFor();
				assert.equal(new URL(page.url()).hash, '#/runs/' + id);
				assert.equal(postCount, sent + 1);
				const repeated = await publishedRun(page, runtime.base, second);
				verifySizes(repeated, expectedSizes);
				assert.equal(repeated.targetUrl, child.targetUrl);
				assert.deepEqual(repeated.environmentSnapshot, child.environmentSnapshot);
				assert.deepEqual(repeated.selectedTests, ['navigation']);
				assert.deepEqual(repeated.report.qaEngine.plan.scenarios.map(s => s.id), [before.id]);
				assert.deepEqual(reloads.filter(r => r.runId === second), [{runId:second, value:retryWitness}]);
				await childResults.goto(runtime.base + '/#/runs/' + second + '/results');
				const opened = await openEvidence(second, retryWitness);
				const countBeforeReplay = [...samplesByRun.values()].flat().length;
				events.length = 0;
				const replay = await page.request.post(endpoint, {data:payload});
				assert.deepEqual(await replay.json(), {ok:true, followUpId:second});
				assert.equal([...samplesByRun.values()].flat().length, countBeforeReplay);
				assert.deepEqual(events, []);
				assert.equal(new URL(page.url()).hash, '#/runs/' + id);
				if (screenshots) {
					await page.reload();
					const agent = page.getByRole('button', {name:'Agent', exact:true});
					if (await agent.isVisible()) await agent.click();
					await newLink.evaluate(node => node.scrollIntoView({block:'center', behavior:'instant'}));
					await capture(page,'retry-chat-'+width);
				}
				t.diagnostic(JSON.stringify({parent:id, previous:lastChild, child:second, check:before.id, evidence:opened, reloads:reloads.filter(r => r.runId === second), duplicateEvents:events}));
				lastChild = second;
			}
			await runtime.stop();
			await runtime.start();
			const afterRestart = await page.request.post(endpoint, {data:lastDelivery});
			assert.deepEqual(await afterRestart.json(), {ok:true, followUpId:lastChild});
			// The feedback prompt loads asynchronously when the completed run reconnects.
			await page.addLocatorHandler(feedback, close => close.click());
			await page.goto(runtime.base + '/#/runs/' + id);
			await page.reload();
			await page.getByRole('link', {name:'Open previous retry · ' + child.id}).waitFor();
			await page.locator('#composer-input').fill('Open previous retry reload');
			const [latest] = await Promise.all([
				nextReply(),
				page.locator('#composer').getByRole('button', {name:'Send', exact:true}).click()
			]);
			assert.deepEqual(await latest.json(), {ok:true, followUpId:lastChild, openPrevious:true});
			const openLatest = page.getByRole('link', {name:'Open previous retry · ' + lastChild}).last();
			await page.getByText('Latest saved retry for this check').waitFor();
			assert.equal(new URL(page.url()).hash, '#/runs/' + id);
			await openLatest.click();
			await page.waitForURL('**/#/runs/' + lastChild + '/results');
			await childResults.goto(firstEvidence);
			const original = await childResults.locator('#qa-report-evidence .qe-fail-row .qe-details:visible').innerText();
			assert.ok(original.includes(child.id) && original.includes(before.id) && original.includes('Retry reload witness A'), original);
			assert.doesNotMatch(original, /Retry reload witness [BC]/);
			assert.deepEqual(reloads.filter(r => r.runId === child.id), [{runId:child.id, value:'Retry reload witness A'}]);
			assert.deepEqual(events, []);
			retryWitness = '';
		}
		t.diagnostic(JSON.stringify({ previewChecks, environment }));
	});
});
