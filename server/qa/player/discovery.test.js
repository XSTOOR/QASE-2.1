import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { routeUrl, mergeObservations, prioritizeLinks, journeyChoices } from './discovery.js';
import { boundedStep, matchingControl, runViewJourney } from './journey.js';
import { combineChecks, featureChecks, planSuites } from './suites.js';
import { chooseTools } from './decide.js';
import { clearBlockers } from './blockers.js';
import { observe, observedElements } from '../explorer.js';

const url = 'https://example.test/';
const link = { url: url + 'plans', visible: true, label: 'Plans', region: 'nav' };
const page = { url, internal: [link], external: [], headings: [], features: { search: 0 }, fingerprint: 'a', layout: 'l' };

test('preserves query and hash routes, collapses ordinary anchors and rejects non-web URLs and userinfo', () => {
	assert.equal(routeUrl('/a/../b?q=x#section', url), url + 'b?q=x');
	assert.equal(routeUrl('#/p?item=3', url), url + '#/p?item=3');
	assert.equal(routeUrl('#!/p', url), url + '#!/p');
	for (const input of ['javascript:alert(1)', 'mailto:test', 'data:,test', 'https://name:pw@example.test/', 'http://[bad']) assert.equal(routeUrl(input, url), undefined);
});

test('one view can add a route, change a fingerprint, or reveal a hidden control', () => {
	const other = { ...page, features: { search: 1, animated: true }, fingerprint: 'b', internal: [link, { ...link, label: 'Contact', url: url + 'contact', region: 'body' }] };
	const combined = mergeObservations([{ ...page, internal: [{ ...link, visible: false }] }, other]);
	assert.equal(combined.internal.length, 2);
	assert.equal(combined.internal[0].visible, true);
	assert.equal(combined.features.search, 1);
	assert.equal(combined.features.animated, true);
	assert.notEqual(combined.fingerprint, mergeObservations([page, page]).fingerprint);
	assert.equal(prioritizeLinks(combined.internal, 'Test Contact first')[0].label, 'Contact');
});

test('JEV selects only observed journeys and cannot invent tools, URLs or categories', async () => {
	const observed = { ...page, internal: [link, { ...link, label: 'Remove account' }, { ...link, label: 'Hidden', visible: false }] };
	assert.equal(journeyChoices(observed).length, 1);
	const decide = async choice => chooseTools([{ id: 'basic', always: true }, { id: 'forms', applies: () => false }], observed,
		{ discover: true, suggestJourney: true }, { models: { jevAvailable: () => true, decide: async () => ({ pageType: { choice: 'bogus' }, journey: { choice } }) } });
	const result = await decide('j0');
	assert.equal(result.pageType, 'unknown');
	assert.equal(result.journey.start, url);
	assert.match(result.journey.goal, /Plans/);
	assert.deepEqual(result.run.map(tool => tool.id), ['basic']);
	assert.equal((await decide('https://untrusted.test/')).journey, undefined);
});

test('cross-view actions use unique semantics, never an index or a duplicate accessible name', () => {
	const source = { tag: 'a', name: ' Plans ', href: '/plans', ref: 'e1' };
	const target = { ...source, name: 'plans', href: url + 'plans', ref: 'e4' };
	const match = (...elements) => matchingControl(source, { elements, url }, url);
	assert.equal(match({ ...target, href: '/other' }, target), target);
	assert.equal(match(target, { ...target, ref: 'e2' }), undefined);
	for (const change of [{ disabled: true }, { covered: true }, { role: 'button' }, { sensitive: true }, { ref: 'bad' }, { href: 'https://other.test/plans' }]) {
		assert.equal(match({ ...target, ...change }), undefined);
	}
});

test('a wedged renderer and cancellation both release the action barrier', async () => {
	const stuck = () => new Promise(() => {});
	await assert.rejects(boundedStep(stuck, 5), { name: 'TimeoutError' });
	const controller = new AbortController();
	const pending = boundedStep(stuck, 5000, controller.signal);
	controller.abort();
	await assert.rejects(pending, { name: 'AbortError' });
	await assert.rejects(boundedStep(() => assert.fail(), 5000, controller.signal), { name: 'AbortError' });
});

test('an unavailable JEV cannot trigger a fallback reasoning call during a journey', async () => {
	const { summary } = await runViewJourney({ views: [{}], models: { jevActionsAvailable: () => false, chat: () => assert.fail() } });
	assert.equal(summary.skipped, 'JEV unavailable');
	assert.equal(summary.steps, 0);
});

test('feature suites schedule each eligible target once and retain partial results', () => {
	const plan = planSuites({ pages: Array.from({ length: 6 }, (_, i) => ({ url: url + i, featuresRaw: { search: 1 }, state: i === 0 ? 'blocked' : 'passed' })) });
	const checks = featureChecks(plan, new Map([['search/' + url + '1', {}]]));
	assert.deepEqual(checks.map(item => item.targets), [[url + '2'], [url + '3'], [url + '4']]);
	const result = combineChecks(checks[0], [{ tested: 1, candidates: ['a'], evidence: ['OK'] }, { tested: 0, evidence: [], candidates: [], error: 'timeout' }]);
	assert.equal(result.error, 'timeout');
	assert.equal(result.tested, 1);
	assert.deepEqual(result.candidates, ['a']);
});

