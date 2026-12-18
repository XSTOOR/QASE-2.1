/**
 * Page-by-page order: a quick map, then each page tested completely (most
 * important first) before the next; site-wide checks once at the end.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createAppGraph } from './appGraph.js';
import { navigateDocument } from './browser.js';
import { createPlan, scenariosByPage, revisePlan, nextScenario } from './planner.js';
import { engineOptions, openInteractionPage, pageCheckSlice, runPublicPage, scenarioEvidence, selectFilmstrips } from './engine.js';

test('an initial public document timeout can recover once before any clicks', async () => {
	const timeout = Object.assign(new Error('page.goto: Timeout 15000ms exceeded.'), { name: 'TimeoutError' });
	const evidence = [], budgets = [];
	const result = await openInteractionPage(async budget => {
		budgets.push(budget);
		if (budgets.length === 1) throw timeout;
		return 'loaded';
	}, Date.now() + 25000, () => false, evidence);
	assert.equal(result, 'loaded');
	assert.equal(budgets[0].commitTimeoutMs, 15000);
	assert.ok(budgets[0].timeoutMs > 20000 && budgets[0].timeoutMs <= 25000);
	assert.ok(budgets[1].timeoutMs <= 25000);
	assert.equal(budgets[1].commitTimeoutMs, undefined);
	assert.equal(evidence.length, 1);
	for (const [error, stopped, attempts] of [[timeout, false, 2], [timeout, true, 1],
		[new Error('scope blocked'), false, 1], [Object.assign(new Error('locator.click: timeout'), { name: 'TimeoutError' }), false, 1]]) {
		let calls = 0;
		await assert.rejects(openInteractionPage(async () => { calls++; throw error; }, Infinity, () => stopped, []), error);
		assert.equal(calls, attempts);
	}
});

test('a committed interaction document keeps its DOM readiness budget and is never retried for a slow script', async () => {
	for (const slow of [false, true]) {
		let calls = 0, waits = 0;
		const response = {};
		const error = Object.assign(new Error('page.waitForLoadState: Timeout exceeded.'), { name: 'TimeoutError' });
		const page = {
			async goto(url, options) {
				calls++;
				assert.deepEqual(options, { waitUntil: 'commit', timeout: 15000 });
				return response;
			},
			async waitForLoadState(state, { timeout }) {
				waits++;
				assert.equal(state, 'domcontentloaded');
				assert.ok(timeout > 20000 && timeout <= 30000);
				if (slow) throw error;
			}
		};
		const open = ({ timeoutMs, commitTimeoutMs }) => navigateDocument(page, '/', timeoutMs, commitTimeoutMs);
		const result = openInteractionPage(open, Infinity, () => false, []);
		if (slow) await assert.rejects(result, error);
		else assert.equal(await result, response);
		assert.equal(calls, 1);
		assert.equal(waits, 1);
	}
});

test('interaction evidence retains both viewports and repeat measurements without lifting unrelated limits', () => {
	const lines = ['desktop', 'mobile'].flatMap(name => [name + ' summary',
		...Array.from({ length: 8 }, (_, i) => [name + ' click ' + i, name + ' repeat ' + i]).flat()]);
	assert.equal(lines.length, 34);
	const saved = scenarioEvidence('interactions', [...lines, 'extra'], 8, value => value.replace('repeat', 'verified'));
	assert.equal(saved.length, 34);
	assert.equal(saved.at(-1), 'mobile verified 7');
	assert.equal(scenarioEvidence('forms', lines, 8, String).length, 12);
	assert.equal(scenarioEvidence('interactions', ['x'.repeat(500)], 8, String)[0].length, 400);
});

test('filmstrip review includes the phone menu even when the desktop fills eight slots first', () => {
	const desktop = Array.from({ length: 8 }, (_, i) => 'desktop ' + i);
	const phone = ['menu', 'help'];
	assert.deepEqual(selectFilmstrips([desktop, phone], 8),
		['desktop 0', 'menu', 'desktop 1', 'help', ...desktop.slice(2, 6)]);
	assert.deepEqual(selectFilmstrips([[], phone], 1), ['menu']);
	assert.deepEqual(selectFilmstrips([desktop], 8), desktop);
	assert.deepEqual(selectFilmstrips([desktop, phone], 0), []);
});

test('public page keeps the audit alone, serializes JEV, and joins outstanding links', async () => {
	const group = ['navigation', 'forms', 'page_audit', 'interactions', 'media'].map((unit, i) =>
		({ unit, scoped: i < 2, standardCheck: i >= 2, state: 'pending' }));
	const events = [];
	let choosing = false;
	const tick = () => new Promise(resolve => setImmediate(resolve));
	const count = await runPublicPage({
		group, slots: 6, deadline: Date.now() + 90000, stopped: () => false,
		async run(item) {
			events.push(item.unit);
			await tick();
			item.state = 'passed';
			events.push('done ' + item.unit);
		},
		async select(item) {
			assert.equal(choosing, false);
			choosing = true;
			events.push(item.unit);
			await tick();
			if (item.unit === 'navigation') item.navigation = { remaining: 2 };
			item.state = 'inconclusive';
			choosing = false;
			return 1;
		},
		async drain(slots, takeMore) {
			assert.equal(slots, 3);
			assert.equal(takeMore(), true);
			events.push('drain');
			await tick();
			await tick();
			assert.equal(takeMore(), false);
			events.push('joined');
		}
	});
	assert.equal(count, group.length);
	assert.deepEqual(events.slice(0, 2), ['page_audit', 'done page_audit']);
	assert.ok(events.indexOf('drain') < events.indexOf('done interactions'));
	assert.equal(events.at(-1), 'joined');
});

test('a two-slot public page stops without starting queued work or extra link workers', async () => {
	const group = [{ scoped: true, unit: 'navigation' }, { standardCheck: true, unit: 'media' },
		{ standardCheck: true, unit: 'keyboard' }].map(check => ({ ...check, state: 'pending' }));
	let stopped = false;
	const count = await runPublicPage({
		group, slots: 2, deadline: Date.now() + 90000, stopped: () => stopped,
		async select(item) { item.state = 'inconclusive'; item.navigation = {}; return 1; },
		async run(item) { item.state = 'passed'; stopped = true; },
		async drain() { assert.fail('No spare slots'); }
	});
	assert.equal(count, 2);
	assert.equal(group[2].state, 'pending');
});

test('only a spare public slot can load the planned phone document while desktop JEV is busy', async () => {
	for (const mode of ['pair', 'busy', 'stop', 'failure', 'desktop', 'write', 'different page']) {
		const group = ['primary', 'mobile'].flatMap(profile => ['layout', 'scroll'].map(unit => ({
			unit, profile, page: '/pricing', scoped: true, state: 'pending', sideEffects: false,
			layoutScope: profile === 'primary' ? 'desktop-layout' : 'mobile-layout'
		})));
		if (mode === 'desktop') group.splice(2);
		if (mode === 'write') group[2].sideEffects = true;
		if (mode === 'different page') group[2].page = '/about';
		const events = [];
		let stop = false;
		let resolveLoad;
		const tab = { page: { close: async () => events.push('close') } };
		if (mode === 'busy') group.push({ unit: 'media', standardCheck: true, state: 'pending' });
		const count = await runPublicPage({ group, slots: mode === 'busy' ? 2 : 6,
			deadline: Date.now() + 90000, stopped: () => stop,
			async run(item) { item.state = 'passed'; },
			async prepareDocument(item) {
				assert.equal(item, group[2]);
				events.push('load');
				if (mode === 'failure') throw Error('load unavailable');
				return new Promise(resolve => { resolveLoad = resolve; });
			},
			async select(item, end, prepared) {
				events.push(item.profile);
				if (item.profile === 'primary') {
					assert.equal(prepared, undefined);
					resolveLoad?.(tab);
					stop = mode === 'stop';
				} else assert.equal(prepared, mode === 'pair' ? tab : undefined);
				for (const check of group.filter(check => check.profile === item.profile)) check.state = 'passed';
				return 2;
			}
		});
		assert.equal(count, stop ? 2 : group.length);
		assert.deepEqual(events, [
			...(['pair', 'stop', 'failure'].includes(mode) ? ['load'] : []), 'primary',
			...(stop ? ['close'] : mode === 'desktop' ? [] : ['mobile'])
		], mode);
	}
});

test('a spare slot prepares only the next planned public document, with one decision at a time', async () => {
	const group = ['navigation','forms','desktop-layout','mobile-layout'].map((id, i) => ({
		unit: i < 2 ? id : 'layout', layoutScope: id, profile: i === 3 ? 'mobile' : 'primary',
		scoped: true, state: 'pending', page: '/pricing', sideEffects: false
	}));
	const loads = [], selected = [];
	await runPublicPage({ group, slots: 6, deadline: Date.now() + 90000, stopped: () => false,
		async prepareDocument(item) { loads.push(item); return { item }; },
		async select(item, end, prepared) {
			assert.equal(prepared?.item, selected.length ? item : undefined);
			assert.deepEqual(loads, group.slice(1, selected.length + 2));
			selected.push(item);
			item.state = 'passed';
			return 1;
		}
	});
	assert.deepEqual(selected, group);
});

test('without forms, navigation prepares desktop layout and releases its spare slot on the last mobile decision', async () => {
	const group = ['navigation', 'desktop-layout', 'mobile-layout'].map((id, index) => ({
		unit: index ? 'layout' : 'navigation', profile: index === 2 ? 'mobile' : 'primary',
		layoutScope: id, scoped: true, state: 'pending', page: '/about', sideEffects: false
	}));
	const loads = [], used = [], available = [];
	let capacity;
	const count = await runPublicPage({ group, slots: 6, deadline: Date.now() + 90000, stopped: () => false,
		queuedLinks: () => true,
		async drain(slots, active, free) { capacity = free; },
		async prepareDocument(item) { loads.push(item); return { item }; },
		async select(item, deadline, prepared) {
			used.push(prepared?.item);
			available.push(capacity());
			item.state = 'passed';
			return 1;
		}
	});
	assert.equal(count, 3);
	assert.deepEqual(loads, group.slice(1));
	assert.deepEqual(used, [undefined, ...group.slice(1)]);
	assert.deepEqual(available, [4, 4, 5]);
});

const OPTIONS = { secondaryPages: 4, interactionPages: 3, maxPages: 12, maxScenarios: 200 };

function graph() {
	const model = createAppGraph();
	model.addPage('https://app.test/', { status: 200, heading: 'Home', features: { navigation: 1, menus: 2 }, discoveredBy: 'observe', audited: false, auth: 'public' });
	model.addPage('https://app.test/contact', { status: 200, heading: 'Contact', features: { forms: 1 }, discoveredBy: 'crawl', audited: false, auth: 'public' });
	model.addPage('https://app.test/privacy', { status: 200, heading: 'Privacy', features: {}, discoveredBy: 'crawl', audited: false, auth: 'public' });
	model.addPage('https://app.test/login', { status: 200, heading: 'Sign in', login: true, features: { forms: 1 }, discoveredBy: 'crawl', audited: false, auth: 'public' });
	return model;
}

/** Runs the plan to the end, returning the scenarios in the order they would run. */
function drain(plan) {
	const order = [];
	let item;
	while ((item = nextScenario(plan))) {
		if (item.phase === 'page') plan.currentPage = item.page;
		item.state = 'passed';
		order.push(item);
	}
	return order;
}

