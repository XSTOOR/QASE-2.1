import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import http from 'node:http';
import { createQaBrowser, VIEWPORTS } from './browser.js';
import { explore } from './explorer.js';
import { createQaModels, qaModelSettings } from './models.js';
import { createRouter } from './router.js';
import { fallbackJourney, ownerJourneyFocus } from './planner.js';
import { selectJourneyAction } from './journeyAction.js';

test('a passive field inspection records its label source and verifies the final view', async t => {
	const chromiumBrowser = await chromium.launch();
	t.after(() => chromiumBrowser.close());
	for (const variant of ['labelled', 'aria-widget', 'non-field', 'hint', 'stale', 'changed-view']) {
		await t.test(variant, async () => {
			const page = await chromiumBrowser.newPage();
			const startUrl = 'http://qa.test/';
			await page.route(startUrl, route => route.fulfill({contentType:'text/html', body:
				'<h1>Workspace</h1><label id="caption">Search workspace</label>' +
				(variant === 'aria-widget' ? '<div id="candidate" role="searchbox" aria-labelledby="caption">private test value</div>' :
				 variant === 'non-field' ? '<button id="candidate">Search</button>' :
				 '<input id="candidate" value="private test value" ' + (variant === 'hint' ? 'placeholder="Search"' : 'aria-labelledby="caption"') + '>')}));
			let events = 0;
			await page.exposeFunction('recordFieldEvent', () => events++);
			await page.addInitScript(() => {
				for (const name of ['focusin','click','input','change','submit']) document.addEventListener(name, () => window.recordFieldEvent());
			});
			let turn = 0;
			let decisions = 0;
			const models = {reasonerAvailable:()=>true, visionAvailable:()=>false, jevAvailable:()=>true,
				decide:async()=>{ decisions++; return {next:{type:'choice',choice:'step0'}}; }, async chat(messages) {
					if (turn++ === 0) {
						const ref = await page.locator('#candidate').getAttribute('data-qase-ref');
						assert.doesNotMatch(messages.at(-1).content,/private test value/);
						if (variant === 'stale') await page.locator('input').evaluate(el => el.remove());
						return {toolCalls:[{id:'inspect',function:{name:'inspect_field',arguments:JSON.stringify({ref})}}]};
					}
					if (variant === 'changed-view') await page.locator('h1').evaluate(el => { el.textContent='Different view'; });
					return {toolCalls:[{id:'done',function:{name:'finish',arguments:'{"summary":"Done"}'}}]};
				}};
			const browser = {openPage:async()=>({page,log:{}}),setActivePage(){},goto:(p,url)=>p.goto(url)};
			const {summary} = await explore({browser,profile:VIEWPORTS.desktop,startUrl,models,goal:'Inspect an input label and return to the initial view.',
				blockedWrites:()=>0,deadline:Date.now()+30000,maxSteps:4});
			assert.equal(events,0);
			if (variant === 'non-field' || variant === 'stale') assert.equal(decisions,0);
			assert.doesNotMatch(JSON.stringify(summary), /private test value/);
			if (variant === 'labelled' || variant === 'aria-widget') {
				assert.equal(summary.fieldInspections[0].label,'Search workspace');
				assert.equal(summary.fieldInspections[0].source,'aria-labelledby');
				assert.equal(summary.initialViewVerified,true);
				assert.equal(summary.actionGap,undefined);
			} else {
				assert.ok(summary.actionGap);
				if (variant === 'hint') assert.equal(summary.fieldInspections[0].source,'placeholder only');
				if (variant === 'stale') assert.equal(summary.fieldInspections,undefined);
				if (variant === 'changed-view') assert.equal(summary.initialViewVerified,false);
			}
		});
	}
});