test('a nested location prompt cannot submit authentication fields or expose their values', async () => {
	const browser = await chromium.launch();
	try {
		const tab = await browser.newPage();
		await tab.setContent('<div role="dialog" aria-modal="true" style="position:fixed;inset:0;z-index:50;background:white"><input autocomplete="one-time-code" value="test-private-value"><div class="modal-inner"><input name="city" placeholder="Your city"><button onclick="window.submitted=true">Continue</button></div></div>');
		const result = await clearBlockers(tab);
		assert.ok(result.blocked);
		assert.deepEqual(result.filled, []);
		assert.equal(await tab.locator('[name=city]').inputValue(), '');
		assert.equal(await tab.evaluate(() => window.submitted), undefined);
		const text = await observe(tab, {});
		assert.ok(!JSON.stringify([text, observedElements(tab)]).includes('test-private-value'));
	} finally { await browser.close(); }
});

test('a refused write is excused only for a fresh successful document at the clicked destination', { timeout: 30_000 }, async () => {
	const chromiumBrowser = await chromium.launch();
	const writes = new WeakMap();
	const blocked = new WeakSet();
	const browser = {
		async openPage(profile) {
			const tab = await chromiumBrowser.newPage();
			const context = tab.context();
			await tab.route('**/*', async route => {
				const request = route.request();
				if (request.method() === 'POST') {
					writes.set(context, (writes.get(context) ?? 0) + 1);
					return route.abort();
				}
				const html = body => route.fulfill({ contentType: 'text/html', body });
				if (request.url() === url) {
					const script = profile.name === 'redirect' ? `<script>document.querySelector("a").addEventListener("click", e => {
						e.preventDefault(); location.replace("/wrong");
					})</script>` : profile.name === 'history' ? `<script>document.querySelector("a").addEventListener("click", e => {
						e.preventDefault(); history.pushState({}, "", "/plans"); fetch("/log", {method:"POST"}).catch(()=>{});
					})</script>` : '';
					return html('<a href="/plans">Plans</a>' + script);
				}
				if (profile.name === 'blocked') blocked.add(context);
				if (profile.name === 'slow') await new Promise(resolve => setTimeout(resolve, 4800));
				return route.fulfill({ status: profile.name === 'error' ? 500 : 200, contentType: 'text/html',
					body: '<h1>Plan details</h1><script>fetch("/log", {method:"POST"}).catch(()=>{})</script>' });
			});
			return { page: tab, log: {} };
		},
		goto: (tab, target) => tab.goto(target),
		inScope: current => current.startsWith(url),
		setActivePage() {},
		interact: task => task(),
		activate: (locator, options) => locator.click(options)
	};
	try {
		let decisions = 0;
		const { summary } = await runViewJourney({
			views: ['slow', 'history', 'redirect', 'blocked', 'error'].map(name => ({ browser, label: name, profile: { name } })),
			startUrl: url, goal: 'Open Plans', maxSteps: 2, deadline: Date.now() + 20_000,
			models: { jevActionsAvailable: () => true, decide: async () => ({ next: { choice: decisions++ ? 'finish' : 'a0' } }) },
			blockedWritesIn: context => writes.get(context) ?? 0,
			blockedNavigationIn: context => Number(blocked.has(context)),
			onVisit() {}, onStep() {}
		});
		assert.deepEqual(summary.trace.map(event => event.status),
			['executed', 'write blocked', 'write blocked', 'navigation blocked', 'HTTP 500']);
		assert.equal(summary.trace[0].backgroundWrites, 1);
		assert.deepEqual(summary.visited, [url + 'plans']);
	} finally { await chromiumBrowser.close(); }
});

test('a control replaced while JEV is thinking cannot inherit the earlier action', { timeout: 30_000 }, async () => {
	const chromiumBrowser = await chromium.launch();
	let tab;
	let activations = 0;
	const browser = {
		openPage: async () => {
			tab = await chromiumBrowser.newPage();
			await tab.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<button>Show details</button>' }));
			return { page: tab, log: {} };
		},
		goto: (page, target) => page.goto(target),
		inScope: current => current === url,
		setActivePage() {},
		interact: task => task(),
		activate: () => { activations++; },
		settle() {}
	};
	try {
		const { summary } = await runViewJourney({
			views: [{ browser, engine: 'chromium', label: 'Desktop', profile: { viewport: { width: 800, height: 600 } } }],
			startUrl: url, goal: 'Show details', maxSteps: 2, deadline: Date.now() + 10_000,
			models: {
				jevActionsAvailable: () => true,
				decide: async () => {
					await tab.locator('button').evaluate(button => { button.textContent = 'Other action'; });
					return { next: { choice: 'a0' } };
				}
			},
			blockedWritesIn: () => 0, onVisit() {}, onStep() {}
		});
		assert.equal(activations, 0);
		assert.equal(summary.trace[0].status, 'missing or ambiguous control');
		assert.ok(tab.isClosed());
	} finally { await chromiumBrowser.close(); }
});
