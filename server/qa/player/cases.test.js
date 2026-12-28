import test from 'node:test';
import { pinnedAuditUrls, routeUrl, prioritizeLinks } from './discovery.js';
import { playerLaunchScope } from './launchPlan.js';
import { observePage } from './observe.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createQaBrowser, VIEWPORTS } from '../browser.js';
import { boundaryInputs, caseTools, inspectCases } from './cases.js';

test('boundary checks respect numeric steps and custom formats', () => {
	const numeric = boundaryInputs({ type: 'number', min: '1', max: '6', step: '2' });
	assert.deepEqual(numeric.map(item => [item.value, item.valid]), [['-1', false], ['1', true], ['8', false]]);
	const email = boundaryInputs({ type: 'email', required: true, pattern: true, minLength: -1, maxLength: -1 });
	assert.deepEqual(email.map(item => item.name), ['empty', 'invalid format']);
});

test('local checks isolate user fields, verify local filtering and withhold credit for blocked requests', async t => {
	const writes = [];
	const server = http.createServer((req, res) => {
		if (req.method !== 'GET') writes.push(req.method);
		res.setHeader('Content-Type', 'text/html');
		res.end(`<form action="/checkout"><input required></form>
			<form id="login"><input type="password" hidden></form><input required form="login">
			<label>Card number<input required></label><input required value="existing">
			<input required min="1" max="5" type="number">
			<input type="search" oninput="filterItems(this.value)">
			<p data-search-result>Maple</p><p data-search-result>Willow</p>
			<span hidden>No results</span>
			<script>function filterItems(term) {
				const rows = Array.from(document.querySelectorAll('p'));
				for (const row of rows) row.hidden = !row.textContent.toLowerCase().includes(term);
				document.querySelector('span').hidden = rows.some(row => !row.hidden);
				if (location.pathname === '/remote') fetch('/add',{method:'POST'}).catch(()=>{});
			}</script>`);
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	t.after(() => { server.close(); server.closeAllConnections(); });
	const url = 'http://127.0.0.1:' + server.address().port + '/';
	const browser = await createQaBrowser({ session: { targetUrl: url, engine: 'chromium' }, allowWrites: false,
		env: { ...process.env, NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' } });
	t.after(() => browser.close());
	const { page } = await browser.openPage(VIEWPORTS.desktop);
	await page.goto(url);
	const inventory = await page.evaluate(inspectCases);
	const observation = await observePage(page, { log: { mainResponse: { status: 200 } }, inScope: browser.inScope, origin: new URL(url).origin });
	assert.deepEqual(observation.caseFeatures, [], 'a generic search box must not earn reviewed catalog coverage');
	assert.ok(inventory.filter);
	assert.deepEqual(inventory.fields.map(field => field.type), ['number']);
	const primary = { browser, profile: VIEWPORTS.desktop, label: 'Desktop' };
	const run = (id, path = '') => caseTools.find(tool => tool.id === id).run({ url: url + path, primary, deadline: Date.now() + 15000 });
	const limits = await run('case_boundaries');
	assert.equal(limits.tested, 5, JSON.stringify(limits));
	assert.ok(limits.cases.every(item => item.state === 'passed'));
	const local = await run('case_filter');
	assert.deepEqual(local.cases.map(item => item.state), ['passed', 'passed', 'passed']);
	const remote = await run('case_filter', 'remote');
	assert.equal(remote.tested, 0);
	assert.ok(remote.inconclusive);
	assert.equal(remote.candidates.length, 0);
	assert.deepEqual(writes, []);
	assert.equal(await page.locator('input[type=search]').inputValue(), '');
});

test('only explicit site audit selections enable matching local tools', () => {
	const tools = (profile, ...selectedTests) => playerLaunchScope(profile, { maxPages: 10, suites: true, selectedTests }).pageTools;
	assert.deepEqual(tools('site-audit', 'navigation'), ['navigation']);
	assert.deepEqual(tools('focused', 'search', 'forms'), ['forms']);
	assert.deepEqual(tools('site-audit', 'search'), ['case_filter']);
	assert.deepEqual(tools('site-audit', 'forms'), ['forms', 'case_boundaries']);
});
test('fixed audits start at the target, enforce the route budget and reject ambiguous lists', () => {
	const root = 'https://test.example/';
	const parse = list => pinnedAuditUrls(JSON.stringify(list), root, 2);
	assert.deepEqual(pinnedAuditUrls('', root, 2), []);
	assert.deepEqual(parse([root + '#/catalog', root]), [root, root + '#/catalog']);
	for (const list of [[], [root + 'catalog'], [root, root + 'a', root + 'b'], [root, root + '#intro'],
		[root, 'https://other.example/'], [root, 'https://user@test.example/'], [root, null]]) {
		assert.throws(() => parse(list), /fixed audit/i);
	}
	assert.throws(() => pinnedAuditUrls('private invalid input', root, 2),
		{ message: 'The fixed audit URL list must be a JSON array of page URLs.' });
});

test('discovery keeps application hash routes, removes anchors and rejects embedded credentials', () => {
	const base = 'https://test.example/';
	assert.equal(routeUrl('#/cart', base), base + '#/cart');
	assert.equal(routeUrl('#!/list', base), base + '#!/list');
	assert.equal(routeUrl('#help', base), base);
	assert.equal(routeUrl('https://user@test.example/cart', base), undefined);
	assert.equal(routeUrl('mailto:user@example.org', base), undefined);
	const links = [{ label: 'Other', visible: true }, { label: 'Special offers', visible: true }];
	assert.equal(prioritizeLinks(links, 'Check offers')[0].label, 'Special offers');
	assert.equal(links[0].label, 'Other');
});