test('open field choice prefers verifiable labels and stops at an observed label gap', async t => {
	const runtime = await chromium.launch();
	t.after(() => runtime.close());
	for (const variant of ['open choice', 'no labels', 'named field']) await t.test(variant, async () => {
		const page = await runtime.newPage();
		const url = 'http://qa.test/';
		await page.route(url, route => route.fulfill({contentType:'text/html',body:
			'<h1>Workspace</h1><input id="first" placeholder="Email"><input type="hidden" aria-label="Hidden"><input type="checkbox" aria-label="Remember me">' +
			(variant === 'no labels' ? '<textarea></textarea>' : '<textarea aria-label="Search workspace"></textarea>')}));
		let turns = 0;
		let decisions = 0;
		const models = {reasonerAvailable:()=>true, visionAvailable:()=>false, jevAvailable:()=>true,
			decide:async(_task, questions)=>{
				decisions++;
				assert.match(questions.next.criteria.step0,/^inspect_field/);
				return {next:{type:'choice',choice:'step0'}};
			},
			async chat() {
				turns++;
				if (variant !== 'named field' && !decisions) {
					return {toolCalls:[{id:'press',function:{name:'press',arguments:'{"key":"Enter"}'}}]};
				}
				if (variant === 'named field' && turns === 1) {
					const ref = await page.locator('#first').getAttribute('data-qase-ref');
					return {toolCalls:[{id:'inspect',function:{name:'inspect_field',arguments:JSON.stringify({ref})}}]};
				}
				return {toolCalls:[{id:'done',function:{name:'finish',arguments:'{"summary":"Done"}'}}]};
			}};
		const goal = variant === 'named field' ? 'Inspect the Email field. Observe its label.' :
			'Inspect an available workspace input or search control. Observe its label and return to the initial view.';
		const {summary} = await explore({browser:{openPage:async()=>({page,log:{}}),setActivePage(){},goto:(p,u)=>p.goto(u)},
			profile:VIEWPORTS.desktop,startUrl:url,models,goal,blockedWrites:()=>0,deadline:Date.now()+30000,maxSteps:4});
		assert.equal(decisions,1);
		const [field] = summary.fieldInspections;
		if (variant === 'open choice') {
			assert.equal(field.label,'Search workspace');
			assert.equal(summary.initialViewVerified,true);
			assert.equal(summary.actionGap,undefined);
		} else {
			assert.equal(field.source,'placeholder only');
			assert.ok(summary.actionGap);
			if (variant === 'no labels') {
				assert.equal(turns,0);
				assert.equal(field.gap,summary.actionGap);
				assert.equal(summary.initialViewVerified,true);
				assert.match(field.gap,/2 observed fields/);
			}
		}
	});
});

test('fallback keeps the owner goal when the launcher prepends a long scope description', () => {
	const goal = 'Inspect a workspace input and return.';
	const focus = ownerJourneyFocus({messages:[{role:'user',text:'Scope '.repeat(120) + '\nUser focus for this run: ' + goal}]});
	assert.equal(fallbackJourney({}, focus).goal, goal);
});

test('stale and disabled controls are rejected locally without sending typed data to JEV', async () => {
	const calls = ['e1','e2'].map(ref => ({function:{name:'type',arguments:JSON.stringify({ref,text:'private-text'})}}));
	const result = await selectJourneyAction({models:{jevAvailable:()=>true,decide:()=>assert.fail('ineligible controls reached JEV')},
		calls, describe:async ref=>ref==='e2'?{disabled:true}:undefined});
	assert.match(result.reason, /^QASE/);
	assert.deepEqual(result.proposals, ['type e1 (stale)','type e2 (disabled)']);
	assert.doesNotMatch(JSON.stringify(result), /private-text/);
});