test('Firefox warms the next desktop page during mobile work and hands it to only the matching form', async () => {
	const group = ['navigation', 'forms', 'layout', 'scroll', 'layout', 'scroll'].map((unit, index) => ({
		unit, scoped: true, page: '/notes', state: 'pending', profile: index >= 4 ? 'mobile' : 'primary',
		layoutScope: index >= 4 ? 'mobile-layout' : 'desktop-layout'
	}));
	const events = [];
	const count = await runPublicPage({ group, slots: 5, firefox: true, deadline: Date.now() + 120000, stopped: () => false,
		async prepareDocument(check) { events.push('load ' + check.profile); return { check }; },
		async select(first, end, prepared, handoff) {
			events.push(first.profile + ' ' + first.unit);
			first.state = 'passed';
			if (first.unit === 'layout') {
				assert.equal(prepared.check, first);
				group[group.indexOf(first)+1].state = 'passed';
				if (first.profile === 'primary') {
					assert.equal(handoff({ ...group[1], page: '/other' }, prepared), false);
					assert.equal(handoff(group[1], prepared), true);
				}
				return 2;
			}
			if (first.unit === 'forms') assert.equal(prepared.check, group[2]);
			return 1;
		}
	});
	assert.equal(count, 6);
	assert.deepEqual(events, ['load mobile', 'primary navigation', 'load primary', 'mobile layout', 'primary layout', 'primary forms']);
});

