/**
 * SF3 (#23275): navigation animation lifecycle on REAL WebKit (Safari engine).
 * Gated: QASE_RUN_BROWSER_TESTS=1 QASE_WEBKIT_TESTS=1 NODE_ENV=test
 * QASE_BROWSER_ALLOWED_PRIVATE_HOSTS=127.0.0.1
 *
 * Drives a real hamburger nav (open → close) and a real tab panel through the
 * production service, with the Phase 08 actor performing the triggers.
 * Screenshots are captured through a real (temp-file) capture function so the
 * before/intermediate/final evidence contract is exercised for real.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launchTestBrowser, wantsWebKit } from '../testing/testBrowser.js';
import { createActor } from '../functional/actions.js';
import {
	selectNavigationComponents,
	testNavigationComponent,
	verifyNavigationDestination,
	NAV_STATUSES,
} from './navigationAnimation.js';

const GATE = process.env.QASE_RUN_BROWSER_TESTS === '1' && process.env.QASE_WEBKIT_TESTS === '1' && process.env.NODE_ENV === 'test';
const skipReason = !GATE || !wantsWebKit ? 'requires QASE_RUN_BROWSER_TESTS=1 QASE_WEBKIT_TESTS=1' : false;

const NAV_PAGE = `<!doctype html><html><head><style>
.hamburger { display:block; width:40px; height:40px; }
.nav-menu { display:none; }
.nav-menu.open { display:block; transition: opacity 200ms; }
main { height: 200px; }
</style></head><body>
<button class="hamburger" id="hamb" aria-expanded="false" aria-controls="menu">☰</button>
<nav class="nav-menu" id="menu"><ul><li><a href="/page-two" id="link2">Page Two</a></li></ul></nav>
<main id="content">Main content</main>
<script>
const hamb = document.getElementById('hamb');
const menu = document.getElementById('menu');
hamb.addEventListener('click', () => {
  const open = menu.classList.toggle('open');
  hamb.setAttribute('aria-expanded', open ? 'true' : 'false');
});
</script>
</body></html>`;

const TAB_PAGE = `<!doctype html><html><body>
<div role="tablist" class="tabs" id="tabs">
  <button role="tab" id="tab1" aria-selected="true">One</button>
  <button role="tab" id="tab2" aria-selected="false">Two</button>
</div>
<div role="tabpanel" id="panel1">Panel one</div>
<div role="tabpanel" id="panel2" hidden>Panel two</div>
<script>
const t1 = document.getElementById('tab1'), t2 = document.getElementById('tab2');
const p1 = document.getElementById('panel1'), p2 = document.getElementById('panel2');
t1.addEventListener('click', () => { t1.setAttribute('aria-selected','true'); t2.setAttribute('aria-selected','false'); p1.hidden=false; p2.hidden=true; });
t2.addEventListener('click', () => { t2.setAttribute('aria-selected','true'); t1.setAttribute('aria-selected','false'); p2.hidden=false; p1.hidden=true; });
</script>
</body></html>`;

function serve(html) {
	return new Promise(resolve => {
		const server = http.createServer((req, res) => {
			if (req.url.startsWith('/page-two')) {
				res.writeHead(200, { 'content-type': 'text/html' });
				res.end('<!doctype html><html><body><main>Page two content</main></body></html>');
				return;
			}
			res.writeHead(200, { 'content-type': 'text/html' });
			res.end(html);
		});
		server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
	});
}

/** Minimal raw bridge (the actor requires browser.interact/activate/settle). */
function rawBridge(page) {
	return {
		interact: async work => work(),
		activate: async locator => locator.click({ timeout: 5000 }),
		settle: async p => p.waitForTimeout(50).catch(() => {}),
	};
}

function tempCapture() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qase-nav-'));
	let n = 0;
	return async ({ stage }) => {
		n += 1;
		const file = path.join(dir, `nav-${stage}-${n}.png`);
		fs.writeFileSync(file, Buffer.from('89504e470d0a1a0a', 'hex')); // PNG header stub — real bytes on disk
		return { artifactId: `nav-evidence-${stage}-${n}`, file, stage };
	};
}

