/**
 * Safety properties of the QA engine's browser layer. These guard the
 * read-only promise: a QA run must never write to the site under test
 * unless the owner explicitly authorized test writes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createQaBrowser, plannedViewports, VIEWPORTS } from './browser.js';
import { checkMobileMenu } from './detectors/mobileMenu.js';

test('a retry inherits the devices used by its selected executor', () => {
	const session = {environmentSnapshot:{device:'Surface Laptop 5', deviceType:'desktop'}};
	const viewports = plannedViewports(session, true, ['desktop-layout','mobile-layout']);
	const retry = (unit, responsive) => plannedViewports({}, responsive, [], {viewports, scenario:{unit}}).map(p => p.label);
	assert.deepEqual(retry('history', false), ['Surface Laptop 5 2256×1504']);
	assert.deepEqual(retry('interactions', false), ['Surface Laptop 5 2256×1504', 'Mobile 390×844']);
	assert.deepEqual(retry('viewports', true), viewports.map(p => p.label));
});

async function site() {
	const received = [];
	const server = http.createServer((request, response) => {
		let body = '';
		request.on('data', chunk => { body += chunk; });
		request.on('end', () => {
			received.push({ method: request.method, url: request.url, body });
			response.writeHead(200, { 'Content-Type': 'text/html' });
			response.end(`<!doctype html><title>t</title>
<form method="post" action="/submit"><input name="a" value="1"><button id="send">Send</button></form>
<button id="xhr" type="button" onclick="fetch('/api/save',{method:'POST',body:'x'})">Save</button>
<button id="gql" type="button" onclick="fetch('/graphql',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({query:'{ items { id } }'})})">Load</button>
<a id="out" href="https://example.org/">Away</a>`);
		});
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	return { url: `http://127.0.0.1:${server.address().port}/`, received, close: () => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }) };
}

const ENV = { ...process.env, NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' };

test('closing a high-DPI Surface page during a Chromium live frame preserves its CSS viewport', { timeout: 30_000 }, async t => {
	const target = await site();
	t.after(target.close);
	const session = { targetUrl: target.url, engine: 'chromium' };
	const profile = plannedViewports({ environmentSnapshot: { device: 'Surface Laptop 5', deviceType: 'desktop' } }, false, [])[0];
	const firstFrame = Promise.withResolvers();
	const browser = await createQaBrowser({ session, env: ENV, publishFrame: firstFrame.resolve });
	try {
		const { page, log } = await browser.openPage(profile);
		await browser.goto(page, target.url, log);
		await page.evaluate(async () => {
			const sample = type => fetch('/measure?type=' + type + '&size=' + innerWidth + 'x' + innerHeight, { keepalive: true });
			addEventListener('resize', () => sample('resize'));
			await sample('ready');
		});
		assert.equal(await page.evaluate(() => devicePixelRatio), 1.25);
		browser.startFrames(10);
		const frame = await firstFrame.promise;
		assert.equal(Buffer.from(frame.base64, 'base64').readUInt16BE(0), 0xffd8);
		assert.deepEqual(frame.viewport, { width: 2256, height: 1504 });

		const client = await browser.chromeSession(page);
		const closed = Promise.withResolvers();
		const captures = [];
		// Close immediately after dispatch, with a real protocol capture still in flight.
		const send = client.send.bind(client);
		client.send = (method, params) => {
			const result = send(method, params);
			if (method === 'Page.captureScreenshot') {
				captures.push(params);
				page.close().then(closed.resolve, closed.reject);
			}
			return result;
		};
		const screenshot = page.screenshot.bind(page);
		page.screenshot = params => {
			const result = screenshot(params);
			page.close().then(closed.resolve, closed.reject);
			return result;
		};
		await closed.promise;
		assert.equal(captures.length, 1, 'live frame must capture the existing Chromium surface');
		assert.equal(captures[0].clip, undefined);
		assert.equal(captures[0].captureBeyondViewport, false);
		const samples = target.received.filter(r => r.url.startsWith('/measure?')).map(r => new URL(r.url, target.url).searchParams.get('size'));
		assert.deepEqual([...new Set(samples)], ['2256x1504']);
	} finally { await browser.close(); }
});

test('a verified menu transition survives blocked background writes on open and close', async () => {
	const target = await site();
	const browser = await createQaBrowser({ session: { targetUrl: target.url, engine: 'chromium' }, env: ENV });
	try {
		const { page, log } = await browser.openPage(VIEWPORTS.mobile);
		await browser.goto(page, target.url, log);
		await page.setContent('<meta name="viewport" content="width=device-width"><button type="button" aria-controls="drawer">Menu</button><nav id="drawer" hidden><a href="/a">About</a></nav>');
		await page.evaluate(() => {
			document.querySelector('button').onclick = () => {
				const nav = document.querySelector('nav');
				nav.hidden = !nav.hidden;
				fetch('/background', { method: 'POST' }).catch(() => {});
			};
		});
		const result = await checkMobileMenu(page, { browser, save: async () => undefined });
		assert.equal(result.status, 'passed', result.detail);
		assert.match(result.detail, /0 → 1 → 0/);
		assert.equal(browser.blocked(page).write_blocked, 2);
		assert.ok(!target.received.some(request => request.method === 'POST'));
	} finally { await browser.close(); await target.close(); }
});

test('interaction never sends writes, but GraphQL queries and page loads still work', { timeout: 60_000 }, async () => {
	const target = await site();
	const blocked = [];
	const browser = await createQaBrowser({ session: { targetUrl: target.url, engine: 'chromium' }, env: ENV, onBlocked: event => blocked.push(event) });
	try {
		const { page, log } = await browser.openPage(VIEWPORTS.desktop);
		await browser.goto(page, target.url, log);
		await browser.interact(async () => {
			await page.click('#xhr');
			await page.click('#gql');
			await page.waitForTimeout(400);
			await page.click('#send');
			await page.waitForTimeout(600);
		});
		const writes = target.received.filter(request => request.method !== 'GET');
		assert.deepEqual(writes.map(request => request.url), ['/graphql'], 'only the read-only GraphQL query reached the server');
		assert.ok(blocked.some(event => event.kind === 'write_blocked' && event.url.endsWith('/api/save')));
		assert.ok(blocked.some(event => event.kind === 'write_blocked' && event.url.endsWith('/submit')));
		assert.ok(browser.blocked(page).write_blocked >= 1);
		const other = await browser.openPage(VIEWPORTS.mobile);
		assert.equal(browser.blocked(other.page).write_blocked ?? 0, 0, 'a different page inherits no blocked writes');
	} finally { await browser.close(); await target.close(); }
});

test('a form POST navigation is blocked even outside an interaction window', { timeout: 60_000 }, async () => {
	const target = await site();
	const browser = await createQaBrowser({ session: { targetUrl: target.url, engine: 'chromium' }, env: ENV });
	try {
		const { page, log } = await browser.openPage(VIEWPORTS.desktop);
		await browser.goto(page, target.url, log);
		await page.evaluate(() => document.forms[0].submit());
		await page.waitForTimeout(800);
		assert.equal(target.received.filter(request => request.method === 'POST').length, 0);
	} finally { await browser.close(); await target.close(); }
});

test('the owner-authorized sign-in window permits exactly the bounded writes', { timeout: 60_000 }, async () => {
	const target = await site();
	const browser = await createQaBrowser({ session: { targetUrl: target.url, engine: 'chromium' }, env: ENV });
	try {
		const { page, log } = await browser.openPage(VIEWPORTS.desktop);
		await browser.goto(page, target.url, log);
		await browser.permitWritesFor(5000, async () => { await page.click('#send'); await page.waitForLoadState('load'); });
		assert.equal(target.received.filter(request => request.method === 'POST').length, 1);
		await browser.goto(page, target.url, log);
		await browser.interact(async () => { await page.click('#send'); await page.waitForTimeout(600); });
		assert.equal(target.received.filter(request => request.method === 'POST').length, 1, 'the window closes after the sign-in');
	} finally { await browser.close(); await target.close(); }
});

test('off-site navigation and private-network targets are blocked by policy', { timeout: 60_000 }, async () => {
	const target = await site();
	const blocked = [];
	let browser, strict;
	try {
		browser = await createQaBrowser({ session: { targetUrl: target.url, engine: 'chromium' }, env: ENV, onBlocked: event => blocked.push(event) });
		const { page, log } = await browser.openPage(VIEWPORTS.desktop);
		await browser.goto(page, target.url, log);
		await page.click('#out', { timeout: 5000 }).catch(() => {});
		await page.waitForTimeout(500);
		assert.ok(page.url().startsWith(target.url), `stays on the target page, not ${page.url()}`);
		assert.ok(blocked.some(event => event.kind === 'offsite_navigation'));
		strict = await createQaBrowser({ session: { targetUrl: target.url, engine: 'chromium' }, env: { ...process.env, NODE_ENV: 'production', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '' } });
		assert.equal(await strict.policyAllows(target.url, true), false, 'loopback targets are refused without an explicit allowance');
	} finally { await browser?.close(); await strict?.close(); await target.close(); }
});
