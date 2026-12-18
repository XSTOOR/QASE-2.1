import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createQaBrowser, VIEWPORTS } from './browser.js';
import { createAssetValidation } from './assetValidation.js';

test('a video range can only be reused in full after the same representation validates', async () => {
	const origin = 'https://fixture.test';
	const cache = createAssetValidation(origin);
	const ctx = { cookies: async () => [] };
	const page = { mainFrame: () => frame, context: () => ctx };
	const frame = { page: () => page, url: () => origin + '/' };
	const req = { url: () => origin + '/film.mp4', method: () => 'GET', resourceType: () => 'media',
		redirectedFrom: () => null, frame: () => frame, allHeaders: async () => ({ range: 'bytes=0-' }) };
	const headers = { etag: '"video"', 'content-type': 'video/mp4', 'content-length': '8192',
		'content-range': 'bytes 0-8191/16384', 'cache-control': 'no-cache' };
	const body = Buffer.alloc(8192, 7);
	const response = { status: () => 206, request: () => req, headers: () => headers,
		allHeaders: async () => headers, body: async () => body };
	const results = [];
	const route = { request: () => req, fulfill: async result => results.push(result),
		async fetch(options) {
			assert.equal(options.headers['if-none-match'], '"video"');
			assert.equal(options.headers.range, 'bytes=0-');
			assert.equal(options.maxRedirects, 0);
			return { status: () => 304, headers: () => ({ etag: '"video"' }), dispose: async () => {} };
		} };
	await cache.remember(response);
	assert.equal(await cache.validate(route), false);
	headers['content-range'] = 'bytes 0-8191/8192';
	await cache.remember(response);
	ctx.cookies = async () => assert.fail('no cookie lookup for an uncached resource');
	const miss = { ...req, url: () => origin + '/new.mp4', allHeaders: async () => assert.fail('no header lookup on miss') };
	assert.equal(await cache.validate({ request: () => miss }), false);
	await cache.remember({ ...response, headers: () => ({ ...headers, 'content-length': '50' }),
		allHeaders: async () => assert.fail('small files should be rejected immediately') });
	ctx.cookies = async () => [{ name: 'session' }];
	assert.equal(await cache.validate(route), false);
	ctx.cookies = async () => [];
	assert.equal(await cache.validate(route), true);
	assert.deepEqual(results, [{ status: 206, headers, body }]);
	req.allHeaders = async () => ({ range: 'bytes=512-' });
	assert.equal(await cache.validate(route), false);
	assert.deepEqual(cache.stats(), { validated: 1, reusedBytes: 8192 });
});

test('public Chromium revalidates static files and preserves live navigation, API responses, failures and isolation', async t => {
	const events = [];
	let version = 1;
	const server = http.createServer((req, res) => {
		const tag = '"' + version + '"';
		const condition = req.headers['if-none-match'];
		events.push([req.url, condition]);
		const path = req.url;
		if (path === '/') {
			res.setHeader('Content-Type', 'text/html');
			res.end('<script src="/app.js"></script><script src="/private.js"></script><script src="/no-store.js"></script><script src="/vary.js"></script><script src="/app.js?q=1"></script>');
			return;
		}
		res.setHeader('Content-Type', 'text/javascript');
		res.setHeader('Cache-Control', path === '/private.js' ? 'private' : path === '/no-store.js' ? 'no-store' : 'no-cache');
		if (path === '/vary.js') res.setHeader('Vary', 'Cookie');
		res.setHeader('ETag', tag);
		if (version === 3 && path === '/app.js') res.writeHead(503);
		else if (condition === tag) res.writeHead(304);
		res.end((path === '/app.js' ? 'window.version=' + version : '') + ' '.repeat(6000));
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	t.after(() => { server.closeAllConnections(); server.close(); });
	const targetUrl = 'http://127.0.0.1:' + server.address().port + '/';
	const session = { targetUrl, engine: 'chromium' };
	const browser = await createQaBrowser({ session, limitPageLoads: () => true,
		env: { ...process.env, NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' } });
	t.after(() => browser.close());
	async function visit(expected, cookie = false) {
		const { page } = await browser.openPage(VIEWPORTS.desktop, { isolated: true });
		if (cookie) await page.context().addCookies([{ url: targetUrl, name: 'test', value: '1' }]);
		const response = page.waitForResponse(r => r.url() === targetUrl + 'app.js');
		await browser.goto(page, targetUrl);
		assert.equal((await response).status(), expected ? 200 : 503);
		assert.equal(await page.evaluate(() => window.version), expected);
		await page.evaluate(() => fetch('/api').then(r => r.text()));
		await page.close();
	}
	await visit(1);
	await visit(1);
	await visit(1, true);
	version = 2;
	await visit(2);
	await visit(2);
	session.qaAuth = { authorized: true };
	await visit(2);
	session.qaAuth = undefined;
	version = 3;
	await visit(undefined);
	assert.deepEqual(events.filter(([url]) => url === '/app.js').map(([, tag]) => tag),
		[undefined, '"1"', undefined, '"1"', '"2"', undefined, '"2"']);
	assert.equal(events.filter(([url]) => url === '/').length, 7);
	assert.equal(events.filter(([url]) => url === '/api').length, 7);
	assert.ok(events.every(([url, tag]) => url === '/app.js' || !tag));
	assert.equal(browser.assetStats().validated, 2);
	assert.ok(browser.assetStats().reusedBytes >= 12000);
});

test('queued link restores get a turn behind two foreground loads without spending their GET budget in the queue', async t => {
	const targetUrl = 'http://127.0.0.1/';
	const browser = await createQaBrowser({ session: { targetUrl, engine: 'chromium' }, limitPageLoads: () => true,
		env: { NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' } });
	t.after(() => browser.close());
	const starts = [], block = Promise.withResolvers();
	const load = (id, restoreDeadline) => browser.goto({
		isClosed: () => false,
		async goto(url, { timeout }) {
			starts.push([id, timeout]);
			if (id < 3) await block.promise;
			throw Error('end of fixture');
		}
	}, targetUrl, {}, { timeoutMs: restoreDeadline ? 30 : 4000, restoringLinks: !!restoreDeadline, restoreDeadline });
	const settled = Promise.allSettled([load(0), load(1), load(2), load(3, Date.now() + 3000),
		load(4), load(5), load(6), load(7, Date.now() + 10)]);
	await new Promise(resolve => setTimeout(resolve, 80));
	block.resolve();
	const outcomes = await settled;
	assert.deepEqual(starts.map(([id]) => id), [0, 1, 2, 4, 5, 3, 6]);
	assert.equal(starts.find(([id]) => id === 3)[1], 30);
	assert.match(outcomes[7].reason.message, /deadline/);
});
