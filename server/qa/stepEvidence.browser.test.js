import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openResults } from '../../scripts/fixtures/qa-results.mjs';
import { startFieldNotes } from '../../scripts/fixtures/field-notes.mjs';
import { createQaState, runQaEngine } from './engine.js';
import { qaModelSettings } from './models.js';
import { createArtifactStore } from '../artifactStore.js';

async function runCheck(t, targetUrl, scenario) {
	const form = Boolean(scenario.saveTarget);
	const hybrid = createQaState({accessMode:'public', allowWrites:form});
	if (form) hybrid.plan = {scenarios:[{...scenario,state:'pending'}], revisions:[]};
	else hybrid.followUp = {scenario};
	const session = {id:randomUUID(), mode:'qa', hybrid, targetUrl, device:'desktop', engine:'chromium',
		selectedTests:[form ? 'forms' : 'search'], scopeSelection:['forms'], messages:[], activities:[], findings:[], todos:[]};
	const env = {NODE_ENV:'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS:'127.0.0.1', QASE_QA_ASK_CREDENTIALS:'false',
		QASE_AGENT_CURSOR:'false', QASE_QA_MAX_PAGES:'1', QASE_QA_MAX_SCENARIOS:'1', QASE_QA_UI_SCREENS:'1',
		QASE_REASONER_VISION:'false', ...(form ? {QASE_API_KEY:'local-fixture'} : {})};
	const modelFetch = async (_url, options) => {
		const body = JSON.parse(options.body);
		if (body.questions) return Response.json({answers:Object.fromEntries(Object.entries(body.questions).map(([id,q]) =>
			[id, q.type === 'choice' ? {type:'choice',choice:Object.keys(q.criteria)[0]} : q.type === 'score' ? {type:'score',score:1} : {type:'noul',noul:0}]))});
		const message = {role:'assistant', content:'{}'};
		if (body.tools) {
			const text = body.messages.filter(m => typeof m.content === 'string').map(m => m.content).join('\n');
			const ref = label => [...text.matchAll(/(e\d+) [^\n"]* "([^"]+)"/g)].findLast(m => m[2] === label)?.[1];
			const field = ref('Note title'), submit = ref('Add note');
			assert.ok(field && submit, text.slice(-900));
			message.tool_calls = [{id:'plan', type:'function', function:{name:'plan_form',
				arguments:JSON.stringify({focus:[field,submit], inputs:{[field]:'QASE staging note'}})}}];
		}
		return Response.json({choices:[{message, finish_reason:message.tool_calls ? 'tool_calls' : 'stop'}]});
	};
	let report;
	const runStore = {
		async commit(s, kind, body) { if (kind === 'report') report = structuredClone(body.report); },
		async addActivity(s,a) { s.activities.push(a); return a; },
		async updateActivity(s,id,patch) { Object.assign(s.activities.find(a => a.id === id) ?? {}, patch); },
		async addMessage(s,m) { s.messages.push(m); }, async setStatus(s,status) { s.status = status; }
	};
	const artifactRoot = await mkdtemp(path.join(tmpdir(),'qase-step-evidence-'));
	t.after(() => rm(artifactRoot, {recursive:true, force:true}));
	await runQaEngine({session, runStore, record:{}, env, modelFetch, settings:qaModelSettings(env,{}),
		artifactStore:createArtifactStore({root:artifactRoot})});
	assert.ok(report);
	return {...session,report,artifactRoot};
}

async function checkResults(t, run, scenario, count, expected) {
	const item = run.report.qaEngine.plan.scenarios.find(s => s.id === scenario.id);
	assert.equal(run.report.qaEngine.passedCheckCount, count, JSON.stringify(item));
	assert.equal(item.lastStep?.runId, run.id, JSON.stringify(item));
	const results = await openResults(t, run, {artifactRoot:run.artifactRoot});
	const row = results.locator(count ? '.qe-pass-row' : '.qe-observation-row').filter({hasText:scenario.id});
	const link = row.getByRole('link', {name:'View evidence'});
	await link.click();
	const detail = row.locator('.qe-details:visible');
	const observed = await detail.innerText();
	for (const value of [run.id,scenario.id,...expected]) assert.ok(observed.includes(value), observed);
	await results.page().goto(await link.getAttribute('href'));
	assert.equal(await detail.innerText(), observed);
	if (item.lastStep.artifactId) {
		const screenshot = await detail.getByRole('link', {name:'Open screenshot'}).getAttribute('href');
		assert.ok(screenshot.includes('/'+run.id+'/artifacts/'+item.lastStep.artifactId));
		const image = await results.page().request.get(new URL(screenshot, results.page().url()).href);
		assert.equal(image.status(), 200);
		assert.match(image.headers()['content-type'], /^image\/jpeg/);
		const page = results.page();
		for (const width of [1440,390]) {
			await page.setViewportSize({width,height:940});
			assert.deepEqual(await results.locator('.qe-outcomes span').allTextContents(), ['Finished','Incomplete','Complete']);
			assert.match(await row.innerText(), /Create records · Passed/);
			assert.equal(await page.locator('#results-page-status').isVisible(),false);
			assert.equal(await page.locator('#report-view .verdict-label').count(),0);
			assert.equal(await results.getByText('Submission confirmed',{exact:false}).count(),0);
			assert.equal(await results.getByRole('link',{name:'Open screenshot'}).count(),1);
			if (process.env.QASE_PHASE43_SCREENSHOTS) {
				await results.locator('.qe-hero').scrollIntoViewIfNeeded();
				await page.screenshot({path:path.join(process.env.QASE_PHASE43_SCREENSHOTS,'save-receipt-'+width+'.png')});
			}
		}
	}
	t.diagnostic(JSON.stringify({run:run.id, check:scenario.id, state:item.state, verdict:run.report.verdict, passed:count, step:item.lastStep}));
}

for (const variant of ['absent','sign-in','overlay','unverified','matches','empty']) test('search evidence: ' + variant, async t => {
	const queries = [];
	const site = http.createServer((req,res) => {
		const url = new URL(req.url, 'http://localhost');
		const query = url.searchParams.get('q');
		if (url.pathname === '/catalog' && variant === 'sign-in') return res.writeHead(302,{location:'/login'}).end();
		if (url.pathname === '/catalog' && query) queries.push(query);
		const content = url.pathname === '/login' ? '<h1>Sign in</h1><form><input type=email><input type=password><button>Sign in</button></form>'
			: url.pathname !== '/catalog' ? '<h1>Home</h1>'
			: '<h1>Catalog</h1>' + (variant === 'absent' ? '' : '<form><input type=search name=q><button>Search</button></form>')
				+ (variant === 'overlay' ? '<dialog open aria-modal=true aria-label="Choose a workspace">Choose a workspace</dialog>' : '')
				+ (query ? '<p id="results">' + ({matches:'Maple field guide',empty:'No results found',unverified:'Still preparing results'}[variant]) + '</p>' : '');
		res.writeHead(200,{'content-type':'text/html; charset=utf-8'}).end('<title>Catalog</title><main>' + content + '</main>');
	});
	await new Promise(resolve => site.listen(0,'127.0.0.1',resolve));
	t.after(() => { site.closeAllConnections(); site.close(); });
	const base = 'http://127.0.0.1:' + site.address().port;
	const submitted = ['matches','empty','unverified'].includes(variant);
	const scenario = {id:'search:/catalog', unit:'search', title:'Search the catalog', targets:[base+'/catalog'],
		capabilities:['search'], priority:1, searchExpectation:{query:'maple', outcome:variant === 'empty' ? 'empty' : 'matches',
			...(variant === 'matches' ? {expectedText:'Maple field guide',visible:'#results'} : {})}};
	const run = await runCheck(t,base+'/',scenario);
	assert.deepEqual(queries, submitted ? ['maple'] : []);
	if (!submitted) assert.equal(run.findings.filter(f => f.scenarioIds?.includes(scenario.id)).length, 0);
	const text = {absent:'No matching search control', 'sign-in':'Sign-in is required at /login', overlay:'Choose a workspace',
		unverified:'Still preparing results',matches:'Maple field guide',empty:'No results found'}[variant];
	await checkResults(t,run,scenario,Number(variant === 'matches' || variant === 'empty'),[text,submitted ? 'pressed Enter' : '/catalog']);
});

for (const showReference of [true,false]) test('authorized note save, matching receipt ' + showReference, async t => {
	const site = await startFieldNotes({showReference});
	t.after(() => site.close());
	const target = site.url+'notes';
	const scenario = {id:'explore:save-note', unit:'explore', title:'Save one note', targets:[target], start:target,
		goal:'Create one synthetic note and verify its receipt.', capabilities:['create_records'], priority:1,
		sideEffects:true, saveTarget:{path:'/notes', form:1}};
	const run = await runCheck(t,target,scenario);
	assert.equal(site.records.length, 1, JSON.stringify(run.hybrid.plan.scenarios));
	await checkResults(t,run,scenario,Number(showReference),['Submitted form 1 on /notes', 'HTTP 201', site.records[0].id, showReference ? 'Visible receipt' : 'No matching visible receipt']);
	assert.equal(site.records.length, 1);
});