test('Firefox warms a separate layout document when the reasoner prefers forms first', async () => {
	const group = ['navigation', 'forms', 'layout', 'scroll', 'layout', 'scroll'].map((unit, index) => ({
		unit, scoped: true, page: '/notes', state: 'pending', profile: index >= 4 ? 'mobile' : 'primary',
		layoutScope: index >= 4 ? 'mobile-layout' : 'desktop-layout'
	}));
	const loads = [], selected = [];
	await runPublicPage({ group, slots: 5, firefox: true, deadline: Date.now() + 120000, stopped: () => false,
		priorities: ['navigation', 'forms', 'layout', 'scroll'],
		async prepareDocument(check) { loads.push(check); return { check }; },
		async select(first, end, prepared) {
			selected.push(first);
			assert.equal(prepared?.check, first === group[0] ? undefined : first);
			first.state = 'passed';
			if (first.unit !== 'layout') return 1;
			group[group.indexOf(first) + 1].state = 'passed';
			return 2;
		}
	});
	assert.deepEqual(selected, [group[0], group[4], group[1], group[2]]);
	assert.deepEqual(loads, selected.slice(1));
});

test('Firefox gives pending mobile layout and scroll a turn before the rest of the desktop jobs', async () => {
	const group = ['navigation', 'forms', 'layout', 'scroll', 'layout', 'scroll'].map((unit, index) => ({
		unit, scoped: true, page: '/about/', state: 'pending', profile: index >= 4 ? 'mobile' : 'primary',
		layoutScope: index >= 4 ? 'mobile-layout' : 'desktop-layout'
	}));
	const order = [];
	const deadline = Date.now() + 80000;
	const count = await runPublicPage({ group, slots: 4, firefox: true, deadline, stopped: () => false,
		async prepareDocument(item) { return { item, page: { close() { throw Error('unused document'); } } }; },
		async select(first, end, prepared) {
			if (first === group[4]) assert.equal(prepared.item, first);
			if (first === group[0] && order.length === 0) {
				assert.ok(end <= deadline - 40000);
				group[1].state = 'passed'; // JEV chose forms first
				order.push('forms');
			} else {
				first.state = 'passed';
				order.push(first.profile + ':' + first.unit);
			}
			return 1;
		}
	});
	assert.equal(count, 6);
	assert.deepEqual(order, ['forms', 'mobile:layout', 'mobile:scroll', 'primary:layout', 'primary:scroll', 'primary:navigation']);
});