test('JEV chooses which proposed click reaches the browser', async t => {
	const chromiumBrowser = await chromium.launch();
	t.after(() => chromiumBrowser.close());
	for (const choice of ['step1', 'unknown', 'replan_context']) {
		await t.test(choice, async () => {
			const page = await chromiumBrowser.newPage();
			const received = [];
			const startUrl = 'http://qa.test/';
			await page.exposeFunction('recordClick', label => received.push(label));
			await page.route(startUrl, route => route.fulfill({ contentType: 'text/html', body:
				'<button onclick="recordClick(this.textContent)">Home</button><button onclick="recordClick(this.textContent)">Help</button>'
			}));
			const browser = {
				openPage: async () => ({ page, log: {} }),
				setActivePage() {},
				goto: (target, url) => target.goto(url),
				interact: action => action(),
				settle: async () => {}
			};
			let payload;
			const model = createQaModels({
				settings: qaModelSettings({ QASE_API_KEY: 'fixture-key' }, {}),
				fetchImpl: async (_url, request) => {
					payload = JSON.parse(request.body);
					const revised = choice === 'replan_context' && payload.questions.next.criteria.step1 === undefined;
					return Response.json({ model: 'jev-1.13', answers: { next: { type: 'choice', choice: revised ? 'step0' : choice } } });
				}
			});
			const router = createRouter({ models: model });
			const models = { ...router.models, visionAvailable: () => false, async chat(messages) {
				const feedback = messages.find(m => m.role === 'tool' && m.content.includes('insufficient evidence'));
				const toolCalls = (feedback ? ['Help'] : ['Home', 'Help']).map(label => {
					const ref = new RegExp('(e[0-9]+) button "' + label + '"').exec(messages[1].content)[1];
					return { id: label, function: { name: 'click', arguments: JSON.stringify({ ref, expect: 'Open ' + label }) } };
				});
				return { toolCalls };
			} };
			const { summary } = await explore({ browser, profile: VIEWPORTS.desktop, startUrl, models,
				goal: 'Open Help for fixture-private-marker', blockedWrites: () => 0, maxSteps: 1, deadline: Date.now() + 30000 });
			assert.match(payload.questions.next.criteria.step1 ?? payload.questions.next.criteria.step0, /help/);
			assert.doesNotMatch(JSON.stringify(payload), /fixture-private-marker|qa\.test/);
			if (choice === 'step1') {
				assert.deepEqual(received, ['Help']);
				assert.match(summary.trail[0], /selected by JEV/);
				assert.equal(router.state().decisions.at(-1).task, 'action');
			} else if (choice === 'replan_context') {
				assert.deepEqual(received, ['Help']);
				assert.match(summary.trail[0], /JEV:.*insufficient evidence.*click e\d+, click e\d+.*Nothing dispatched/);
				assert.match(summary.trail[1], /selected by JEV/);
				assert.equal(summary.steps, 1);
			} else {
				assert.deepEqual(received, []);
				assert.match(summary.actionGap, /valid action decision/);
			}
		});
	}
});

test('JEV gets browser validation state for the planned save form only', async t => {
	const chromiumBrowser = await chromium.launch();
	t.after(() => chromiumBrowser.close());
	const startUrl = 'http://qa.test/new';
	const page = await chromiumBrowser.newPage();
	await page.route(startUrl, route => route.fulfill({contentType:'text/html', body:
		'<form method="post"><input name="name" aria-label="first" required><button>Save</button></form>' +
		'<form><input aria-label="second" required><button>Save</button></form>'}));
	const browser = {
		openPage: async () => ({page, log:{}}), setActivePage() {},
		goto: (target, url) => target.goto(url), interact: action => action(), settle: async () => {}
	};
	const decisions = [];
	const models = {
		...createRouter({models:createQaModels({settings:qaModelSettings({QASE_API_KEY:'fixture-key'}, {})})}).models,
		visionAvailable: () => false, jevAvailable: () => true,
		decide: async (_, questions) => {
			decisions.push(questions.next.criteria);
			return {next:{type:'choice',choice: decisions.length < 3 ? 'step0' : 'replan'}};
		},
		chat: async () => {
			const toolCalls = [];
			const correcting = decisions.length === 1;
			for (const label of ['first', 'second']) {
				const form = page.locator('form').filter({has:page.getByLabel(label)});
				const control = correcting ? page.getByLabel(label) : form.getByRole('button');
				const ref = await control.getAttribute('data-qase-ref');
				const args = correcting ? {ref, text:'fixture-private-value'} : {ref};
				toolCalls.push({id:label,function:{name:correcting ? 'type' : 'click',arguments:JSON.stringify(args)}});
			}
			return {toolCalls};
		}
	};
	await explore({browser, profile:VIEWPORTS.desktop, startUrl, models, goal:'Correct the required field',
		saveTarget:{path:'/new',form:1}, observeForms:true, blockedWrites:() => 0, maxSteps:4, deadline:Date.now()+30000});
	assert.match(decisions[0].step0, /Form is invalid/);
	assert.match(decisions[1].step0, /Required field is empty/);
	assert.match(decisions[2].step0, /corrected form is valid/);
	for (const choices of decisions) assert.doesNotMatch(choices.step1, /invalid|empty|authorized/i);
	assert.doesNotMatch(JSON.stringify(decisions), /fixture-private-value/);
});

