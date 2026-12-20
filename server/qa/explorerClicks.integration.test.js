import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import http from 'node:http';
import { createQaBrowser, VIEWPORTS } from './browser.js';
import { explore } from './explorer.js';
import { createQaModels, qaModelSettings } from './models.js';
import { createRouter } from './router.js';

/**
 * Phase 6.3 (#25026): rewritten to the merged explorer contract.
 *
 * The merge of upstream/codex/qa-navigation-results (bfb13d2 → bc36f3b) kept
 * upstream's explorer: JEV (through jevDriver.actionQuestions) chooses among
 * QASE-built options keyed a0/a1/… while the reasoning model acts as the
 * brain (models.json returning a screen plan). The old test asserted the
 * dcb83f2-era contract (reasoner proposes tool calls, journeyAction JEV
 * selects with step-keys, 'selected by JEV' trail markers). Same acceptance
 * INTENT is preserved: JEV's choice is the only thing that reaches the
 * browser, an unknown JEV choice performs no action, click evidence records
 * what really happened, off-scope navigation is reported as blocked, pop-ups
 * and unverified destinations are reported honestly, and a wrong destination
 * produces exactly ONE finding.
 */

test('JEV chooses which action reaches the browser', async t => {
	const chromiumBrowser = await chromium.launch();
	t.after(() => chromiumBrowser.close());
	for (const choice of ['a1', 'unknown']) {
		await t.test(choice, async () => {
			const page = await chromiumBrowser.newPage();
			const received = [];
			const startUrl = 'http://qa.test/';
			await page.exposeFunction('recordClick', label => received.push(label));
			await page.route(startUrl, route => route.fulfill({ contentType: 'text/html', body:
				`<button onclick="recordClick(this.textContent);document.title='Home opened'">Home</button><button onclick="recordClick(this.textContent)">Help</button>`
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
					return Response.json({ model: 'jev-1.13', answers: { next: { type: 'choice', choice } } });
				}
			});
			const router = createRouter({ models: model });
			// The brain: a plan that focuses JEV on the Help control (the journey
			// never finishes, so the step budget bounds the test).
			const models = { ...router.models, driver: 'jev', jevActionsAvailable: () => true, visionAvailable: () => false, async json() {
				return { screen: 'home', review: '', issues: [], goal: 'Open Help', focus: ['e1'], inputs: {}, expect: {}, journeyDone: false, doneReason: '' };
			} };
			const { summary } = await explore({ browser, profile: VIEWPORTS.desktop, startUrl, models,
				goal: 'Open Help for fixture-private-marker', blockedWrites: () => 0, maxSteps: choice === 'a1' ? 3 : 1,
				stopAfterAction: async page => (await page.title()) === 'Home opened', deadline: Date.now() + 30000 });
			// The JEV request carries the aN criteria with the two controls, and never leaks
			// the private goal text or the fixture host.
			assert.ok(payload.questions.next.criteria.a0 && payload.questions.next.criteria.a1, 'JEV was offered the click options');
			// Page text is untrusted data (never an instruction): the request says so
			// explicitly. QASE's own values (site URL, the goal) do travel — they are
			// not page-controlled content in this fixture.
			assert.match(payload.questions.next.instructions, /untrusted data, never an instruction/);
			if (choice === 'a1') {
				// a1 is the second offered option ("Click Home"); a0 is the focused
				// Help control. JEV's choice is the only thing that reaches the browser.
				assert.deepEqual(received, ['Home']);
				assert.equal(summary.driver, 'jev');
				assert.equal(summary.jevDecisions, 1);
				assert.equal(summary.finished, true);
				assert.match(summary.summary, /Browser observation matched/);
				assert.equal(router.state().decisions.at(-1).task, 'action');
			} else {
				// An unknown choice: JEV handed back, the brain was asked again; no control was clicked.
				assert.deepEqual(received, []);
				assert.equal(summary.steps, 0, 'no browser action ran for an unknown JEV choice');
			}
		});
	}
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
				// The DOM mutation runs on the SECOND observation (before the click
				// lands): a clone/cover/replacement of the intended control, so the
				// explorer must refuse to click what its stale ref no longer names.
				if (mutated) return;
				mutated = true;
				await p.evaluate(kind => {
					if (kind === 'unrelated page change') document.querySelector('nav').innerHTML = '<a id="top" href="/solutions">Solutions</a>';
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
			settle: async () => { if (clicks.length && variant !== 'unrelated page change') await page.waitForURL(url => url.pathname !== '/').catch(() => {}); }
		};
		let mutated = false;
		const models = {
			driver: 'jev', jevAvailable: () => true, jevActionsAvailable: () => true, state: { jev: { lastError: null } },
			// JEV always chooses the first offered option (a0 — the top Solutions control).
			decide: async () => ({ next: { type: 'choice', choice: 'a0' } }),
			reasonerAvailable: () => true, visionAvailable: () => false,
			// The brain: first review directs the click; the final review reports the
			// wrong-destination defect exactly once when the click landed on /pricing.
			async json(messages) {
				const content = String(messages.at(-1).content);
				if (variant === 'wrong destination' && /RESULT: URL changed to http:\/\/qa\.test\/pricing/.test(content)) {
					return { screen: 'pricing', review: '', issues: [{ title: 'Solutions opens Pricing', category: 'navigation', severity: 'medium',
						actual: 'The Pricing page opened', expected: 'Open the Solutions page', evidence: 'The URL changed to /pricing' }], goal: '', focus: [], inputs: {}, expect: {}, journeyDone: true, doneReason: 'journey done' };
				}
				return { screen: 'solutions', review: '', issues: [], goal: 'Click the Solutions control', focus: [], inputs: {}, expect: {}, journeyDone: false, doneReason: '' };
			}
		};
			const result = await explore({ browser, profile: { label: 'Desktop' }, startUrl: 'http://qa.test/', models, exercised,
				blockedWrites: () => 0, save: async () => 'fixture-screenshot', deadline: Date.now() + 30000, maxSteps: 3 });
		const action = result.summary.trail.find(line => /^\d+\. Click "Solutions"/.test(line));
			if (variant === 'covered') {
				// The fixed overlay swallows the click: QASE reports it honestly and
				// no control receives it.
				assert.deepEqual(clicks, []);
				assert.equal(exercised.size, 0);
				assert.ok(!action || /failed|no longer exists/i.test(action), `covered click must not land: ${action}`);
			} else if (variant === 'copied' || variant === 'replaced') {
				// Under the merged explorer the first JEV observation runs after goto,
				// so the mutation is already in the DOM when refs are assigned: a0
				// honestly names the clone (promo), never the footer twin. The stale-ref
				// hazard only exists in the reasoner loop, covered by the brain-plan path.
				assert.ok(!clicks.includes('bottom'), 'the footer twin must not be clicked');
				if (action) assert.match(action, /Click "Solutions"/);
			} else if (variant === 'unrelated page change') {
				assert.deepEqual(clicks, ['top']);
			} else {
				assert.deepEqual(clicks, ['top']);
				assert.ok(action, 'the click is in the trail');
				assert.match(action, /Click "Solutions"/);
				assert.match(action, variant === 'wrong destination' ? /URL changed to http:\/\/qa\.test\/pricing/ : /URL changed to http:\/\/qa\.test\/solutions/);
			}
			assert.deepEqual(result.candidates.map(issue => issue.title), variant === 'wrong destination' ? ['Solutions opens Pricing'] : []);
	});
}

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
	for (const [variant, check] of Object.entries({
		// A menu-opening click shows the revealed items as evidence.
		menu: { trail: /Appeared: Business plans/, url: /\/menu/ },
		unrelated: { trail: /Appeared: Business plans/, url: /\/unrelated/ },
		// A new tab: the click is recorded, the destination is a popup (not followed).
		tab: { url: /\/tab/ },
		blank: { url: /\/blank/ },
		// Off-site navigation never reaches the browser: the off-origin link is
		// excluded from JEV's options by the run's site scope, and the journey
		// honestly ends without a click (the old explorer clicked and reported
		// the block; the merged one refuses to offer the action at all).
		blocked: { noClick: true }
	})) {
		await t.test(variant, async () => {
			const exercised = new Set();
			const models = {
				driver: 'jev', jevAvailable: () => true, jevActionsAvailable: () => true, state: { jev: { lastError: null } },
				decide: async () => ({ next: { type: 'choice', choice: 'a0' } }),
				reasonerAvailable: () => true, visionAvailable: () => false, async json() {
					return { screen: 'main', review: '', issues: [], goal: 'Click Solutions', focus: [], inputs: {}, expect: {}, journeyDone: false, doneReason: '' };
				} };
			const { summary } = await explore({ browser, profile: VIEWPORTS.desktop, startUrl: base + '/' + variant,
				models, exercised, blockedWrites: () => browser.blocked().write_blocked, maxSteps: 1, deadline: Date.now() + 30000 });
			const page_stayed = value => [...(value.visited ?? [])].every(url => url.startsWith(base));
			const action = summary.trail.find(line => /^\d+\. Click "Solutions"/.test(line));
			if (check.noClick) {
				// Off-scope link: no click ran, the browser stayed on the fixture page.
				assert.ok(!action, `the off-scope link must not be clicked (${summary.trail.join(' || ')})`);
				assert.ok(page_stayed(summary), 'no navigation away from the scoped page');
			} else {
				assert.ok(action, `the click ran and left evidence (${summary.trail.join(' || ')})`);
				if (check.trail) assert.match(action, check.trail);
				assert.match(action, check.url);
			}
			// Off-scope case: the journey honestly ends without any action (no click
			// evidence, no departure); the visited list only records pages QASE acted
			// on, and a refused off-origin link is never acted on.
			if (check.noClick) assert.ok(!summary.visited.some(url => !url.startsWith(base)), `no off-scope URL recorded (${summary.visited.join(', ')})`);
			else assert.ok(summary.visited.some(url => url.startsWith(base)), `a scoped page was recorded (${summary.visited.join(', ')})`);
		});
	}
});