test('public forms share time with paired viewport loads and every remaining check still runs', async () => {
	const group = [{ unit: 'forms' }, ...['desktop', 'mobile'].flatMap(profile =>
		['layout', 'scroll'].map(unit => ({ unit, profile, layoutScope: profile + '-layout' })))]
		.map(item => ({ ...item, scoped: true, state: 'pending' }));
	const now = Date.now(), deadline = now + 70000;
	const calls = [];
	const count = await runPublicPage({ group, slots: 3, deadline, stopped: () => false,
		async select(item, end) {
			assert.ok(end <= deadline);
			if (item.unit === 'forms') assert.equal(end, deadline - 20000);
			calls.push(item);
			// Simulate a page change between width and scroll, requiring another decision.
			item.state = 'passed';
			return 1;
		}
	});
	assert.equal(count, 5);
	assert.deepEqual(calls, group);
});

test('a scoped navigation check leaves room for the rest of its page, including short budgets', () => {
	const nav = { unit: 'navigation', scoped: true };
	const mixed = [nav, { unit: 'forms' }, { unit: 'layout' }, { unit: 'scroll' }, { unit: 'page_audit' }, { unit: 'ui_map' }];
	assert.equal(pageCheckSlice(nav, mixed, 90000), 22500);
	assert.equal(pageCheckSlice(nav, mixed, 10000), 6000);
	assert.equal(pageCheckSlice(nav, [nav], 90000), 90000);
});

