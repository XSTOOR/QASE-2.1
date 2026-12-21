import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createQaBrowser, VIEWPORTS } from './browser.js';
import { createFrontier } from './crawl.js';
import { createQaModels, qaModelSettings } from './models.js';
import { createRouter } from './router.js';
import { discoverViews } from './uiCrawl.js';
import { navigationSections, dispatchNavigationSection } from './pageTools.js';
import { navigationAdapter, navigationRequest, navigationOutcome, finishNavigation, restoredAnchor } from './navigationTool.js';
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
	for (const mode of ['reserved', 'ordinary', 'refused']) {
		const scoped = mode !== 'ordinary';
		const events = [];
		const stats = {};
		await discoverViews({
			browser: mode === 'refused' ? { ...browser, activate: async () => { throw Error('Button disappeared'); } } : browser,
			stats, starts: [origin + '/'], inScope: browser.inScope, deadline: Date.now() + 15000, maxScreens: 1,
			reservedLinks: scoped ? async page => (await page.evaluate(navigationSections, { inventory: true })).links : undefined,
			open: async url => {
				const { page, log } = await browser.openPage(VIEWPORTS.desktop);
				await page.exposeFunction('record', event => { events.push(event); });
				await browser.goto(page, url, log);
				return { page, log };
			}
		});
		assert.deepEqual(events, mode === 'refused' ? [] : scoped ? ['button'] : ['link', 'button']);
		assert.equal(stats.clicks, events.length);
		assert.equal(stats.unconfirmedClicks ?? 0, mode === 'refused' ? 1 : 0);
	}
});

