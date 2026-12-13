import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createQaBrowser, VIEWPORTS } from './browser.js';
import { createFrontier } from './crawl.js';
import { createQaModels, qaModelSettings } from './models.js';
import { createRouter } from './router.js';
import { discoverViews } from './uiCrawl.js';
import { navigationSections, dispatchNavigationSection } from './pageTools.js';
import { navigationAdapter, navigationRequest, navigationOutcome, finishNavigation } from './navigationTool.js';
import { triage } from './triage.js';
import { EXECUTORS } from './executors.js';
import { scopedAdapters } from './scopedTools.js';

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

test('long blog cards match their full visible label but expose only a short report label', async t => {
	const { args, requests } = harness({ choice: 'navigation_main' });
	const prefix = 'Engineering example '.repeat(10);
	const browser = await createQaBrowser({ session: { targetUrl: args.page.url(), engine: 'chromium' }, env: { NODE_ENV: 'test' } });
	t.after(() => browser.close());
	const { page } = await browser.openPage(VIEWPORTS.desktop);
	const visits = [];
	await page.route('**/*', route => {
		const path = new URL(route.request().url()).pathname;
		visits.push(path);
		return route.fulfill({ contentType: 'text/html', body: path === '/' ?
			`<main><a href="/post">${prefix}<span aria-hidden="true">Featured</span> Post</a>
			<a href="/other">${prefix} Delete record</a></main>` : '<h1>Post</h1>' });
	});
	await page.goto(args.page.url());
	const navigate = navigationAdapter({ browser, request: {}, save: async () => 'blog-shot', isSignInPage: async () => false });
	const { result } = await dispatchNavigationSection({ ...args, page, navigate });
	assert.equal(result.actual, '/post');
	assert.equal(result.eligible, 1);
	assert.equal(result.label.length, 160);
	assert.equal(result.verdict, 'inconclusive');
	assert.ok(!visits.includes('/other'));
	assert.doesNotMatch(JSON.stringify(requests), /Engineering example/);
});

test('navigation captures section and price evidence without using the shared header, footer or hidden text', async t => {
	const { args } = harness({ choice: 'navigation_main' });
	const browser = await createQaBrowser({ session: { targetUrl: args.page.url(), engine: 'chromium' }, env: { NODE_ENV: 'test' } });
	t.after(() => browser.close());
	const { page } = await browser.openPage(VIEWPORTS.desktop);
	const docs = {
		'/': '<main><a href="/contact/">Talk to us live</a><a href="/pricing/">See how it’s priced</a><a href="/support/">Chat with us</a></main>',
		'/contact/': '<title>Contact and live chat</title><section><div>TALK TO US LIVE<i class="dot"></i></div><h1>Our team</h1></section>',
		'/pricing/': '<title>Pricing</title><main><h1>Get started</h1><div hidden>$12</div><p>$25 per month</p></main>',
		'/support/': '<title>Support</title><main><nav><p>Chat with us</p></nav><p hidden>Chat with us</p><h1>Help</h1><footer><p>Chat with us</p></footer></main>'
	};
	await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: docs[new URL(route.request().url()).pathname] ?? '' }));
	await page.goto(args.page.url());
	const navigate = navigationAdapter({ browser, request: {}, save: async () => 'shot', isSignInPage: async () => false });
	const { result } = await dispatchNavigationSection({ ...args, page, navigate });
	assert.equal(result.controls.length, 3);
	assert.equal(result.controls[0].topic, 'TALK TO US LIVE');
	assert.equal(result.controls[1].price, '$25');
	assert.equal(result.controls[2].topic, undefined);
});