test('page order is the default; QASE_QA_ORDER=unit keeps the previous order', () => {
	assert.equal(engineOptions({}).order, 'page');
	assert.equal(engineOptions({ QASE_QA_ORDER: 'unit' }).order, 'unit');
	assert.ok(engineOptions({}).maxScenarios >= 150, 'one group of checks per page needs room in the plan');
});

test('security and quick site checks run first, then each page completely, then the rest once', () => {
	const model = graph();
	const plan = createPlan();
	revisePlan(plan, scenariosByPage({ graph: model, start: 'https://app.test/', signedIn: false, options: OPTIONS }), { journeys: [{ goal: 'Cross-page flow', phase: 'site' }] });
	const order = drain(plan);
	// Security and the quick site-wide checks come before any page, so a long run never drops them.
	const firstPage = order.findIndex(item => item.phase === 'page');
	assert.deepEqual(order.slice(0, firstPage).map(item => item.phase), Array(firstPage).fill('site_first'));
	for (const unit of ['security_origin', 'injection', 'redirects']) assert.ok(order.slice(0, firstPage).some(item => item.unit === unit), `${unit} runs first`);
	const pagesInOrder = order.filter(item => item.phase === 'page').map(item => item.page);
	// Contiguous: once a page is left, it never comes back.
	const seen = [];
	for (const url of pagesInOrder) if (seen.at(-1) !== url) { assert.ok(!seen.includes(url), `${url} was revisited after moving on`); seen.push(url); }
	assert.equal(seen[0], 'https://app.test/', 'the start page is tested first');
	assert.ok(!seen.includes('https://app.test/login'), 'the sign-in page is not tested as a content page');
	// Within each page: audit, then its UI map, then the journey, then the rest.
	for (const url of seen) {
		const units = order.filter(item => item.page === url).map(item => item.unit);
		assert.equal(units[0], 'page_audit', `${url}: ${units.join(', ')}`);
		for (const later of ['forms', 'interactions', 'search']) if (units.includes(later)) assert.ok(units.indexOf('ui_map') < units.indexOf(later), `${url}: the page is mapped before ${later}`);
		if (units.includes('explore')) assert.equal(units.at(-1), 'explore', `${url}: the journey runs last, after the measured checks`);
	}
	// Journeys only where there is something to use: not on a plain text page.
	assert.ok(order.some(item => item.page === 'https://app.test/' && item.unit === 'explore'));
	assert.ok(!order.some(item => item.page === 'https://app.test/privacy' && item.unit === 'explore'));
	assert.ok(order.some(item => item.page === 'https://app.test/contact' && item.unit === 'forms'), 'the contact form is tested with its page');
	// The other site-wide checks come after every page, each exactly once; the visual review is last.
	const firstSite = order.findIndex(item => item.phase === 'site');
	assert.ok(order.slice(firstSite).every(item => item.phase === 'site'));
	for (const unit of ['security_origin', 'links', 'redirects', 'seo']) assert.equal(order.filter(item => item.unit === unit).length, 1, unit);
	assert.ok(order.slice(firstSite).some(item => item.goal === 'Cross-page flow'), 'cross-page journeys run after the pages');
	assert.equal(order.at(-1).unit, 'visual');
});

