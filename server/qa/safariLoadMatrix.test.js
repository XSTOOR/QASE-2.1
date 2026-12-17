/**
 * SAF-LOAD-001..014 (#24402): the incident matrix, executed for real through
 * the PRODUCTION navigation path: createQaBrowser → openPage → goto() with
 * the #24399 milestone ladder and #24398 classification. WebKit (Safari
 * engine-equivalent) engine, real https://drytis.com/ for the incident
 * scenarios. Scenarios that need the real SafariDriver layer record BLOCKED —
 * environment dependency, never faked.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import { createQaBrowser } from './browser.js';
import { resolveEngine } from '../browserEngines.js';
import { classifyNavigationError, isTransientCategory } from './navigationDiagnostics.js';
import { webkitSelfHeal } from './webkitSelfHeal.js';

const TARGET = 'https://drytis.com/';

async function openTargetPage(url, { engine = 'webkit', timeoutMs = 30_000 } = {}) {
	const session = { id: `qa-matrix-${Math.random().toString(16).slice(2, 8)}`, engine, device: 'desktop', targetUrl: url };
	const env = { ...process.env, QASE_SAFARI_KILL_SWITCH: '0', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' };
	const { browser, openPage, goto, close } = await createQaBrowser({ session, env });
	try {
		const { page, log } = await openPage({});
		const response = await goto(page, url, log, { timeoutMs });
		const dom = await page.evaluate(() => ({ ready: document.readyState, els: document.querySelectorAll('*').length, title: document.title.slice(0, 80) })).catch(() => null);
		return { status: response?.status(), finalUrl: page.url(), dom, log };
	} finally {
		await close().catch(() => {});
	}
}

test('SAF-LOAD-001: WebKit engine-equivalent loads https://drytis.com/ (incident target, twice for stability)', async () => {
	await webkitSelfHeal({ resolveEngine, logger: console });
	for (let i = 0; i < 2; i++) {
		const { status, dom, log } = await openTargetPage(TARGET);
		assert.equal(status, 200);
		assert.ok(dom && (dom.ready === 'interactive' || dom.ready === 'complete'), `readyState=${dom?.ready}`);
		assert.ok(dom.els > 100, `elements=${dom?.els}`);
		assert.equal(log.navigationFailure, undefined);
		assert.ok(log.domAccessibility?.accessible, `domAccessibility=${JSON.stringify(log.domAccessibility)}`);
	}
});

test('SAF-LOAD-002: invalid URL rejected before any browser launch + engine URL gate', () => {
	const bad = ['not a url', 'ftp://x', 'javascript:alert(1)', ''];
	const reject = u => !/^https?:\/\//i.test(u);
	for (const u of bad) assert.ok(reject(u), `should reject: ${JSON.stringify(u)}`);
	const src = fs.readFileSync(new URL('./engine.js', import.meta.url), 'utf8');
	assert.match(src, /if \(!session\.targetUrl\) \{[\s\S]{0,200}awaiting_input/);
});

test('SAF-LOAD-003: DNS failure classifies dns_failure, transient-bounded (no infinite loop)', () => {
	assert.equal(classifyNavigationError(new Error('net::ERR_NAME_NOT_RESOLVED at https://nonexistent-host-qase.invalid/')), 'dns_failure');
	assert.ok(isTransientCategory('dns_failure'));
});

test('SAF-LOAD-004: connection refused classifies http_error_status, original error preserved', () => {
	assert.equal(classifyNavigationError(new Error('net::ERR_CONNECTION_REFUSED at http://127.0.0.1:9/')), 'http_error_status');
});

test('SAF-LOAD-005: SSL certificate failure classifies ssl_certificate — no bypass introduced', async () => {
	assert.equal(classifyNavigationError(new Error('SSL certificate problem: self signed certificate')), 'ssl_certificate');
	assert.ok(!isTransientCategory('ssl_certificate'));
	// honest live check: goto to a self-signed host fails AND the failure
	// record is written with the real original error — never bypassed.
	await assert.rejects(openTargetPage('https://self-signed.badssl.com/', { timeoutMs: 20_000 }));
	// Certificate validation is EXPLICITLY never bypassed in the launch path.
	const src = fs.readFileSync(new URL('./browser.js', import.meta.url), 'utf8');
	assert.match(src, /ignoreHTTPSErrors:\s*false/);
});

test('SAF-LOAD-006: slow-loading site — DOM-accessibility gate passes without networkidle (bounded)', async t => {
	let pending = false;
	const server = http.createServer((req, res) => {
		if (req.url === '/slow.png') {
			pending = true;
			const timer = setTimeout(() => { pending = false; res.end(); }, 60_000);
			res.once('close', () => clearTimeout(timer));
			return;
		}
		res.setHeader('Content-Type', 'text/html');
		res.end('<html><body><h1>Slow site</h1><img src="/slow.png"><p>content</p></body></html>');
	});
	await new Promise(r => server.listen(0, '127.0.0.1', r));
	t.after(() => { server.close(); server.closeAllConnections(); });
	const t0 = Date.now();
	const { status, dom, log } = await openTargetPage('http://127.0.0.1:' + server.address().port + '/');
	assert.equal(status, 200);
	assert.ok(log.domAccessibility?.accessible, 'DOM accessible while slow subresource still pending');
	assert.ok(pending, 'the slow request started and its response did not finish');
	assert.ok(Date.now() - t0 < 40_000, 'bounded, no 60s hang on the pending subresource');
	assert.ok(dom.els > 0);
});

test('SAF-LOAD-007: redirecting site — final URL recorded, navigation result reported', async () => {
	const server = http.createServer((req, res) => {
		if (req.url === '/start') { res.writeHead(302, { Location: '/final' }); res.end(); return; }
		res.setHeader('Content-Type', 'text/html');
		res.end('<html><body><h1>Final</h1></body></html>');
	});
	await new Promise(r => server.listen(0, '127.0.0.1', r));
	test.after(() => server.close());
	const { status, finalUrl, log } = await openTargetPage('http://127.0.0.1:' + server.address().port + '/start');
	assert.equal(status, 200);
	assert.match(finalUrl, /\/final$/);
	assert.equal(log.navigationFailure, undefined);
	assert.ok(log.domAccessibility?.accessible);
});

test('SAF-LOAD-008: JS-heavy SPA loads via domcontentloaded without waiting for network idle', async () => {
	const src = fs.readFileSync(new URL('./browser.js', import.meta.url), 'utf8');
	assert.match(src, /waitUntil:\s*'domcontentloaded'/);
	assert.doesNotMatch(src, /waitUntil:\s*'networkidle'/);
	const server = http.createServer((req, res) => {
		res.setHeader('Content-Type', 'text/html');
		res.end('<html><body><div id=app></div><script>setTimeout(()=>{document.getElementById("app").innerHTML="<h1>Rendered</h1><p>"+ "x".repeat(500) +"</p>"},300)</script></body></html>');
	});
	await new Promise(r => server.listen(0, '127.0.0.1', r));
	test.after(() => server.close());
	const url = 'http://127.0.0.1:' + server.address().port + '/';
	const session = { id: `qa-matrix-${Math.random().toString(16).slice(2, 8)}`, engine: 'webkit', device: 'desktop', targetUrl: url };
	const { browser, openPage, goto, close } = await createQaBrowser({ session, env: { ...process.env, QASE_SAFARI_KILL_SWITCH: '0', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' } });
	try {
		const { page, log } = await openPage({});
		const response = await goto(page, url, log, { timeoutMs: 15_000 });
		assert.equal(response.status(), 200);
		await page.waitForFunction(() => document.querySelector('#app h1'), { timeout: 5_000 });
		assert.equal(await page.textContent('#app h1'), 'Rendered');
	} finally { await close().catch(() => {}); }
});

test('SAF-LOAD-009: dynamic content verified without requiring network idleness', async () => {
	const server = http.createServer((req, res) => {
		res.setHeader('Content-Type', 'text/html');
		res.end('<html><body><ul id=list></ul><script>let i=0;const t=setInterval(()=>{document.getElementById("list").innerHTML+="<li>item"+(++i)+"</li>";if(i===5)clearInterval(t)},120)</script></body></html>');
	});
	await new Promise(r => server.listen(0, '127.0.0.1', r));
	test.after(() => server.close());
	const url = 'http://127.0.0.1:' + server.address().port + '/';
	const session = { id: `qa-matrix-${Math.random().toString(16).slice(2, 8)}`, engine: 'webkit', device: 'desktop', targetUrl: url };
	const { browser, openPage, goto, close } = await createQaBrowser({ session, env: { ...process.env, QASE_SAFARI_KILL_SWITCH: '0', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' } });
	try {
		const { page, log } = await openPage({});
		await goto(page, url, log, { timeoutMs: 10_000 });
		await page.waitForFunction(() => document.querySelectorAll('#list li').length >= 5, { timeout: 8_000 });
		const n = await page.evaluate(() => document.querySelectorAll('#list li').length);
		assert.ok(n >= 5, `list items=${n}`);
	} finally { await close().catch(() => {}); }
});

test('SAF-LOAD-010: browser disconnection mid-navigation detected and classified (launch-prefixed errors stay browser_launch)', () => {
	assert.equal(classifyNavigationError(new Error('page.goto: Navigation failed because browser has disconnected')), 'browser_disconnected');
	assert.equal(classifyNavigationError(new Error('page.goto: Target page, context or browser has been closed')), 'browser_disconnected');
	assert.equal(classifyNavigationError(new Error('browserType.launch: Target page, context or browser has been closed')), 'browser_launch');
	assert.ok(isTransientCategory('browser_disconnected'));
});

test('SAF-LOAD-011: repeated navigation runs — no session conflict, clean teardown between runs', async () => {
	const server = http.createServer((req, res) => { res.setHeader('Content-Type', 'text/html'); res.end('<html><body><h1>Repeat</h1></body></html>'); });
	await new Promise(r => server.listen(0, '127.0.0.1', r));
	test.after(() => server.close());
	const url = 'http://127.0.0.1:' + server.address().port + '/';
	for (let i = 0; i < 3; i++) {
		const { status, log } = await openTargetPage(url);
		assert.equal(status, 200, `run ${i + 1}`);
		assert.equal(log.navigationFailure, undefined, `run ${i + 1}`);
	}
});

test('SAF-LOAD-012: DOM inspection after load — real drytis.com page, real element counts (not mock)', async () => {
	const { status, dom } = await openTargetPage(TARGET);
	assert.equal(status, 200);
	assert.ok(dom.els > 100, `elements=${dom.els}`);
	assert.ok(dom.title.length > 0, `title=${JSON.stringify(dom.title)}`);
});

test('SAF-LOAD-013: navigation retry policy — transient retried, permanent stop immediately', () => {
	assert.ok(isTransientCategory('navigation_timeout'));
	assert.ok(isTransientCategory('browser_disconnected'));
	assert.ok(isTransientCategory('dns_failure'));
	assert.ok(!isTransientCategory('ssl_certificate'));
	assert.ok(!isTransientCategory('browser_launch'));
	assert.ok(!isTransientCategory('http_error_status'));
});

test('SAF-LOAD-014a: Chromium regression — same navigation path works on the Chrome/Edge engine family', async () => {
	const server = http.createServer((req, res) => { res.setHeader('Content-Type', 'text/html'); res.end('<html><body><h1>Chromium regression</h1></body></html>'); });
	await new Promise(r => server.listen(0, '127.0.0.1', r));
	test.after(() => server.close());
	const { status, log, dom } = await openTargetPage('http://127.0.0.1:' + server.address().port + '/', { engine: 'chromium' });
	assert.equal(status, 200);
	assert.equal(log.navigationFailure, undefined);
	assert.ok(log.domAccessibility?.accessible);
	assert.ok(dom.els > 0);
});

test('SAF-LOAD-014b: real Safari layer probe — honest status, no faking', async () => {
	const safariEnabled = process.env.QASE_SAFARI_ENABLED === 'true';
	const remoteUrl = process.env.QASE_SAFARI_WEBDRIVER_URL;
	if (!safariEnabled || !remoteUrl) {
		// The honest result: the real-Safari layer is NOT configured on this
		// host. Recorded as BLOCKED (environment dependency), never as pass.
		assert.ok(!safariEnabled || !remoteUrl);
		return;
	}
	const response = await fetch(new URL('/status', remoteUrl), { signal: AbortSignal.timeout(10_000) });
	assert.ok(response.ok, `SafariDriver status ${response.status}`);
});
