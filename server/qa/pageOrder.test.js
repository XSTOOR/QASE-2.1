/**
 * Page-by-page order: a quick map, then each page tested completely (most
 * important first) before the next; site-wide checks once at the end.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createAppGraph } from './appGraph.js';
import { createPlan, scenariosByPage, revisePlan, nextScenario } from './planner.js';
import { engineOptions, pageCheckSlice } from './engine.js';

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
