import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createQaBrowser, VIEWPORTS } from './browser.js';
import { createFrontier } from './crawl.js';
import { createQaModels, qaModelSettings } from './models.js';
import { createRouter } from './router.js';
import { discoverViews } from './uiCrawl.js';
import { navigationSections, dispatchNavigationSection } from './pageTools.js';
import { navigationAdapter, navigationRequest } from './navigationTool.js';

function harness({ choice = 'navigation_header', status = 200, origin = 'https://fixture.test' } = {}) {
	const requests = [], actions = [];
	const settings = qaModelSettings({ JEV_API_KEY: 'fixture', QASE_QA_JEV_CALLS: '2', QASE_QA_JEV_TRIAGE_RESERVE: '1' }, {});
	const router = createRouter({ models: createQaModels({ settings, fetchImpl: async (_, init) => {
		requests.push(JSON.parse(init.body));
		return Response.json({ answers: { tool: { type: 'choice', choice } } }, { status });
	} }) });
	const start = origin + '/';
	const inScope = url => new URL(url).origin === origin;
	const frontier = createFrontier({ start, inScope, maxPages: 4 });
	assert.equal(frontier.next(), start);
	const args = {
		session: { id: 'run1', mode: 'qa', selectedTests: ['navigation'], scopeSelection: ['navigation'] },
		checkId: 'navigation:/', models: router.models, inScope, frontier, deadline: Date.now() + 30000,
		page: { url: () => start, evaluate: async () => ({ header: 1 }) },
		navigate: async selection => { actions.push(selection); return { ...selection, discoveredUrls: ['/about'] }; }
	};
	return { args, requests, actions, router };
}