test('one reasoner screen plan drives three JEV form actions on the authorized form', async t => {
	const chromiumBrowser = await chromium.launch();
	t.after(() => chromiumBrowser.close());
	const page = await chromiumBrowser.newPage();
	const startUrl = 'http://qa.test/new';
	const writes = [];
	await page.route('http://qa.test/**', route => {
		if (route.request().method() === 'POST') {
			writes.push(route.request().postData());
			return route.fulfill({contentType:'text/html', body:'<h1>Record saved</h1>'});
		}
		return route.fulfill({contentType:'text/html', body:
			'<form action="/save" method="post"><label>Name<input required name="name"></label><button>Save record</button></form>' +
			'<form><button>Other form</button></form>'});
	});
	const browser = {
		openPage:async () => ({page,log:{}}), setActivePage() {},
		goto:(p,url) => p.goto(url), interact:action => action(), settle:async () => {}
	};
	let plans = 0;
	const decisions = [];
	const models = {
		reasonerAvailable:() => !plans, visionAvailable:() => false, jevAvailable:() => true,
		async chat() {
			plans++;
			const refs = await page.locator('input,button').evaluateAll(els => els.map(el => el.dataset.qaseRef));
			return {toolCalls:[{id:'plan',function:{name:'plan_form',arguments:JSON.stringify({focus:refs,inputs:{[refs[0]]:'Fixture marker'}})}}]};
		},
		async decide(_, {next}) {
			decisions.push(next.criteria);
			return {next:{type:'choice',choice:'step0'}};
		}
	};
	const {summary} = await explore({browser,profile:VIEWPORTS.desktop,startUrl,models,
		observeForms:true,saveTarget:{path:'/new',form:1},save:async () => 'receipt',
		blockedWrites:() => 0,maxSteps:5,deadline:Date.now()+30000});
	assert.equal(plans,1);
	assert.deepEqual(decisions.map(d => d.step0.split(' ')[0]),['click','type','click']);
	assert.ok(decisions.every(d => !d.step1));
	assert.doesNotMatch(JSON.stringify(decisions),/Fixture marker|qa\.test/);
	assert.deepEqual(writes,['name=Fixture+marker']);
	assert.equal(summary.formOutcomes[0].receipt.heading,'Record saved');
	assert.equal(summary.finished,true);
});

