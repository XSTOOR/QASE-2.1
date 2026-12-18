/**
 * Safety properties of the QA engine's browser layer. These guard the
 * read-only promise: a QA run must never write to the site under test
 * unless the owner explicitly authorized test writes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createQaBrowser, VIEWPORTS } from './browser.js';
import { checkMobileMenu } from './detectors/mobileMenu.js';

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

test('isolated Chrome interaction pages preserve the primary runtime and read-only policy', async t => {
	const target = await site();
	t.after(() => target.close());
	const session = { targetUrl: target.url, engine: 'chromium', environmentSnapshot: {
		envId: 'ENV-MAC-MACIMAC24-M1-VENTURA-CHR-151', platform: 'macos', browserCode: 'chrome',
		device: 'iMac (24-inch M1)', osVersion: 'Ventura', browserVersion: '151'
	} };
	const qa = await createQaBrowser({ session, env: ENV, limitPageLoads: () => true });
	t.after(() => qa.close());
	const primary = await qa.openPage(VIEWPORTS.desktop);
	const { page, log } = await qa.openPage(VIEWPORTS.desktop, { isolated: true, interaction: true });
	const host = page.context().browser();
	assert.notEqual(page.context(), primary.page.context());
	assert.equal(host.version(), primary.page.context().browser().version());
	assert.equal(host.browserType().name(), 'chromium');
	await qa.goto(page, target.url, log);
	await qa.interact(() => page.click('#xhr'));
	await page.waitForTimeout(400);
	assert.ok(qa.blocked(page).write_blocked >= 1);
	assert.equal(target.received.some(item => item.method === 'POST'), false);
	await qa.close();
	assert.equal(host.isConnected(), false);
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

// Phase 14 S1 (#22766): opaque-origin URLs carry no destination facts — the
// safety policy must reject them instead of waving them through unchecked.
test('data:/blob:/about: opaque URLs are policy-rejected; about:blank stays allowed', { timeout: 60_000 }, async () => {
	const target = await site();
	let browser;
	try {
		browser = await createQaBrowser({ session: { targetUrl: target.url, engine: 'chromium' }, env: ENV });
		assert.equal(await browser.policyAllows('about:blank', false), true, 'the harness initial page stays allowed');
		assert.equal(await browser.policyAllows('about:srcdoc', false), false, 'other about: URLs are rejected');
		assert.equal(await browser.policyAllows('data:text/html,<script>fetch("https://attacker.test")</script>', false), false, 'data: URLs are rejected');
		assert.equal(await browser.policyAllows('blob:https://attacker.test/uuid', false), false, 'blob: URLs are rejected');
	// The guardedFetch probe surface must enforce the same rule.
		const guarded = browser.guardedFetch(async () => { throw new Error('fetch must never be called'); });
		await assert.rejects(() => guarded('data:text/html,payload', {}), /Blocked by browser safety policy/, 'guardedFetch rejects data: URLs');
	} finally { await browser?.close(); await target.close(); }
});

// Phase 14 P14-4 (#25131): the SSRF verdict cache must re-evaluate after
// the TTL window so a stale allowed-verdict cannot outlive DNS changes.
	// Phase 14 P14-4 (#25131): the SSRF verdict cache must re-evaluate after
	// the TTL window so a stale allowed-verdict cannot outlive DNS changes.
	test('policy verdicts expire and are re-evaluated after QASE_BROWSER_POLICY_VERDICT_TTL_MS', { timeout: 60_000 }, async () => {
		const target = await site();
		let browser;
		try {
			browser = await createQaBrowser({ session: { targetUrl: target.url, engine: 'chromium' }, env: { ...ENV, QASE_BROWSER_POLICY_VERDICT_TTL_MS: '50' } });
			assert.equal(browser.policyVerdictTtlMs(), 50, 'the configured TTL window applies');
			const before = browser.policyEvaluationCount();
			assert.equal(await browser.policyAllows(target.url, true), true);
			const first = browser.policyEvaluationCount();
			assert.equal(first, before + 1, 'first call evaluates');
			assert.equal(await browser.policyAllows(target.url, true), true);
			assert.equal(browser.policyEvaluationCount(), first, 'cached within the TTL window');
			await new Promise(resolve => setTimeout(resolve, 70));
			assert.equal(await browser.policyAllows(target.url, true), true);
			assert.equal(browser.policyEvaluationCount(), first + 1, 'expired verdict is re-evaluated');
			assert.equal(await browser.policyAllows(target.url, true), true);
			assert.equal(browser.policyEvaluationCount(), first + 1, 'and re-cached until expiry again');
		} finally { await browser?.close(); await target.close(); }
	});

	test('a verdict cache configured to never expire (TTL 0) evaluates once per origin+kind', { timeout: 60_000 }, async () => {
		const target = await site();
		let browser;
		try {
			browser = await createQaBrowser({ session: { targetUrl: target.url, engine: 'chromium' }, env: { ...ENV, QASE_BROWSER_POLICY_VERDICT_TTL_MS: '0' } });
			assert.equal(browser.policyVerdictTtlMs(), 0, 'explicit 0 keeps the prior keep-forever behavior');
			assert.equal(await browser.policyAllows(target.url, true), true);
			const first = browser.policyEvaluationCount();
			await new Promise(resolve => setTimeout(resolve, 20));
			assert.equal(await browser.policyAllows(target.url, true), true);
			assert.equal(browser.policyEvaluationCount(), first, 'no re-evaluation when TTL is 0');
		} finally { await browser?.close(); await target.close(); }
	});

	test('policyAllowsDetailed shares the TTL revalidation window without flipping verdicts', { timeout: 60_000 }, async () => {
		const target = await site();
		let browser;
		try {
			browser = await createQaBrowser({ session: { targetUrl: target.url, engine: 'chromium' }, env: { ...ENV, QASE_BROWSER_POLICY_VERDICT_TTL_MS: '50' } });
			const nav = await browser.policyAllowsDetailed(target.url, true);
			assert.ok(nav && nav.allowed === true, 'detailed navigation verdict resolves allowed');
			assert.equal(await browser.policyAllows(target.url, true), true, 'the simple gate agrees');
			const after = browser.policyEvaluationCount();
			assert.equal(await browser.policyAllows(target.url, true), true);
			assert.equal(browser.policyEvaluationCount(), after, 'detNav and nav caches are distinct keys, both still within TTL');
			await new Promise(resolve => setTimeout(resolve, 70));
			await browser.policyAllowsDetailed(target.url, true);
		assert.equal(browser.policyEvaluationCount(), after + 1, 'detailed verdicts also re-evaluate after expiry');
	} finally { await browser?.close(); await target.close(); }
});