test('JEV dispatches the observed header, the tool sees the wrong page despite HTTP 200, and the queue accepts it once', { timeout: 45000 }, async t => {
	const server = http.createServer((req, res) => {
		res.setHeader('Content-Type', 'text/html');
		res.end(req.url === '/about' ? '<h1>About us</h1>' :
			'<header><a href="/about">Contact us</a></header><main><a href="/services">Services</a></main><footer hidden><a href="/legal">Legal</a></footer>');
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	t.after(() => { server.closeAllConnections(); server.close(); });
	const origin = `http://127.0.0.1:${server.address().port}`;
	const { args, requests, router } = harness({ origin });
	const browser = await createQaBrowser({ session: { targetUrl: origin, engine: 'chromium' },
		env: { NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' } });
	t.after(() => browser.close());
	const { page, log } = await browser.openPage(VIEWPORTS.desktop);
	await browser.goto(page, origin + '/', log);
	const events = [];
	const outcome = await dispatchNavigationSection({
		...args, page, inScope: browser.inScope, onSelection: choice => events.push(choice.section),
		// Fixture adapter. The expected destination belongs to the fixture, never to the model.
		navigate: async ({ runId, checkId, section }) => {
			const link = page.locator(section).getByRole('link', { name: 'Contact us' });
			const [response] = await Promise.all([page.waitForResponse(r => r.url() === origin + '/about'),
				browser.interact(() => browser.activate(link, { timeout: 5000 }))]);
			const heading = await page.locator('h1').innerText();
			const actual = new URL(page.url()).pathname;
			events.push(actual);
			return { runId, checkId, expected: '/contact', actual, heading, status: response.status(),
				discoveredUrls: [actual, '/about#team', '/', '/logout', '/file.pdf', 'https://outside.test/', 'http://user:pass@' + new URL(origin).host + '/other'] };
		}
	});
	assert.equal(outcome.status, 'dispatched');
	assert.deepEqual(events, ['header', '/about']);
	assert.equal(outcome.result.status, 200);
	assert.equal(outcome.result.heading, 'About us');
	assert.notEqual(outcome.result.expected, outcome.result.actual);
	assert.deepEqual(outcome.queued, [origin + '/about']);
	assert.equal(args.frontier.next(), origin + '/about');
	assert.equal(args.frontier.pending, 0);
	assert.equal(requests.length, 1);
	assert.deepEqual(Object.keys(requests[0].questions.tool.criteria), ['navigation_header', 'navigation_main', 'skip']);
	assert.doesNotMatch(JSON.stringify(requests), /Contact us|127\.0\.0\.1/);
	assert.equal(router.state().tokens.action.jevCalls, 1);
});

test('the UI walk leaves initial links to navigation and still exercises menu buttons', async t => {
	const server = http.createServer((_, res) => {
		res.setHeader('Content-Type', 'text/html');
		res.end(`<header><a href="/about" onclick="event.preventDefault(); record('link')">About</a>
			<button onclick="record('button')">Menu</button></header>`);
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	t.after(() => { server.closeAllConnections(); server.close(); });
	const origin = 'http://127.0.0.1:' + server.address().port;
	const browser = await createQaBrowser({ session: { targetUrl: origin, engine: 'chromium' },
		env: { NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' } });
	t.after(() => browser.close());
	for (const scoped of [true, false]) {
		const events = [];
		await discoverViews({
			browser, starts: [origin + '/'], inScope: browser.inScope, deadline: Date.now() + 15000, maxScreens: 1,
			reservedLinks: scoped ? async page => (await page.evaluate(navigationSections, { inventory: true })).links : undefined,
			open: async url => {
				const { page, log } = await browser.openPage(VIEWPORTS.desktop);
				await page.exposeFunction('record', event => { events.push(event); });
				await browser.goto(page, url, log);
				return { page, log };
			}
		});
		assert.deepEqual(events, scoped ? ['button'] : ['link', 'button']);
	}
});

test('navigation-only requests preserve multi-check plans and unrelated workflows', () => {
	const session = { mode: 'qa', targetUrl: 'https://fixture.test/', selectedTests: ['navigation', 'forms'], scopeSelection: ['navigation', 'forms'] };
	assert.equal(navigationRequest(session), undefined);
	assert.deepEqual(navigationRequest(session, 'Only test navigation'), {});
	session.selectedTests = ['navigation'];
	assert.deepEqual(navigationRequest(session, 'Pricing → /plans'), { label: 'Pricing', expected: '/plans' });
	assert.equal(navigationRequest(session, 'Verify menus then sign in'), undefined);
	assert.equal(navigationRequest(session, 'Contact -> //outside.test/'), undefined);
	assert.equal(navigationRequest({ ...session, mode: 'founder' }), undefined);
});

test('redirects, contradictory headings and ambiguous targets never earn an inferred verdict', { timeout: 45000 }, async t => {
	const visits = [];
	const server = http.createServer((req, res) => {
		visits.push(req.url);
		if (req.url === '/alias') return res.writeHead(302, { Location: '/about' }).end();
		res.setHeader('Content-Type', 'text/html');
		const href = req.url === '/redirect' ? '/alias' : '/about';
		res.end(req.url === '/about' ? '<h1>About us</h1>' :
			`<header><a href="/logout">Log out</a><a href="${href}">Contact us</a>
			${req.url === '/ambiguous' ? '<a href="/sales">Contact us</a>' : ''}</header>`);
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	t.after(() => { server.closeAllConnections(); server.close(); });
	const origin = 'http://127.0.0.1:' + server.address().port;
	const browser = await createQaBrowser({ session: { targetUrl: origin, engine: 'chromium' },
		env: { NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' } });
	t.after(() => browser.close());
	for (const [path, reason] of [['/redirect', /redirected/], ['/mismatch', /heading differs/], ['/ambiguous', /Several links/]]) {
		const { page, log } = await browser.openPage(VIEWPORTS.desktop);
		await browser.goto(page, origin + path, log);
		const { args } = harness({ origin });
		const request = path === '/ambiguous' ? { label: 'Contact us', expected: '/contact' } : {};
		const dispatch = await dispatchNavigationSection({ ...args, page, filter: { label: request.label },
			navigate: navigationAdapter({ browser, save: async () => 'shot', request, isSignInPage: async () => false }) });
		assert.equal(dispatch.result.verdict, 'inconclusive');
		assert.match(dispatch.result.reason, reason);
		if (request.label) assert.equal(page.url(), origin + path);
		await page.close();
	}
	assert.equal(visits.filter(url => url === '/about').length, 2);
	assert.ok(!visits.includes('/logout') && !visits.includes('/sales'));
});

test('excluded navigation, missing tools and empty sections consume no model calls', async () => {
	for (const change of [{ selectedTests: ['forms'] }, { scopeSelection: ['forms'] }, { mode: 'founder' }]) {
		const { args, requests, actions } = harness();
		Object.assign(args.session, change);
		assert.equal((await dispatchNavigationSection(args)).status, 'blocked');
		assert.equal(requests.length + actions.length, 0);
	}
	const { args, requests } = harness();
	assert.equal((await dispatchNavigationSection({ ...args, navigate: undefined })).status, 'blocked');
	args.page.evaluate = async () => ({});
	assert.equal((await dispatchNavigationSection(args)).status, 'not_applicable');
	assert.equal(requests.length, 0);
});

test('an invented section, skip or stale selection cannot dispatch an action', async () => {
	for (const choice of ['navigation_footer', 'forms', 'skip', 'navigation_header']) {
		const { args, actions } = harness({ choice });
		args.onSelection = () => { args.session.selectedTests = ['forms']; };
		assert.equal((await dispatchNavigationSection(args)).status, 'blocked');
		assert.equal(actions.length, 0);
	}
});

test('a failed JEV request leaves the final call for triage and executes nothing', async () => {
	const { args, requests, actions } = harness({ status: 503 });
	const failure = await dispatchNavigationSection(args);
	assert.equal(failure.status, 'blocked');
	assert.match(failure.reason, /JEV HTTP 503/);
	const exhausted = await dispatchNavigationSection(args);
	assert.match(exhausted.reason, /budget/i);
	assert.doesNotMatch(exhausted.reason, /503|unavailable/);
	assert.equal(requests.length, 1);
	assert.equal(args.models.jevActionsAvailable(), false);
	assert.equal(args.models.jevAvailable(), true);
	assert.equal(actions.length, 0);
});

test('a result from another run or check cannot enqueue links', async () => {
	for (const mismatch of [{ runId: 'old' }, { checkId: 'other' }]) {
		const { args } = harness();
		args.navigate = async selection => ({ ...selection, ...mismatch, discoveredUrls: ['/stale'] });
		assert.equal((await dispatchNavigationSection(args)).status, 'blocked');
		assert.equal(args.frontier.pending, 0);
	}
});