// Drive the real explorer with a fixed intent. The page's event listener is an
// independent witness of which control actually received the browser click.
for (const variant of ['working', 'copied', 'replaced', 'covered', 'wrong destination', 'unrelated page change']) {
	test(`Solutions click: ${variant}`, async t => {
		const chromiumBrowser = await chromium.launch();
		t.after(() => chromiumBrowser.close());
		const page = await chromiumBrowser.newPage();
		const clicks = [];
		await page.exposeFunction('witnessClick', id => clicks.push(id));
		await page.route('http://qa.test/**', route => {
			const heading = new URL(route.request().url()).pathname === '/pricing' ? 'Pricing' : 'Solutions';
			return route.fulfill({ contentType: 'text/html', body: route.request().url().endsWith('/')
				? '<nav><button id="top">Solutions</button></nav><footer><button id="bottom">Solutions</button></footer>'
				: `<h1>${heading}</h1>` });
		});
		const exercised = new Set();
		const browser = {
			openPage: async () => ({ page, log: {} }), setActivePage() {},
			goto: async (p, url) => {
				await p.goto(url);
				await p.evaluate(kind => {
					if (kind === 'unrelated page change') document.querySelector('nav').innerHTML = '<a id="top" href="/solutions">Solutions</a>';
					document.addEventListener('click', async event => {
						event.preventDefault();
						await window.witnessClick(event.target.id);
						if (kind === 'unrelated page change') {
							document.body.insertAdjacentHTML('beforeend', '<h2>New promotion</h2>');
							return;
						}
						location.href = event.target.id === 'top' && kind !== 'wrong destination' ? '/solutions' : '/pricing';
					});
				}, variant);
			},
			interact: action => action(),
			settle: async () => { if (clicks.length && variant !== 'unrelated page change') await page.waitForURL(url => url.pathname !== '/'); }
		};
		let step = 0;
		const models = {
		jevAvailable: () => true, decide: async () => ({next:{type:'choice',choice:'step0'}}),
			reasonerAvailable: () => true, visionAvailable: () => false,
			async chat(messages) {
				const evidence = messages.at(-1).content;
				if (step === 1 && variant === 'wrong destination' && evidence.includes('RESULT: URL changed to http://qa.test/pricing')) {
					step++;
					return { text: '', toolCalls: [{ id: 'issue', function: { name: 'report_issue', arguments: JSON.stringify({
						title: 'Solutions opens Pricing', category: 'navigation', severity: 'medium',
						expected: 'Open the Solutions page', actual: 'The Pricing page opened', evidence: 'The URL changed to /pricing'
					}) } }] };
				}
				if (step++) return { text: '', toolCalls: [{ id: 'end', function: { name: 'finish', arguments: '{}' } }] };
				const ref = /\b(e\d+) (?:button|a) "Solutions"/.exec(messages[1].content)[1];
				await page.evaluate(kind => {
					const original = document.querySelector('#top');
					if (kind === 'copied' || kind === 'replaced') {
						const copy = original.cloneNode(true);
						copy.id = 'promo';
						original.before(copy);
						if (kind === 'replaced') original.remove();
					}
					if (kind === 'covered') {
						const cover = document.createElement('div');
						cover.style.cssText = 'position:fixed;inset:0;background:white';
						document.body.append(cover);
					}
				}, variant);
				return { text: '', toolCalls: [{ id: 'click', function: { name: 'click', arguments: JSON.stringify({ ref, expect: 'Open the Solutions page' }) } }] };
			}
		};
		const result = await explore({ browser, profile: { label: 'Desktop' }, startUrl: 'http://qa.test/', models, exercised,
			blockedWrites: () => 0, save: async () => 'fixture-screenshot', deadline: Date.now() + 30000, maxSteps: 3 });
		const action = result.summary.trail[0];
		if (variant === 'covered' || variant === 'replaced') {
			assert.deepEqual(clicks, []);
			assert.equal(exercised.size, 0);
			if (variant === 'replaced') assert.match(action, /click e\d+ \(stale\).*Nothing dispatched/);
			else assert.match(action, /failed|no longer exists/i);
		} else if (variant === 'unrelated page change') {
			assert.deepEqual(clicks, ['top']);
			assert.equal(exercised.size, 0);
			assert.match(action, /Link destination unverified/);
		} else {
			assert.deepEqual(clicks, ['top']);
			assert.deepEqual([...exercised], ['Solutions']);
			assert.match(action, /click recipient: button e\d+/);
			assert.match(action, /expecting Open the Solutions page/);
			assert.match(action, variant === 'wrong destination' ? /URL changed to http:\/\/qa.test\/pricing/ : /URL changed to http:\/\/qa.test\/solutions/);
		}
		assert.deepEqual(result.candidates.map(issue => issue.title), variant === 'wrong destination' ? ['Solutions opens Pricing'] : []);
	});
}