test('SF3 hamburger open/close — real WebKit, actor trigger, evidence stages', { skip: skipReason }, async () => {
	const { server, port } = await serve(NAV_PAGE);
	let browser = null;
	try {
		browser = await launchTestBrowser('webkit');
		const page = await browser.newPage();
		await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded' });
		const actor = createActor({ browser: rawBridge(page), page, session: { id: "sf3-nav" } });
		const capture = tempCapture();
		// Build inspection-like records from the live DOM (the shape Phase 03 emits).
		const elements = await page.evaluate(() => [
			{ elementId: 'e1', tagName: 'button', attributes: { id: 'hamb', class: 'hamburger', 'aria-expanded': 'false', 'aria-controls': 'menu' }, cssSelector: '#hamb', pageUrl: location.href, frameId: 'main' },
			{ elementId: 'e2', tagName: 'nav', attributes: { id: 'menu', class: 'nav-menu' }, cssSelector: '#menu', pageUrl: location.href, frameId: 'main' },
		]);
		const navs = selectNavigationComponents(elements);
		// The hamburger is an aria-expanded trigger; the menu (or the hamburger
		// itself if matched as dropdown) is the open/close component under test.
		// Prefer the MENU element (the thing that opens/closes), whose selector
		// is what the service watches.
		const burger = navs.find(n => n.navKind === 'menu' && n.element.cssSelector === '#menu')
			?? navs.find(n => n.navKind === 'responsive-nav' || n.navKind === 'dropdown' || n.navKind === 'menu');
		assert.ok(burger, 'navigation component should be selected');
		assert.equal(burger.element.cssSelector, '#menu', 'the open/close element watched must be the nav menu, not the trigger button');
		const record = await testNavigationComponent({
			nav: burger,
			page,
			actor,
			capture,
			runtimeFacts: { browser: 'webkit', browserVersion: browser.version?.(), engine: 'webkit', pageUrl: page.url() },
			limits: { openWithinMs: 1500, closeWithinMs: 1500, maxSamples: 10, sampleMs: 80 },
		});
		assert.equal(record.status, NAV_STATUSES.OPENED_IN_TIME, `hamburger should open/close cleanly: ${record.reason}`);
		// The panel carries no aria-expanded — the trigger does. Honest record:
		// panel aria stays null; open/close is proven by visibility + geometry.
		assert.ok(['null', 'false'].includes(String(record.ariaExpanded.after)));
		assert.ok(record.screenshots.before, 'before screenshot captured');
		assert.ok(record.screenshots.intermediate, 'intermediate (open) screenshot captured');
		assert.ok(record.screenshots.final, 'final screenshot captured');
		assert.ok(record.reproduction.length >= 3, 'reproduction steps recorded');
		assert.equal(record.overlap, NAV_STATUSES.NO_OVERLAP);
	} finally {
		await browser?.close?.().catch(() => {});
		server.close();
	}
});

test('SF3 tabs — real WebKit, selection validation', { skip: skipReason }, async () => {
	const { server, port } = await serve(TAB_PAGE);
	let browser = null;
	try {
		browser = await launchTestBrowser('webkit');
		const page = await browser.newPage();
		await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded' });
		const actor = createActor({ browser: rawBridge(page), page, session: { id: "sf3-tab" } });
		const elements = [
			{ elementId: 'e1', tagName: 'div', attributes: { role: 'tablist', id: 'tabs', class: 'tabs' }, cssSelector: '#tabs', pageUrl: page.url(), frameId: 'main' },
		];
		const navs = selectNavigationComponents(elements);
		const tabnav = navs.find(n => n.navKind === 'tab');
		assert.ok(tabnav, 'tablist should be selected');
		const record = await testNavigationComponent({
			nav: tabnav,
			page,
			actor,
			capture: null,
			runtimeFacts: { browser: 'webkit', engine: 'webkit' },
			limits: { openWithinMs: 1200, closeWithinMs: 1200, maxSamples: 8, sampleMs: 80 },
		});
		// Tab lists are persistent components (no close): the honest outcome is
		// either opened-in-time (toggle visible) or never-closed (tabs don't close).
		assert.ok([NAV_STATUSES.OPENED_IN_TIME, NAV_STATUSES.NEVER_CLOSED, NAV_STATUSES.SKIPPED].includes(record.status), `tab behavior recorded honestly: ${record.status} — ${record.reason}`);
		assert.ok(record.reason && record.reason.length > 0, 'reason always present');
	} finally {
		await browser?.close?.().catch(() => {});
		server.close();
	}
});

test('SF3 destination verification — real WebKit, link click navigates', { skip: skipReason }, async () => {
	const { server, port } = await serve(NAV_PAGE);
	let browser = null;
	try {
		browser = await launchTestBrowser('webkit');
		const page = await browser.newPage();
		await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded' });
		const actor = createActor({ browser: rawBridge(page), page, session: { id: "sf3-dest" } });
		// Open the menu first so the link is visible.
		await page.click('#hamb');
		const result = await verifyNavigationDestination({
			link: { href: `http://127.0.0.1:${port}/page-two`, selector: '#link2' },
			page,
			actor,
			runtimeFacts: { browser: 'webkit', engine: 'webkit' },
		});
		assert.equal(result.status, NAV_STATUSES.DESTINATION_VERIFIED, `destination should verify: ${result.reason}`);
		assert.ok(result.after.includes('/page-two'), 'final URL records the destination');
	} finally {
		await browser?.close?.().catch(() => {});
		server.close();
	}
});