test('a page found while testing joins the queue and gets its own complete test', () => {
	const model = graph();
	const plan = createPlan();
	revisePlan(plan, scenariosByPage({ graph: model, start: 'https://app.test/', signedIn: false, options: OPTIONS }));
	// Test the first page, then the UI walk finds a new screen.
	let item;
	while ((item = nextScenario(plan)) && (item.phase === 'site_first' || item.page === 'https://app.test/')) { if (item.page) plan.currentPage = item.page; item.state = 'passed'; }
	model.addPage('https://app.test/settings', { status: 200, heading: 'Settings', features: { forms: 2 }, discoveredBy: 'crawl', audited: false, auth: 'public' });
	const revision = revisePlan(plan, scenariosByPage({ graph: model, start: 'https://app.test/', signedIn: false, options: OPTIONS }), { trigger: 'new page' });
	assert.ok(revision);
	const added = plan.scenarios.filter(entry => revision.added.includes(entry.id));
	const pageAdded = added.filter(entry => entry.phase === 'page');
	assert.ok(pageAdded.length && pageAdded.every(entry => entry.page === 'https://app.test/settings'), 'only the new page gets page checks; nothing is repeated');
	// Site-wide checks are extended with the new page only, still running once at the end.
	assert.ok(added.filter(entry => entry.phase !== 'page').every(entry => entry.targets.length === 1 && entry.targets[0] === 'https://app.test/settings'));
	assert.ok(['page_audit', 'ui_map'].every(unit => added.some(entry => entry.phase === 'page' && entry.unit === unit)));
	// The first page is never re-run.
	const rest = drain(plan);
	assert.ok(!rest.some(entry => entry.page === 'https://app.test/' && entry.phase === 'page'));
	assert.ok(rest.some(entry => entry.page === 'https://app.test/settings' && entry.unit === 'forms'));
});

test('no journeys are planned when no model can drive them', () => {
	const scenarios = scenariosByPage({ graph: graph(), start: 'https://app.test/', signedIn: false, options: { ...OPTIONS, journeysAvailable: false } });
	assert.ok(!scenarios.some(item => item.unit === 'explore'));
});

test('a page whose time share ran out is closed so the next page can start', () => {
	const model = graph();
	const plan = createPlan();
	revisePlan(plan, scenariosByPage({ graph: model, start: 'https://app.test/', signedIn: false, options: OPTIONS }));
	for (const entry of plan.scenarios.filter(entry => entry.phase === 'site_first')) entry.state = 'passed';
	const first = nextScenario(plan);
	assert.equal(first.phase, 'page');
	plan.currentPage = first.page;
	for (const entry of plan.scenarios.filter(entry => entry.page === first.page)) { entry.state = 'not_executed'; }
	assert.notEqual(nextScenario(plan).page, first.page);
});

test('a newly found page queues behind the pages already planned, even if it ranks higher', () => {
	const model = graph();
	const plan = createPlan();
	revisePlan(plan, scenariosByPage({ graph: model, start: 'https://app.test/', signedIn: false, options: OPTIONS }));
	const plannedPages = [...new Set(plan.scenarios.filter(item => item.phase === 'page').map(item => item.page))];
	// Feature-rich: would rank right after the start page.
	model.addPage('https://app.test/dashboard', { status: 200, features: { forms: 2, menus: 3, table: 1, search: 1, tabs: 2 }, discoveredBy: 'crawl', audited: false, auth: 'public' });
	revisePlan(plan, scenariosByPage({ graph: model, start: 'https://app.test/', signedIn: false, options: { ...OPTIONS, plannedPages } }));
	const order = [];
	for (const item of drain(plan)) if (item.phase === 'page' && order.at(-1) !== item.page) order.push(item.page);
	assert.deepEqual(order, [...plannedPages, 'https://app.test/dashboard']);
	// The start-page-only checks stay on the start page.
	assert.ok(!plan.scenarios.some(item => item.page === 'https://app.test/dashboard' && item.unit === 'hover'));
});

test('public backlog overlaps the next decision only after timing and joins new work without competing drains', async () => {
	const group = [{ unit: 'page_audit', standardCheck: true }, { unit: 'navigation', scoped: true },
		{ unit: 'forms', scoped: true }].map(x => ({ ...x, state: 'pending' }));
	let running = false;
	let queued = 1;
	const events = [];
	await runPublicPage({ group, slots: 6, deadline: Date.now() + 60000, stopped: () => false,
		queuedLinks: () => queued > 0,
		async run(item) { events.push(item.unit); item.state = 'passed'; },
		async select(item) {
			events.push(item.unit);
			if (item.unit === 'navigation') { item.navigation = {}; queued++; }
			else await new Promise(resolve => setImmediate(resolve));
			item.state = 'inconclusive';
			return 1;
		},
		async drain(slots, active, capacity) {
			assert.ok(active() && !running && capacity() <= 5 && slots <= 3);
			running = true;
			events.push('drain');
			queued--;
			await Promise.resolve();
			running = false;
		}
	});
	assert.equal(queued, 0);
	assert.equal(running, false);
	assert.deepEqual(events.slice(0, 3), ['page_audit', 'drain', 'navigation']);
});

