/**
 * Overlap checks in the page audit: real overlaps are reported; a fixed header
 * over content that has scrolled beneath it (design) is not.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { pageAudit } from './pageAudit.js';

const page = (bodyPadding, headerBackground = '#111') => `<!doctype html><html lang="en"><head><title>T</title><style>
	body{margin:0;font:16px sans-serif;padding-top:${bodyPadding}px}
	header{position:fixed;top:0;left:0;right:0;height:72px;background:${headerBackground};color:#fff;display:flex;align-items:center;padding:0 20px}
	main p{margin:0 20px 16px}</style></head><body><header><a href="/">Brand</a></header>
	<main><h1 style="margin:8px 20px">Build software with engineers</h1>${'<p>Paragraph of copy that is long enough to read.</p>'.repeat(80)}</main></body></html>`;

const underHeader = issues => issues.filter(issue => /hidden under the fixed header/.test(issue.title));

test('page audit: content hidden under a fixed header at the top is reported; scrolled-under content and a padded page are not', { timeout: 60_000 }, async () => {
	const browser = await chromium.launch();
	try {
		const tab = await browser.newPage({ viewport: { width: 1280, height: 800 } });
		await tab.setContent(page(0));
		const broken = await tab.evaluate(pageAudit, {});
		assert.equal(underHeader(broken.issues ?? broken).length, 1, JSON.stringify((broken.issues ?? broken).map(issue => issue.title)));
		await tab.setContent(page(80));
		assert.equal(underHeader((await tab.evaluate(pageAudit, {})).issues ?? []).length, 0, 'content starts below the header');
		await tab.evaluate(() => window.scrollTo(0, 1500));
		const scrolled = await tab.evaluate(pageAudit, {});
		assert.equal(underHeader(scrolled.issues ?? scrolled).length, 0, 'content scrolled under a fixed header is design');
		assert.equal((scrolled.issues ?? scrolled).filter(issue => ['text_obscured', 'text_overlap', 'control_obscured'].includes(issue.kind)).length, 0, JSON.stringify((scrolled.issues ?? scrolled).map(issue => issue.title)));
		await tab.setContent(page(0, 'transparent'));
		assert.equal(underHeader((await tab.evaluate(pageAudit, {})).issues ?? []).length, 0, 'a see-through bar whose text does not land on the text below is design');
	} finally { await browser.close(); }
});

test('page audit: an overlap seen only while the page is still moving is not reported; one that stays is', { timeout: 90_000 }, async () => {
	const { auditPage } = await import('./page.js');
	const browser = await chromium.launch();
	const fixture = settles => `<!doctype html><html lang="en"><head><title>T</title><meta name="viewport" content="width=device-width"><style>body{margin:0;font:16px sans-serif}main{padding:20px}#ad{position:absolute;top:60px;left:20px;width:300px;height:40px;background:#fff;color:#000}</style></head>
		<body><main><h1>Menu</h1><p id="target" style="margin-top:20px">Alerts, Frame and Windows</p></main><div id="ad">Browser Windows</div>
		<script>${settles ? "setTimeout(() => { document.getElementById('ad').style.top = '400px'; }, 500)" : ''}</script></body></html>`;
	try {
		for (const [settles, expected] of [[true, 0], [false, 1]]) {
			const tab = await browser.newPage({ viewport: { width: 1280, height: 800 } });
			await tab.setContent(fixture(settles));
			const found = await auditPage(tab, { url: 'http://t.test/', viewport: 'desktop', maxScreens: 1, save: async () => undefined, log: () => {} });
			const list = found.candidates ?? found;
			const overlaps = list.filter(item => /text_obscured|text_overlap/.test(item.detector));
			assert.equal(overlaps.length, expected, `${settles ? 'moving' : 'stable'}: ${list.map(item => item.title).join(' | ')}`);
			await tab.close();
		}
	} finally { await browser.close(); }
});

test('layout shift counts only while the page loads, not shifts caused later by the tester', { timeout: 60_000 }, async () => {
	const { OBSERVER_SCRIPT } = await import('./pageAudit.js');
	const http = await import('node:http');
	const html = `<!doctype html><html lang="en"><head><title>T</title></head><body><div id="slot"></div><p style="font-size:40px">Content that moves</p>${'<p>text</p>'.repeat(30)}
		<script>setTimeout(() => { document.getElementById('slot').style.height = '300px'; }, 200);</script></body></html>`;
	const server = http.createServer((request, response) => { response.writeHead(200, { 'content-type': 'text/html' }); response.end(html); });
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	const browser = await chromium.launch();
	try {
		const tab = await browser.newPage({ viewport: { width: 1000, height: 700 } });
		await tab.addInitScript(OBSERVER_SCRIPT);
		await tab.goto(`http://127.0.0.1:${server.address().port}/`);
		await tab.waitForTimeout(800);
		const early = (await tab.evaluate(pageAudit, {})).metrics.cls;
		assert.ok(early > 0.1, `the load-time shift is counted (${early})`);
		await tab.waitForTimeout(3200);
		await tab.evaluate(() => { document.getElementById('slot').style.height = '0px'; }); // the tester's own action, long after load
		await tab.waitForTimeout(300);
		const late = (await tab.evaluate(pageAudit, {})).metrics.cls;
		assert.equal(late, early, 'a shift long after load is not added to the loading score');
	} finally { await browser.close(); server.close(); }
});

test('sideways scroll on a phone is measured only on pages that declare a responsive viewport', { timeout: 60_000 }, async () => {
	const browser = await chromium.launch();
	const wide = meta => `<!doctype html><html lang="en"><head><title>T</title>${meta}</head><body style="margin:0"><div style="width:550px;height:40px;background:#eee">wide app</div></body></html>`;
	try {
		const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
		const tab = await context.newPage();
		const kinds = async () => ((await tab.evaluate(pageAudit, { touch: true, mobileCheck: true, viewportWidth: 390, viewportHeight: 844 })).issues ?? []).map(issue => issue.kind);
		await tab.setContent(wide(''));
		assert.ok(!(await kinds()).includes('horizontal_overflow'), 'no viewport tag: the missing tag is the finding');
		await tab.setContent(wide('<meta name="viewport" content="width=device-width, initial-scale=1">'));
		assert.ok((await kinds()).includes('horizontal_overflow'), 'a responsive page wider than the phone does scroll sideways');
	} finally { await browser.close(); }
});

test('page audit: a link scrolled out of a sideways-scrolling breadcrumb is not "covered"; a teaser cut at whole lines is not "cut off"', { timeout: 60_000 }, async () => {
	const browser = await chromium.launch();
	try {
		const tab = await browser.newPage({ viewport: { width: 390, height: 844 } });
		// MDN's case: the last crumb is beyond the scrolling list's edge, where the theme button sits.
		await tab.setContent(`<!doctype html><html lang="en"><head><title>T</title><style>body{margin:0;font:16px/24px sans-serif}
			.bar{display:flex;align-items:center;padding:8px;gap:8px}.crumbs{display:flex;gap:16px;overflow-x:auto;white-space:nowrap;margin:0;padding:0;list-style:none;width:268px}
			.theme{width:36px;height:30px}.teaser{max-height:48px;overflow:hidden;width:300px}.button{display:inline-block;height:24px;overflow:hidden;width:90px;border:1px solid #000}</style></head>
			<body><header class="bar"><ol class="crumbs"><li><a href="/a">References</a></li><li><a href="/b">HTML</a></li><li><a href="/c">Reference</a></li><li><a href="/d">Attributes</a></li></ol><button class="theme">Theme</button></header>
			<main><h1>Page</h1><p class="teaser">MDN turns 20! Let's look at how we started, how MDN has changed over the years and where we are heading next with the docs.</p>
			<a class="button" href="/x">Download the full report now</a></main></body></html>`);
		const issues = (await tab.evaluate(pageAudit, {})).issues ?? [];
		assert.ok(!issues.some(issue => /Attributes/.test(issue.title) && /control_obscured|text_obscured/.test(issue.kind)), JSON.stringify(issues.map(issue => issue.title)));
		assert.ok(!issues.some(issue => issue.kind === 'text_clipped' && /MDN turns 20/.test(issue.title)), 'a teaser shown to exactly two lines is deliberate');
		assert.ok(issues.some(issue => issue.kind === 'text_clipped' && /Download the full report/.test(issue.title)), 'a button too small for its label is still reported');
	} finally { await browser.close(); }
});

test('layout shift caused by QASE closing a cookie banner is not the page\'s loading behaviour (gov.uk)', { timeout: 60_000 }, async () => {
	const { OBSERVER_SCRIPT } = await import('./pageAudit.js');
	const { dismissOverlays } = await import('../overlays.js');
	const http = await import('node:http');
	const html = `<!doctype html><html lang="en"><head><title>T</title></head><body>
		<div class="cookie-banner" role="region" aria-label="Cookies on GOV.UK" style="padding:40px;background:#f3f2f1"><p>We use some essential cookies to make this service work.</p><button type="button" onclick="this.closest('.cookie-banner').remove()">Reject additional cookies</button></div>
		<header style="height:60px;background:#000;color:#fff">GOV.UK</header><main><h1 style="font-size:48px">Benefits</h1>${'<p>Text.</p>'.repeat(40)}</main></body></html>`;
	const server = http.createServer((request, response) => { response.writeHead(200, { 'content-type': 'text/html' }); response.end(html); });
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	const browser = await chromium.launch();
	try {
		const tab = await browser.newPage({ viewport: { width: 1000, height: 700 } });
		await tab.addInitScript(OBSERVER_SCRIPT);
		await tab.goto(`http://127.0.0.1:${server.address().port}/`);
		await tab.waitForTimeout(400);
		const closed = await dismissOverlays(tab, { rounds: 2 });
		assert.ok(closed.length, 'the gov.uk-worded banner ("Reject additional cookies") is closed');
		assert.ok(await tab.evaluate(() => window.__qase.actedAt > 0), 'the moment QASE acted is recorded');
		// Anything QASE then changes by script (no user-input flag) moves the page, but is not the page loading.
		await tab.waitForTimeout(700); // past the browser's 500 ms "recent input" window
		await tab.evaluate(() => { document.querySelector('header').style.height = '260px'; });
		await tab.waitForTimeout(400);
		const raw = await tab.evaluate(() => window.__qase.cls);
		assert.ok(raw > 0.05, `the scripted change did move the page (${raw})`);
		assert.equal((await tab.evaluate(pageAudit, {})).metrics.cls, 0, 'but the loading score does not count it');
	} finally { await browser.close(); server.close(); }
});

test('a heading rendered inside a web component (shadow DOM) counts as the page heading', { timeout: 60_000 }, async () => {
	const browser = await chromium.launch();
	try {
		const tab = await browser.newPage({ viewport: { width: 1280, height: 800 } });
		const copy = '<p>Enough copy on the page to expect a heading for it, repeated so the page is not nearly empty.</p>'.repeat(4);
		await tab.setContent(`<!doctype html><html lang="en"><head><title>T</title></head><body><todo-app></todo-app>${copy}<script>
			customElements.define('todo-app', class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: 'open' }).innerHTML = '<header><h1>todos</h1></header>'; } });
		</script></body></html>`);
		const kinds = issues => (issues.issues ?? issues).map(issue => issue.kind);
		assert.ok(!kinds(await tab.evaluate(pageAudit, {})).includes('missing_h1'), 'the h1 inside the component is found');
		await tab.setContent(`<!doctype html><html lang="en"><head><title>T</title></head><body>${copy}</body></html>`);
		assert.ok(kinds(await tab.evaluate(pageAudit, {})).includes('missing_h1'), 'a page with no heading anywhere is still reported');
	} finally { await browser.close(); }
});

test('rendered contrast is measured outside the page: exact WCAG values, and no errors on a page whose CSP blocks data: images', { timeout: 60_000 }, async () => {
	const { renderedContrast } = await import('./png.js');
	const browser = await chromium.launch();
	try {
		const tab = await browser.newPage();
		const measure = async (fg, bg, head = '') => { await tab.setContent(`${head}<p id=t style="font:bold 40px sans-serif;color:${fg};background:${bg};padding:10px;margin:0;display:inline-block">Contrast</p>`); return renderedContrast(await tab.locator('#t').screenshot({ type: 'png' })); };
		assert.equal(await measure('#000', '#fff'), 21);
		assert.equal(await measure('#777', '#fff'), 4.48);
		assert.equal(await measure('#bfbfbf', '#f5f5f5'), 1.69);
		const errors = [];
		tab.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
		assert.ok(await measure('#767676', '#fff', `<meta http-equiv="Content-Security-Policy" content="img-src 'self'">`) > 4);
		assert.deepEqual(errors, [], 'the check leaves no trace in the page');
		assert.equal(renderedContrast(Buffer.from('not a png')), undefined);
	} finally { await browser.close(); }
});

test('a link named by an inner element\'s title or aria-label has a name; an empty one does not', { timeout: 60_000 }, async () => {
	const browser = await chromium.launch();
	try {
		const tab = await browser.newPage();
		await tab.setContent(`<!doctype html><html lang="en"><head><title>T</title></head><body><main><h1>List</h1>
			<a id="up_1" href="/vote?id=1"><div class="votearrow" title="upvote" style="width:10px;height:10px;background:#999"></div></a>
			<a id="up_2" href="/vote?id=2"><span aria-label="upvote" style="display:inline-block;width:10px;height:10px;background:#999"></span></a>
			<a id="bare" href="/x"><span aria-hidden="true" title="decor" style="display:inline-block;width:10px;height:10px;background:#999"></span></a></main></body></html>`);
		const result = await tab.evaluate(pageAudit, {});
		const unnamed = (result.issues ?? result).find(issue => issue.kind === 'control_no_name');
		assert.ok(unnamed, 'the bare link is still reported');
		assert.match(unnamed.title, /^1 button or link has/);
		assert.match(unnamed.selector, /#bare/);
	} finally { await browser.close(); }
});