test('losing a committed form response never sends the planned POST twice', async t => {
	const writes = [];
	const server = http.createServer(async (req, res) => {
		if (req.method === 'POST') {
			let body = '';
			for await (const chunk of req) body += chunk;
			writes.push(body);
			if (req.url === '/lost') { res.destroy(); return; }
			res.writeHead(201, {'Content-Type':'application/json'}).end('{"id":"one"}');
		} else res.writeHead(200, {'Content-Type':'text/html'}).end('Ready');
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
	const base = 'http://127.0.0.1:' + server.address().port;
	const browser = await createQaBrowser({session:{targetUrl:base,engine:'chromium'}, allowWrites:true,
		env:{...process.env,NODE_ENV:'test',QASE_BROWSER_ALLOWED_PRIVATE_HOSTS:'127.0.0.1'}});
	t.after(() => browser.close());
	for (const endpoint of ['/lost','/success']) {
		const {page} = await browser.openPage(VIEWPORTS.desktop);
		await page.goto(base);
		await page.evaluate(() => fetch('/warm').then(response => response.text()));
		browser.armPlannedPost(page,base + endpoint);
		const post = () => page.evaluate(async path => {
			try {
				const response = await fetch(path,{method:'POST',body:path});
				return [response.status,await response.json()];
			} catch { return null; }
		},endpoint);
		assert.deepEqual(await post(),endpoint === '/lost' ? null : [201,{id:'one'}]);
		assert.equal(await post(),null);
		assert.equal(browser.blocked(page).write_blocked,1);
		await page.close();
	}
	assert.deepEqual(writes,['/lost','/success']);
});

test('navigation evidence from the browser runtime', async t => {
	const server = http.createServer((request, response) => {
		response.setHeader('Content-Type', 'text/html');
		const variant = request.url.slice(1);
		const link = (attributes, href = '/solutions') => `<a href="${href}" ${attributes}>Solutions</a>`;
		const menu = '<ul id="menu" hidden><li><a href="/one">Business plans</a></li></ul>';
		const openMenu = 'onclick="event.preventDefault(); document.querySelector(\'#menu\').hidden=false"';
		const fixtures = {
			menu: link(`aria-controls="menu" ${openMenu}`) + menu,
			unrelated: link(openMenu) + menu,
			tab: link('target="_blank"'),
			blank: link('onclick="event.preventDefault(); window.open(\'about:blank\')"'),
			blocked: link('', 'https://outside.invalid/solutions')
		};
		response.end(fixtures[variant] ?? '<h1>Solutions</h1>');
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
	const base = `http://127.0.0.1:${server.address().port}`;
	const browser = await createQaBrowser({ session: { targetUrl: base, engine: 'chromium' },
		env: { ...process.env, NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' } });
	t.after(() => browser.close());
	for (const [variant, expected] of Object.entries({
		menu: /Submenu opened for "Solutions": Business plans/, unrelated: /Link destination unverified/,
		tab: /Link opened the expected new tab/, blank: /new tab opened.*not verified/,
		blocked: /Navigation blocked by this run's site scope/
	})) {
		await t.test(variant, async () => {
			const exercised = new Set();
			const models = {
		jevAvailable: () => true, decide: async () => ({next:{type:'choice',choice:'step0'}}), reasonerAvailable: () => true, visionAvailable: () => false, async chat(messages) {
				const ref = /\b(e\d+) a "Solutions"/.exec(messages[1].content)[1];
				return { toolCalls: [{ id: 'open', function: { name: 'click', arguments: JSON.stringify({ ref, expect: 'Open Solutions' }) } }] };
			} };
			const { summary } = await explore({ browser, profile: VIEWPORTS.desktop, startUrl: base + '/' + variant,
				models, exercised, blockedWrites: () => browser.blocked().write_blocked, maxSteps: 1, deadline: Date.now() + 30000 });
			assert.match(summary.trail[0], expected);
			assert.deepEqual([...exercised], variant === 'tab' ? ['Solutions'] : []);
			assert.deepEqual(summary.visited, [base + '/' + variant]);
		});
	}
});