test('a slow second link preserves the first destination, screenshot and queue without passing the page', { timeout: 30000 }, async t => {
	const server = http.createServer((req, res) => {
		if (req.url === '/slow') return;
		res.setHeader('Content-Type', 'text/html');
		res.end(req.url === '/one' ? '<h1>One</h1>' : '<header><a href="/one">One</a><a href="/slow">Slow</a></header>');
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	t.after(() => { server.closeAllConnections(); server.close(); });
	const origin = 'http://127.0.0.1:' + server.address().port;
	const { args } = harness({ origin });
	const browser = await createQaBrowser({ session: { targetUrl: origin, engine: 'chromium' },
		env: { NODE_ENV: 'test', QASE_AGENT_CURSOR: 'false', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' } });
	t.after(() => browser.close());
	const { page, log } = await browser.openPage(VIEWPORTS.desktop);
	await browser.goto(page, origin + '/', log);
	const { navigation } = scopedAdapters({ browser, request: {}, save: async () => 'shot-one', isSignInPage: async () => false });
	const dispatch = await dispatchNavigationSection({ ...args, page, deadline: Date.now() + 6500, navigate: navigation.execute });
	const check = {};
	const outcome = navigationOutcome(dispatch, check, 'desktop', () => assert.fail('unexpected finding'));
	assert.equal(outcome.tested, 0);
	assert.match(outcome.inconclusive, /time|deadline/i);
	assert.deepEqual(dispatch.queued, [origin + '/one']);
	assert.equal(check.navigation.eligible, 2);
	assert.deepEqual(check.navigation.controls.map(c => [c.actual, c.artifactId, c.verdict]), [['/one', 'shot-one', 'passed']]);
	assert.equal(check.navigation.remaining, 1);
});

test('keyboard counts reachable navigation links only once and respects a skip link', async t => {
	const browser = await createQaBrowser({ session: { targetUrl: 'https://fixture.test/', engine: 'chromium' }, env: { NODE_ENV: 'test' } });
	t.after(() => browser.close());
	async function inspect(count, skip = '') {
		const links = n => Array.from({ length: n }, (_, i) => '<a href="/' + i + '">Item ' + i + '</a>').join('');
		const ctx = { profile: VIEWPORTS.desktop, browser, deadline: Date.now() + 10000, open: async () => {
			const opened = await browser.openPage(VIEWPORTS.desktop);
			await opened.page.setContent(skip + '<header>' + links(count) + '<nav hidden>' + links(6) +
				'</nav><a tabindex="-1" href="/hidden">Hidden from Tab</a><button>Theme</button></header><main id="content"><h1>Content</h1><input></main>');
			return opened;
		} };
		return EXECUTORS.keyboard(ctx, { targets: ['https://fixture.test/'] });
	}
	const short = await inspect(7);
	assert.ok(!short.candidates.some(c => c.detector === 'keyboard.no_skip_link'));
	assert.match(short.evidence.join(' '), /7 navigation links/);
	const long = await inspect(9);
	assert.match(long.candidates.find(c => c.detector === 'keyboard.no_skip_link').actual, /9 navigation links/);
	const bypass = await inspect(9, '<a href="#content">Skip to content</a>');
	assert.ok(!bypass.candidates.some(c => c.detector === 'keyboard.no_skip_link'));
});

test('spare time continues the selected inventory with real, independently verified clicks', { timeout: 45000 }, async t => {
	const events = [];
	const server = http.createServer((req, res) => {
		events.push(req.url);
		res.setHeader('Content-Type', 'text/html');
		if (req.url === '/') return res.end(`<header><a href="/one">One</a><a href="/pricing">Pricing</a></header>
			<main><a href="/story">News 2 min read The secret life of foxes in winter</a>
			<a href="/one">One</a><a href="/two">Two</a></main>
			<footer><a href="/about">Contact</a><a href="/logout">Log out</a></footer>`);
		if (req.url === '/pricing') return res.end('<title>Pricing: plans for you</title><h1>Get started</h1>');
		if (req.url === '/story') return res.end('<h1>The secret life of foxes in winter</h1>');
		res.end('<h1>' + req.url.slice(1) + '</h1>');
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	t.after(() => { server.closeAllConnections(); server.close(); });
	const origin = 'http://127.0.0.1:' + server.address().port;
	const { args, requests } = harness({ origin });
	const browser = await createQaBrowser({ session: { targetUrl: origin, engine: 'chromium' },
		env: { NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' } });
	t.after(() => browser.close());
	const profile = VIEWPORTS.desktop;
	const { page } = await browser.openPage(profile);
	await browser.goto(page, origin + '/');
	const jobs = [], clicks = [];
	const original = browser.activate;
	browser.activate = async (link, options) => {
		clicks.push(await link.getAttribute('href'));
		return original(link, options);
	};
	const check = { id: args.checkId, unit: 'navigation', page: origin + '/', state: 'inconclusive' };
	const navigate = navigationAdapter({ browser, request: {}, save: async (_, label, meta) => 'shot-' + meta.controlIndex,
		isSignInPage: async () => false, deferNavigation: job => jobs.push({ ...job, check, profile }) });
	const dispatch = await dispatchNavigationSection({ ...args, page, navigate });
	navigationOutcome(dispatch, check, profile.name);
	assert.equal(check.navigation.remaining, 5);
	await page.close();
	const options = { jobs, browser, session: args.session, deadline: Date.now() + 25000, parallel: 2,
		update: (job, result) => navigationOutcome({ ...dispatch, result }, check, profile.name) };
	await finishNavigation({ ...options, signal: AbortSignal.abort() });
	await finishNavigation({ ...options, session: { ...args.session, scopeSelection: [] } });
	await finishNavigation({ ...options, session: { ...args.session, id: 'other' } });
	assert.deepEqual(clicks, ['/one']);
	await finishNavigation(options);
	assert.equal(requests.length, 1);
	assert.equal(check.navigation.remaining, 0);
	assert.equal(check.navigation.verdict, 'inconclusive');
	assert.deepEqual(clicks.sort(), ['/about', '/one', '/one', '/pricing', '/story', '/two']);
	assert.equal(events.filter(path => path === '/one').length, 2);
	assert.ok(!events.includes('/logout'));
	const controls = check.navigation.controls;
	assert.equal(new Set(controls.map(c => c.artifactId)).size, 6);
	assert.equal(controls.filter(c => c.verdict === 'passed').length, 5);
	assert.equal(controls.find(c => c.actual === '/about').verdict, 'inconclusive');
	assert.equal(controls.find(c => c.actual === '/pricing').title, 'Pricing: plans for you');
});

test('only repeatable missing main roles bypass model review, with per-page attribution', async t => {
	const origin = 'https://fixture.test';
	const browser = await createQaBrowser({ session: { targetUrl: origin, engine: 'chromium' }, env: { NODE_ENV: 'test' } });
	t.after(() => browser.close());
	async function inspect(path, markup, status = 200) {
		const url = origin + path;
		const result = await EXECUTORS.keyboard({ browser, profile: VIEWPORTS.desktop, deadline: Date.now() + 15000,
			open: async () => {
				const opened = await browser.openPage(VIEWPORTS.desktop);
				await opened.page.route('**/*', route => route.fulfill({ status, contentType: 'text/html', body: '<h1>Catalog</h1><button>Help</button>' + markup }));
				await opened.page.goto(url);
				opened.log.mainResponse = { status };
				return opened;
			} }, { targets: [url] });
		return { ...result, item: result.candidates.find(c => c.detector === 'keyboard.no_main') };
	}
	for (const html of ['<main>Content</main>', '<div role="main">Items</div>',
		'<script>setTimeout(() => document.body.append(document.createElement("main")), 150)</script>']) {
		const ok = await inspect('/ready', html);
		assert.equal(ok.item, undefined);
		assert.equal(ok.inconclusive, undefined);
	}
	for (const blocked of [await inspect('/error', '', 503), await inspect('/busy', '<section aria-busy="true">Loading</section>')]) {
		assert.equal(blocked.item, undefined);
		assert.ok(blocked.inconclusive);
	}
	const first = await inspect('/one', ''), second = await inspect('/two', '<main aria-hidden="true">Hidden</main>');
	assert.match(first.evidence.join(' '), /Accessible main landmarks before Tab: 0/);
	const calls = [];
	const result = await triage({ context: {}, candidates: [
		{ ...first.item, scenarioId: 'one' }, { ...second.item, scenarioId: 'two' },
		{ ...first.item, scenarioId: 'unverified', data: {}, confidence: 0.6 }
	], models: { jevAvailable: () => true, reasonerAvailable: () => false, decide: async (_, questions) => {
		calls.push(Object.keys(questions));
		return { g0: { noul: 0.01 } };
	} } });
	assert.deepEqual(calls, [['g0', 's0']]);
	assert.equal(result.findings.length, 1);
	assert.deepEqual(result.findings[0].scenarioIds, ['one', 'two']);
	assert.equal(result.findings[0].verification.by, 'browser');
	assert.deepEqual(result.dismissed[0].scenarioIds, ['unverified']);
});

test('an owner cancellation never publishes or queues a navigation snapshot', async () => {
	const { args } = harness();
	const controller = new AbortController();
	args.navigate = async (selection, { onProgress }) => {
		onProgress({ ...selection, discoveredUrls: ['/one'] });
		controller.abort();
	};
	await assert.rejects(dispatchNavigationSection({ ...args, signal: controller.signal }), { name: 'AbortError' });
	assert.equal(args.frontier.pending, 0);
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