test('UI discovery separates homepage reloads and theme changes from a short controlled panel', async t => {
	let loads = 0;
	const server = http.createServer((req, res) => {
		if (req.url !== '/') return res.writeHead(404).end();
		res.setHeader('Content-Type', 'text/html');
		res.end(`<header><a href="/">Home</a>
			<button onclick="document.body.style.backgroundColor='black'; document.querySelector('h1').textContent='Updated'">Toggle theme</button>
			<button aria-controls="info" onclick="const el=document.getElementById('info'); el.hidden=!el.hidden">Details</button>
			</header><h1>Page ${++loads}</h1><div id="info" hidden>OK</div>`);
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	t.after(() => { server.closeAllConnections(); server.close(); });
	const origin = 'http://127.0.0.1:' + server.address().port;
	const browser = await createQaBrowser({ session: { targetUrl: origin, engine: 'chromium' },
		env: { NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' } });
	t.after(() => browser.close());
	const stats = {};
	const views = await discoverViews({ browser, stats, starts: [origin + '/'], inScope: browser.inScope,
		deadline: Date.now() + 20000, maxScreens: 1, open: async url => {
			const opened = await browser.openPage(VIEWPORTS.desktop);
			await browser.goto(opened.page, url, opened.log);
			return opened;
		} });
	assert.equal(loads, 2);
	assert.equal(stats.clicks, 3);
	assert.match(stats.observations[0], /Home.*new document/);
	assert.match(stats.observations[1], /Toggle theme.*changed page colors/);
	assert.deepEqual(views.map(view => [view.kind, view.label]), [['panel', 'Details']]);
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

test('a late click timeout can only use a real response and an independently verified destination', async t => {
	const { args } = harness({ choice: 'navigation_main' });
	const browser = await createQaBrowser({ session: { targetUrl: args.page.url(), engine: 'chromium' }, env: { NODE_ENV: 'test' } });
	t.after(() => browser.close());
	const { page } = await browser.openPage(VIEWPORTS.desktop);
	await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: new URL(route.request().url()).pathname === '/'
		? '<main><a href="/about/">About</a></main>' : '<title>About</title><h1>About</h1>' }));
	await page.goto(args.page.url());
	let attempts = 0;
	browser.activate = async target => {
		attempts++;
		await target.click();
		throw Object.assign(Error('timed out after navigation'), { name: 'TimeoutError' });
	};
	const navigate = navigationAdapter({ browser, request: {}, save: async () => 'shot', isSignInPage: async () => false });
	const { result } = await dispatchNavigationSection({ ...args, page, navigate });
	assert.equal(attempts, 1);
	assert.equal(result.status, 200);
	assert.equal(result.actual, '/about/');
	assert.equal(result.heading, 'About');
	assert.equal(result.verdict, 'passed');
});

test('article collections count only distinct visible reading links from the reached section', async t => {
	const { args } = harness({ choice: 'navigation_main' });
	const browser = await createQaBrowser({ session: { targetUrl: args.page.url(), engine: 'chromium' }, env: { NODE_ENV: 'test' } });
	t.after(() => browser.close());
	const { page } = await browser.openPage(VIEWPORTS.desktop);
	const article = id => '<a href="/blog/' + id + '">The life of a fox ' + id + ' · 2 min read</a>';
	await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: new URL(route.request().url()).pathname === '/'
		? '<main><a href="/blog/">Read all posts</a></main>'
		: '<title>Engineering essays</title><h1>From the team</h1><main>' + [1,2,3,3].map(article).join('')
			+ '<div hidden>' + article(4) + '</div><footer>' + article(5) + '</footer><a href="/blog/nonarticle">Services</a></main>' }));
	await page.goto(args.page.url());
	const navigate = navigationAdapter({ browser, request: {}, save: async () => 'shot', isSignInPage: async () => false });
	const { result } = await dispatchNavigationSection({ ...args, page, navigate });
	assert.equal(result.controls[0].articleLinks, 3);
	assert.equal(result.controls[0].verdict, 'inconclusive');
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

test('a short Firefox slice gives every unstarted link to the worker queue with no foreground activation', async () => {
	const { args } = harness();
	const links = Array.from({ length: 6 }, (_, index) => ({ section: 'header', label: 'Test ' + index,
		fullLabel: 'Test ' + index, href: 'https://fixture.test/' + index, index }));
	const jobs = [];
	const page = { url: args.page.url, evaluate: async () => ({ links }) };
	const navigate = navigationAdapter({ browser: { engine: 'firefox' }, request: {}, parallelLinks: true,
		deferNavigation: job => jobs.push(job) });
	const selection = { runId: args.session.id, checkId: args.checkId, sourceUrl: page.url(), section: 'header' };
	const result = await navigate(selection, { page, deadline: Date.now() + 5000, signal: new AbortController().signal });
	assert.equal(result.controls.length, 0);
	assert.equal(result.remaining, links.length);
	assert.equal(result.verdict, 'inconclusive');
	assert.equal(jobs.length, 1);
	assert.deepEqual(jobs[0].pending.map(i => i.index), [0, 1, 2, 3, 4, 5]);
});

test('a timeout on the first activation queues only untouched links from the same selection', async () => {
	const { args } = harness();
	const links = Array.from({ length: 6 }, (_, index) => ({ section: 'header', label: 'Test ' + index,
		fullLabel: 'Test ' + index, href: 'https://fixture.test/' + index, index }));
	const jobs = [];
	let presses = 0;
	const locator = { nth: () => locator, and: () => locator, evaluate: async () => ({}) };
	const page = { url: args.page.url, locator: () => locator, getByRole: () => locator,
		evaluate: async (_fn, options) => options?.inventory ? { links } : { header: 6 }, on() {}, off() {} };
	const browser = { inScope: () => true, interact: fn => fn(), activate: async () => { presses++; throw Error('timeout'); } };
	const navigate = navigationAdapter({ browser, request: {}, deferNavigation: job => jobs.push(job) });
	const dispatch = await dispatchNavigationSection({ ...args, page, navigate });
	assert.equal(presses, 1);
	assert.equal(dispatch.result.verdict, 'inconclusive');
	assert.equal(dispatch.result.remaining, 5);
	assert.deepEqual(jobs[0].pending.map(link => link.index), [1, 2, 3, 4, 5]);
	assert.equal(jobs[0].selection.checkId, args.checkId);
});

test('a moved link must be unique in both inventories and retain its full label, section and URL', () => {
	const original = { index: 8, section: 'main', label: 'News', fullLabel: 'News article', href: 'https://fixture.test/story' };
	const moved = { ...original, index: 9 };
	const resolve = (links, prior = [original], truncated = false) => restoredAnchor(original, prior, { links, truncated });
	assert.equal(resolve([moved]).currentIndex, 9);
	assert.equal(resolve([moved, { ...moved, index: 10 }]), undefined);
	assert.equal(resolve([moved], [original, moved]), undefined);
	assert.equal(resolve([moved], [original], true), undefined);
	for (const edit of [{ section: 'footer' }, { fullLabel: 'News story' }, { href: 'https://fixture.test/elsewhere' }]) {
		assert.equal(resolve([{ ...moved, ...edit }]), undefined);
	}
});

test('public navigation borrows released slots within the tab limit and never duplicates a click', async () => {
	const { args } = harness();
	const selection = { sourceUrl: 'https://fixture.test/', runId: args.session.id, checkId: args.checkId };
	const links = Array.from({ length: 12 }, (_, index) => ({ index, label: 'Page ' + index, href: selection.sourceUrl + index }));
	const check = { id: selection.checkId, page: selection.sourceUrl, unit: 'navigation', state: 'inconclusive', navigation: selection };
	let active = 0, peak = 0, available = 2;
	const browser = { openPage: async () => {
		peak = Math.max(peak, ++active);
		return { page: { url: () => selection.sourceUrl, close: async () => { active--; }, evaluate: async () => ({ links }) } };
	}, inScope: () => true, goto: async () => ({ ok: () => true }) };
	const pressed = [];
	const job = { selection, check, pending: [...links], isSignInPage: async () => false, snapshot: () => ({}),
		follow: async link => { pressed.push(link.index); await gate; return { verdict: 'passed' }; }, record() {} };
	let release;
	const gate = new Promise(resolve => { release = resolve; });
	const work = finishNavigation({ jobs: [job], browser, session: args.session, deadline: Date.now() + 6000,
		parallel: 6, capacity: () => available, update: async () => {} });
	await new Promise(resolve => setImmediate(resolve));
	const initial = active;
	available = 6;
	await new Promise(resolve => setTimeout(resolve, 300));
	release();
	await work;
	assert.equal(initial, 2);
	assert.equal(peak, 5);
	assert.equal(active, 0);
	assert.deepEqual(pressed.sort((a, b) => a - b), links.map(link => link.index));
});

test('Firefox workers reload and recheck each source and retire tabs after page-local state', async () => {
	const { args } = harness();
	const selection = { sourceUrl: 'https://fixture.test/', runId: args.session.id, checkId: args.checkId };
	const links = [0,1,2].map(index => ({ index, label: 'Page ' + index, href: selection.sourceUrl + index }));
	const check = { id: selection.checkId, page: selection.sourceUrl, unit: 'navigation', state: 'inconclusive', navigation: selection };
	let opens = 0, closes = 0, loads = 0;
	const browser = { engine: 'firefox', inScope: () => true, openPage: async () => {
		opens++;
		return { page: { url: () => selection.sourceUrl, isClosed: () => false, close: async () => { closes++; },
			evaluate: async (_, arg) => arg?.inventory ? { links } : loads === 1 } };
	}, goto: async () => { loads++; return { ok: () => true }; } };
	const pressed = [];
	const job = { selection, check, pending: [...links], isSignInPage: async () => false, snapshot: () => ({}),
		follow: async link => { pressed.push(link.index); return { actual: '/' + link.index }; }, record() {} };
	await finishNavigation({ jobs: [job], browser, session: args.session, deadline: Date.now() + 6000,
		parallel: 1, capacity: () => 1, update: async () => {} });
	assert.deepEqual(pressed, [0,1,2]);
	assert.equal(loads, 3);
	assert.equal(opens, 2);
	assert.equal(closes, 2);
});

test('a failed source restore yields to other links and retries only once across drains', async () => {
	const { args } = harness();
	const selection = { sourceUrl: 'https://fixture.test/', runId: args.session.id, checkId: args.checkId };
	const links = [0,1].map(index => ({ index, label: 'Page ' + index, href: selection.sourceUrl + index }));
	const check = { id: selection.checkId, page: selection.sourceUrl, unit: 'navigation', state: 'inconclusive', navigation: selection };
	const page = { url: () => selection.sourceUrl, close: async () => {}, evaluate: async () => ({ links }) };
	let loads = 0;
	const browser = { openPage: async () => ({ page }), inScope: () => true, goto: async () => {
		if (++loads !== 2) throw Object.assign(Error('source timeout'), { name: 'TimeoutError' });
		return { ok: () => true };
	} };
	const pressed = [], recorded = [];
	const job = { selection, check, pending: [...links], isSignInPage: async () => false, snapshot: () => ({}),
		follow: async link => { pressed.push(link.index); return { verdict: 'passed' }; },
		record: (link, result) => recorded.push([link.index, result.verdict]) };
	const options = { jobs: [job], browser, session: args.session, deadline: Date.now() + 12000, parallel: 1, update: async () => {} };
	await finishNavigation({ ...options, takeMore: () => loads < 2 });
	assert.deepEqual(job.pending, [links[0]]);
	await finishNavigation(options);
	assert.equal(loads, 3);
	assert.deepEqual(pressed, [1]);
	assert.deepEqual(recorded, [[1, 'passed'], [0, 'inconclusive']]);
});

test('a timeout after dispatch never activates a deferred link twice', async () => {
	const { args } = harness();
	const selection = { sourceUrl: 'https://fixture.test/', runId: args.session.id, checkId: args.checkId };
	const link = { index: 0, label: 'About', href: selection.sourceUrl + 'about' };
	const check = { id: selection.checkId, page: selection.sourceUrl, unit: 'navigation', state: 'inconclusive', navigation: selection };
	const page = { url: () => selection.sourceUrl, close: async () => {}, evaluate: async () => ({ links: [link] }) };
	const browser = { openPage: async () => ({ page }), goto: async () => ({ ok: () => true }), inScope: () => true };
	let attempts = 0, outcome;
	const job = { selection, check, pending: [link], isSignInPage: async () => false, snapshot: () => outcome,
		follow: async (_link, _selection, { phase }) => {
			phase('activation');
			attempts++;
			throw Error('click timeout https://fixture.test/path?token=private-value');
		},
		record: (_, result) => { outcome = result; } };
	const options = { jobs: [job], browser, session: args.session, deadline: Date.now() + 10000, parallel: 2, update: async () => {} };
	await finishNavigation(options);
	await finishNavigation(options);
	assert.equal(attempts, 1);
	assert.equal(outcome.verdict, 'inconclusive');
	assert.match(outcome.reason, /not repeated/);
	assert.match(outcome.reason, /activation \(timeout\)/);
	assert.doesNotMatch(outcome.reason, /fixture|token|private-value/);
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
	const restore = browser.goto;
	let restoreAttempts = 0;
	browser.goto = async (...params) => {
		if (++restoreAttempts === 1) throw Object.assign(new Error('slow original page'), { name: 'TimeoutError' });
		const response = await restore(...params);
		await params[0].evaluate(() => {
			const a = document.createElement('a');
			a.href = '#ignored';
			a.hidden = true;
			document.body.prepend(a);
		});
		return response;
	};
	await finishNavigation({ ...options, parallel: 1, takeMore: () => clicks.length < 3 });
	assert.equal(clicks.length, 3);
	assert.equal(restoreAttempts, 3);
	assert.equal(check.navigation.remaining, 3);
	assert.equal(jobs[0].pending.length, 3);
	await finishNavigation(options);
	await finishNavigation(options);
	assert.equal(requests.length, 1);
	assert.equal(check.navigation.remaining, 0);
	assert.equal(check.navigation.verdict, 'inconclusive');
	assert.deepEqual(clicks.sort(), ['/about', '/one', '/one', '/pricing', '/story', '/two']);
	assert.equal(events.filter(path => path === '/one').length, 2);
	assert.ok(!events.includes('/logout'));
	const controls = check.navigation.controls;
	assert.equal(controls.filter(item => item.currentIndex === item.index + 1).length, 5);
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