test('public standard planning retains plain buttons and pairs newly discovered history routes', async () => {
	const { standardChecks } = await import('./scopedTools.js');
	const start = 'https://fixture.test/';
	const session = { scopeSelection: ['navigation', 'ui-consistency'] };
	const model = createAppGraph();
	const plan = createPlan();
	const derive = () => scenariosByPage({ graph: model, start, options: { ...OPTIONS, publicStandard: true } });
	for (const route of ['', 'solutions/', 'pricing/', 'about/', 'contact/', 'blog/']) {
		const menus = ['solutions/', 'pricing/'].includes(route) ? 3 : 0;
		model.addPage(start + route, { status: 200, features: { controls: 10, menus, links: 6, forms: route === 'blog/' ? 1 : 0 } });
		revisePlan(plan, standardChecks(derive(), session));
	}
	assert.equal(plan.scenarios.filter(s => s.unit === 'interactions').length, 6);
	const history = plan.scenarios.filter(s => s.unit === 'history');
	assert.ok(history.some(s => s.targets.includes(start + 'blog/')));
	assert.ok(history.every(s => new Set(s.targets).size >= 2));
	assert.ok(!standardChecks(derive(), { scopeSelection: ['navigation'] }).some(s => s.unit === 'interactions'));
	assert.ok(!standardChecks(derive(), { scopeSelection: ['ui-consistency'] }).some(s => s.unit === 'history'));
});

test('paired browser history visits both routes and refuses login redirects', async t => {
	const { chromium } = await import('playwright');
	const { EXECUTORS } = await import('./executors.js');
	const browser = await chromium.launch();
	t.after(() => browser.close());
	const { createServer } = await import('node:http');
	const server = createServer((req, res) => {
		if (req.url === '/protected') return res.writeHead(302, { Location: '/login' }).end();
		res.writeHead(200, { 'Content-Type': 'text/html' }).end('<h1>Test route</h1>');
	});
	await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
	t.after(() => new Promise(resolve => server.close(resolve)));
	const origin = 'http://127.0.0.1:' + server.address().port;
	const ctx = {
		profile: { name: 'Desktop' }, isLoginUrl: url => url.endsWith('/login'),
		async open(url) {
			const page = await browser.newPage();
			const first = await page.goto(url);
			return { page, log: { mainResponse: { status: first.status() }, pageErrors: [] } };
		},
		browser: { goto: (page, url) => page.goto(url), settle: page => page.waitForLoadState() }
	};
	const check = path => ({ targets: [origin + '/', origin + path], pairHistory: true });
	const result = await EXECUTORS.history(ctx, check('/about/'));
	assert.equal(result.tested, 1);
	assert.equal(result.candidates.length, 0);
	assert.match(result.evidence[0], /forward ×1: \/, \/about\//);
	await assert.rejects(EXECUTORS.history(ctx, check('/protected')), /History setup/);
});

test('the first two public reload checks survive ranking changes within the page cap', () => {
	const graph = createAppGraph(), start = 'https://fixture.test/';
	const plannedPages = [start, start + 'second/'];
	for (const url of [...plannedPages, start + 'other/']) graph.addPage(url, { status: 200, features: { forms: url.endsWith('other/') ? 3 : 0 } });
	const reloads = (maxPages, auth) => scenariosByPage({ graph, start, ...auth, options: { ...OPTIONS, publicStandard: true, maxPages, plannedPages } })
		.filter(s => s.unit === 'persistence').flatMap(s => s.targets);
	assert.deepEqual(reloads(3), plannedPages);
	assert.deepEqual(reloads(1), [start]);
	assert.deepEqual(reloads(3, { signedIn: true, signedInUrl: plannedPages[1] }), [plannedPages[1]]);
});
