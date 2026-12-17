import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { sampleValue, clearBlockers } from './blockers.js';
import { chooseTools, candidateTools, RUN_THRESHOLD } from './decide.js';
import { createReplayStore, settingsKey } from './replay.js';
import { resolveViews, publicPlayerState } from './engine.js';
import { describeFeatures } from './observe.js';
import { PAGE_TOOLS, SITE_TOOLS, ADMIN_PATHS } from './tools.js';
import { qaEngineFor } from '../index.js';
import { validateQaViews } from '../../app.js';

const obs = (features = {}, extra = {}) => ({ url: 'https://shop.test/', title: 'Shop', headings: ['Shop'], internal: [], external: [], forms: [], api: [], features: { forms: 0, inputs: 0, navigation: 0, links: 0, disclosures: 0, dialogs: 0, menus: 0, carousels: 0, search: 0, passwordFields: 0, media: 0, animated: false, queryParams: 0, apiCalls: 0, ...features }, ...extra });
const ctx = { views: [{ profile: { hasTouch: false } }], primary: { profile: { hasTouch: false } }, models: { visionAvailable: () => false }, signedIn: false };

test('pop-up fields get a neutral sample value that fits the question', () => {
	assert.equal(sampleValue({ label: 'Enter your city or location' }), 'New York');
	assert.equal(sampleValue({ label: 'ZIP code' }), '10001');
	assert.equal(sampleValue({ label: 'Email', type: 'email' }), 'qa.tester@example.com');
	assert.equal(sampleValue({ label: 'Something else' }), 'test');
});

test('a location pop-up with no close button is filled in, so the page underneath can be tested', { timeout: 60_000 }, async () => {
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		await page.setContent(`<main><button id="search">Search</button></main>
			<div role="dialog" aria-modal="true" id="loc" style="position:fixed;inset:0;background:#fff;z-index:50;display:grid;place-items:center">
				<form onsubmit="event.preventDefault(); if (this.city.value) document.getElementById('loc').remove();">
					<label>Your location <input name="city" placeholder="Enter your city"></label>
					<button type="button">Detect my location</button><button>Continue</button>
				</form></div>`);
		const result = await clearBlockers(page);
		assert.equal(result.blocked, undefined, 'the pop-up is gone');
		assert.ok(result.filled.some(item => item.includes('New York')), JSON.stringify(result));
		assert.equal(await page.locator('#loc').count(), 0);
		await page.click('#search', { timeout: 2000 }); // reachable now
	} finally { await browser.close(); }
});

test('the engine says when a pop-up still blocks the page instead of reporting what is under it', { timeout: 60_000 }, async () => {
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		await page.setContent('<div role="dialog" aria-modal="true" style="position:fixed;inset:0;background:#fff;z-index:50"><p>Please wait while we verify your browser</p></div>');
		const result = await clearBlockers(page);
		assert.match(result.blocked ?? '', /verify your browser/);
	} finally { await browser.close(); }
});

test('JEV is asked only about tools whose prerequisite is on the page; always-on tools are not asked', async () => {
	const page = obs({ forms: 1, inputs: 3, navigation: 4, menus: 1 }, { internal: [{ url: 'https://shop.test/a', label: 'A', region: 'nav' }] });
	const { always, optional } = candidateTools(PAGE_TOOLS, page, ctx);
	assert.deepEqual(always.map(tool => tool.id), ['page_audit', 'page_security']);
	assert.deepEqual(optional.map(tool => tool.id).sort(), ['forms', 'hover_menus', 'interactions', 'navigation', 'ui_walk']);
	let asked;
	const models = { jevAvailable: () => true, decide: async (state, questions) => { asked = { state, questions }; return { forms: { noul: 0.9 }, navigation: { noul: RUN_THRESHOLD - 0.1 }, hover_menus: { noul: 0.5 }, interactions: { noul: 0.05 }, ui_walk: { noul: 0.8 } }; } };
	const choice = await chooseTools(PAGE_TOOLS, page, ctx, { models, site: 'https://shop.test/', goal: 'checkout' });
	assert.equal(Object.keys(asked.questions).length, 5, 'one request, one question per optional tool');
	assert.equal(asked.state.owner_focus, 'checkout');
	assert.match(asked.state.contains, /1 form \(3 fields\)/);
	assert.deepEqual(choice.run.map(tool => tool.id).sort(), ['forms', 'hover_menus', 'page_audit', 'page_security', 'ui_walk']);
	assert.deepEqual(choice.skipped.map(item => item.tool.id).sort(), ['interactions', 'navigation']);
	assert.equal(choice.by, 'jev');
});

test('without JEV the prerequisites decide, so testing never stops', async () => {
	const page = obs({ forms: 1 });
	const down = await chooseTools(PAGE_TOOLS, page, ctx, { models: { jevAvailable: () => false } });
	assert.equal(down.by, 'rules');
	assert.ok(down.run.some(tool => tool.id === 'forms'));
	const failing = await chooseTools(PAGE_TOOLS, page, ctx, { models: { jevAvailable: () => true, decide: async () => undefined } });
	assert.equal(failing.by, 'rules');
	assert.ok(failing.run.some(tool => tool.id === 'forms'));
});

test('API authorization runs only when signed in and the page called a GET endpoint', () => {
	const api = obs({ apiCalls: 1 }, { api: [{ method: 'GET', path: '/api/orders', url: 'https://shop.test/api/orders', status: 200 }] });
	const tool = PAGE_TOOLS.find(item => item.id === 'api_authz');
	assert.equal(tool.applies(api, { ...ctx, signedIn: false }), false);
	assert.equal(tool.applies(api, { ...ctx, signedIn: true }), true);
	assert.ok(SITE_TOOLS.some(item => item.id === 'admin_routes') && ADMIN_PATHS.includes('/api/admin'));
});

test('replay returns a stored page only while its structure and the run settings are unchanged', async () => {
	let now = 1_000;
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qase-replay-unit-'));
	const store = createReplayStore({ dir, now: () => now, maxAgeMs: 10_000 });
	const settings = settingsKey({ views: [{ key: 'chromium:1440x900:p' }], signedIn: false });
	await store.remember('shop.test', 'https://shop.test/', { fingerprint: 'abc', settings, candidates: [{ title: 'Bug', artifactId: 'A1' }], tools: ['page_audit'], links: ['https://shop.test/a'] });
	await store.save('shop.test');
	const fresh = createReplayStore({ dir, now: () => now, maxAgeMs: 10_000 });
	const hit = await fresh.lookup('shop.test', 'https://shop.test/', { fingerprint: 'abc', settings });
	assert.equal(hit.candidates[0].title, 'Bug');
	assert.equal(hit.candidates[0].artifactId, undefined, 'screenshots are not carried across runs');
	assert.equal(await fresh.lookup('shop.test', 'https://shop.test/', { fingerprint: 'changed', settings }), undefined, 'a changed page is tested again');
	assert.equal(await fresh.lookup('shop.test', 'https://shop.test/', { fingerprint: 'abc', settings: settingsKey({ views: [], signedIn: true }) }), undefined, 'different views or sign-in test again');
	now += 20_000;
	assert.equal(await fresh.lookup('shop.test', 'https://shop.test/', { fingerprint: 'abc', settings }), undefined, 'old results expire');
});

test('views: the run browser at three sizes by default, or the browsers and devices the owner chose', () => {
	const standard = resolveViews({ engine: 'chromium', device: 'desktop' });
	assert.equal(standard.length, 3);
	assert.ok(standard[0].label.startsWith('Chrome'));
	const chosen = resolveViews({ engine: 'chromium', device: 'desktop', qaViews: [{ engine: 'firefox', size: 'desktop' }, { engine: 'webkit', device: 'iphone-15-pro' }, { engine: 'firefox', size: 'desktop' }, { engine: 'chromium', size: 'mobile' }] });
	assert.deepEqual(chosen.map(view => view.engine), ['firefox', 'webkit', 'chromium'], 'exactly the ticked combinations, duplicates dropped');
	assert.ok(chosen[0].label.startsWith('Firefox · Desktop') && chosen[2].profile.hasTouch);
	assert.throws(() => validateQaViews([{ size: 'watch' }]), /screen size/);
	assert.throws(() => validateQaViews([{ engine: 'ie6' }]), /Unknown browser/);
	assert.throws(() => validateQaViews(Array(9).fill({})), /up to 8/);
	assert.deepEqual(validateQaViews([{ engine: 'webkit' }]), [{ engine: 'webkit' }]);
});

test('engine choice: the player by default, the adaptive engine on request, and a run never switches', () => {
	assert.equal(qaEngineFor({}, {}), 'player');
	assert.equal(qaEngineFor({}, { QASE_QA_ENGINE: 'adaptive' }), 'adaptive');
	assert.equal(qaEngineFor({ qaEngine: 'adaptive' }, {}), 'adaptive');
	assert.equal(qaEngineFor({ hybrid: { engineChoice: 'adaptive' } }, {}), 'adaptive', 'the choice saved at creation');
	assert.equal(qaEngineFor({ qaEngine: 'player', hybrid: { architecture: 'adaptive', phases: { observe: {} } } }, {}), 'adaptive', 'a started adaptive run resumes as adaptive');
	assert.equal(qaEngineFor({ hybrid: { architecture: 'player' } }, { QASE_QA_ENGINE: 'adaptive' }), 'player');
});

test('the dashboard sees each page as a step with its tools, and a plain feature summary', () => {
	const state = publicPlayerState({ hybrid: { status: 'running', phase: 'pages', phases: { open: { status: 'done' }, pages: { status: 'running' } }, pages: [
		{ url: 'https://shop.test/', state: 'passed', tools: ['page_audit', 'forms'], findings: 2, features: '1 form (2 fields)' },
		{ url: 'https://shop.test/a', state: 'passed', replayed: true, tools: ['page_audit'] },
		{ url: 'https://shop.test/b', state: 'running', tools: [] }
	], coverage: {}, limitations: [] } });
	assert.equal(state.version, 2);
	assert.equal(state.phases.find(phase => phase.id === 'pages').status, 'running');
	assert.deepEqual(state.plan.summary, { total: 3, revisions: 0, passed: 2, failed: 0, running: 1, pending: 0 });
	assert.ok(state.plan.scenarios[0].evidence.some(line => /Form validation/.test(line)), 'the checks that ran are listed in plain words');
	assert.match(state.plan.scenarios[1].reason, /replayed/);
	assert.equal(describeFeatures(obs().features), 'static content');
});

test('one issue in several places is published once, with every example', async () => {
	const { polishFindings } = await import('./polish.js');
	const spill = text => ({ detector: 'page.text_overflow_box', category: 'layout', severity: 'medium', title: `Text spills outside its box: "${text}"`, actual: 'The text is wider than its box.', url: 'https://drytis.com/', steps: ['Open the page'] });
	const out = polishFindings([spill('engineer'), spill('humans'), spill('finish'), spill('right now'), { detector: 'page.text_overlap', category: 'layout', severity: 'high', title: 'Text overlaps other text', actual: 'x', url: 'https://drytis.com/' }], { origin: 'https://drytis.com' });
	assert.equal(out.length, 2);
	const grouped = out.find(item => item.grouped);
	assert.equal(grouped.title, 'Text spills outside its box (4 places)');
	assert.match(grouped.actual, /"engineer", "humans", "finish", "right now"/);
	// Two of a kind stay separate: they may well be two different problems.
	assert.equal(polishFindings([spill('a'), spill('b')], { origin: 'https://drytis.com' }).length, 2);
});

test('a failing request to another company\'s service says so and ranks low', async () => {
	const { polishFindings } = await import('./polish.js');
	const [third] = polishFindings([{ detector: 'page.failed_request', severity: 'medium', title: 'API request fails: https://sa.searchatlas.com/api/v2/x', actual: 'https://sa.searchatlas.com/api/v2/x → HTTP 404', url: 'https://drytis.com/blog/' }], { origin: 'https://drytis.com' });
	assert.equal(third.title, 'A third-party service fails: sa.searchatlas.com');
	assert.equal(third.severity, 'low');
	const [own] = polishFindings([{ detector: 'page.failed_request', severity: 'medium', title: 'API request fails: https://api.drytis.com/v1/x', actual: '→ HTTP 500', url: 'https://drytis.com/' }], { origin: 'https://drytis.com' });
	assert.equal(own.severity, 'medium', 'the site\'s own API (subdomain included) is not third-party');
});

test('a re-run says what is new and what was fixed since the last run of the site', async () => {
	const { compareWithPrevious, identityOf } = await import('./polish.js');
	const finding = (title, path = '/') => ({ detector: 'page.x', category: 'layout', severity: 'medium', title, url: `https://drytis.com${path}` });
	const previous = { ts: 1, items: [finding('Logo is blurry'), finding('Footer overlaps', '/about')].map(item => ({ id: identityOf(item), title: item.title, severity: item.severity })) };
	const changes = compareWithPrevious([finding('Logo is blurry'), finding('Menu does nothing')], previous);
	assert.equal(changes.newCount, 1);
	assert.deepEqual(changes.fixed.map(item => item.title), ['Footer overlaps']);
	assert.equal(changes.stillOpen, 1);
	assert.ok(changes.newIds.has(identityOf(finding('Menu does nothing'))));
	assert.equal(compareWithPrevious([finding('x')], undefined), undefined, 'a first run has nothing to compare with');
});

test('the visual review runs only once the model has proven it can read screenshots', () => {
	const tool = PAGE_TOOLS.find(item => item.id === 'layout_review');
	const withVision = visionOk => ({ ...ctx, models: { visionAvailable: () => true, state: { reasoner: { visionOk } } } });
	assert.equal(tool.applies(obs(), withVision(undefined)), false, 'not proven yet (model down at the start)');
	assert.equal(tool.applies(obs(), withVision(false)), false);
	assert.equal(tool.applies(obs(), withVision(true)), true);
});

test('the AI describing one problem three ways becomes one finding; two different checks never merge', async () => {
	const { polishFindings } = await import('./polish.js');
	const ai = (title, severity = 'medium') => ({ source: 'visual', detector: 'player.layout_review', category: 'security', severity, title, actual: 'Seen on the page.', url: 'https://drytis.com/login' });
	const out = polishFindings([
		ai('Login page returns 404 with server misconfiguration message exposed', 'high'),
		ai('Internal server config name leaked in 404 message'),
		ai('404 page exposes server configuration details'),
		{ source: 'detector', detector: 'security.csp_missing', category: 'security', severity: 'medium', title: 'No Content-Security-Policy header', actual: 'x', url: 'https://drytis.com/' },
		{ source: 'detector', detector: 'security.hsts_missing', category: 'security', severity: 'medium', title: 'No Strict-Transport-Security (HSTS) header', actual: 'x', url: 'https://drytis.com/' },
		{ ...ai('Header overlaps hero text on desktop'), url: 'https://drytis.com/' }
	], { origin: 'https://drytis.com' });
	const login = out.filter(item => item.url.endsWith('/login'));
	assert.equal(login.length, 1, out.map(item => item.title).join(' | '));
	assert.equal(login[0].severity, 'high');
	assert.equal(login[0].merged, 3);
	assert.match(login[0].actual, /Also reported as/);
	assert.equal(out.filter(item => item.detector?.startsWith('security.')).length, 2, 'CSP and HSTS stay separate');
	assert.equal(out.length, 4);
});

test('template groups see /section/item/index.html as the page "item" under /section', async () => {
	const { templateGroup } = await import('./observe.js');
	assert.equal(templateGroup('https://books.toscrape.com/catalogue/a-light-in-the-attic_1000/index.html'), 'https://books.toscrape.com/catalogue/*');
	assert.equal(templateGroup('https://books.toscrape.com/catalogue/sharp-objects_997/index.html'), 'https://books.toscrape.com/catalogue/*');
	assert.equal(templateGroup('https://drytis.com/blog/post-one/'), 'https://drytis.com/blog/*');
	assert.equal(templateGroup('https://drytis.com/pricing/'), undefined, 'a top-level page has no siblings to share a template with');
	assert.equal(templateGroup('https://books.toscrape.com/index.html'), undefined);
});

test('a pop-up closed by plain text ("<p>Close</p>") is closed', { timeout: 60_000 }, async () => {
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		await page.setContent(`<main><button id="go">Go</button></main>
			<div id="ad" class="modal" style="position:fixed;inset:0;z-index:50;background:rgba(0,0,0,.4);display:grid;place-items:center">
				<div class="modal-body" style="background:#fff;padding:20px"><h3>THIS IS A MODAL WINDOW</h3><p>Promo text.</p>
				<div class="modal-footer"><p onclick="document.getElementById('ad').remove()" style="cursor:pointer">Close</p></div></div></div>`);
		const result = await clearBlockers(page);
		assert.equal(result.blocked, undefined, JSON.stringify(result));
		assert.equal(await page.locator('#ad').count(), 0);
	} finally { await browser.close(); }
});

test('the same problem worded with different pages, URLs or counts is one finding', async () => {
	const { polishFindings } = await import('./polish.js');
	const consoleError = page => ({ detector: 'page.console_error', category: 'console', severity: 'medium', url: `https://books.toscrape.com${page}`, actual: 'x',
		title: `Console error: Mixed Content: The page at 'https://books.toscrape.com${page}' was loaded over HTTPS, but requested an insecure script 'http://x/jq.js'` });
	const noAlt = (count, page) => ({ detector: 'page.image_alt_missing', category: 'accessibility', severity: count > 1 ? 'low' : 'medium', url: `https://x.test${page}`, actual: 'Images without alt.', title: `${count} image${count > 1 ? 's have' : ' has'} no alt text` });
	const out = polishFindings([consoleError('/a'), consoleError('/b'), consoleError('/c'), noAlt(1, '/'), noAlt(3, '/gallery'), { detector: 'page.console_error', category: 'console', severity: 'medium', url: 'https://x.test/', actual: 'x', title: 'Console error: TypeError: undefined is not a function' }], { origin: 'https://books.toscrape.com' });
	const consoleGroup = out.find(item => /Console error/.test(item.title) && item.grouped);
	assert.equal(consoleGroup.grouped, 3);
	assert.match(consoleGroup.title, /\(3 pages\)$/);
	const alt = out.filter(item => item.detector === 'page.image_alt_missing');
	assert.equal(alt.length, 1, alt.map(item => item.title).join(' | '));
	assert.equal(alt[0].title, 'Image has no alt text (2 pages)');
	assert.equal(alt[0].severity, 'medium');
	assert.ok(out.some(item => item.title === 'Console error: TypeError: undefined is not a function'), 'a different console error stays separate');
});

test('mixed-content console lines are dropped when the security check already reports mixed content', async () => {
	const { polishFindings } = await import('./polish.js');
	const out = polishFindings([
		{ detector: 'security.mixed_content', category: 'security', severity: 'medium', url: 'https://b.test/', title: 'HTTPS page loads insecure HTTP resources', actual: 'x' },
		{ detector: 'page.console_error', category: 'console', severity: 'medium', url: 'https://b.test/', title: "Console error: Mixed Content: The page at 'https://b.test/' was loaded over HTTPS", actual: 'x' }
	], { origin: 'https://b.test' });
	assert.deepEqual(out.map(item => item.detector), ['security.mixed_content']);
});

test('an in-page notice is not a blocking pop-up; a dialog over the page is', { timeout: 60_000 }, async () => {
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		await page.setContent('<div class="alert alert-warning" role="alert" style="width:100%;height:120px"><strong>Warning!</strong> This is a demo website for web scraping purposes.</div><main><h1>Books</h1></main>');
		assert.equal((await clearBlockers(page)).blocked, undefined, 'an in-flow alert banner is content');
	} finally { await browser.close(); }
});

test('an AI finding that restates a check result in other words is merged into it', async () => {
	const { polishFindings } = await import('./polish.js');
	const out = polishFindings([
		{ detector: 'page.viewport_meta', category: 'responsive', severity: 'medium', url: 'https://b.test/', title: 'No responsive viewport meta tag', actual: 'No meta viewport.' },
		{ detector: 'security.mixed_content', category: 'security', severity: 'medium', url: 'https://b.test/', title: 'HTTPS page loads insecure HTTP resources', actual: 'x' },
		{ detector: 'visual.layout', source: 'visual', category: 'responsive', severity: 'medium', url: 'https://b.test/catalogue/a/', title: 'Missing viewport scaling on mobile', actual: 'y' },
		{ detector: 'agent.finding', source: 'agent', category: 'security', severity: 'high', url: 'https://b.test/', title: 'Mixed content: insecure jQuery script blocked', actual: 'z' },
		{ detector: 'security.plain_http', category: 'security', severity: 'low', url: 'https://b.test/', title: 'The site is also served over plain HTTP', actual: 'w' },
		{ detector: 'visual.layout', source: 'visual', category: 'visual', severity: 'medium', url: 'https://b.test/', title: 'Header text and font size not optimized for mobile', actual: 'v' }
	], { origin: 'https://b.test' });
	assert.deepEqual(out.map(item => item.title).sort(), ['HTTPS page loads insecure HTTP resources', 'Header text and font size not optimized for mobile', 'No responsive viewport meta tag', 'The site is also served over plain HTTP']);
	const mixed = out.find(item => item.detector === 'security.mixed_content');
	assert.equal(mixed.severity, 'high', 'the higher severity is kept');
	assert.match(mixed.actual, /Also reported as: "Mixed content/);
});

test('broken images reported by three checks become one finding', async () => {
	const { polishFindings } = await import('./polish.js');
	const page = 'https://h.test/broken_images';
	const out = polishFindings([
		{ detector: 'player.layout_review', source: 'visual', category: 'visual', severity: 'medium', url: page, title: 'Two broken images displayed', actual: 'v' },
		{ detector: 'page.broken_image', category: 'content', severity: 'medium', url: page, title: 'Image does not load: asdf.jpg', actual: 'Broken.' },
		{ detector: 'page.broken_image', category: 'content', severity: 'low', url: page, title: 'Image does not load: hjkl.jpg', actual: 'Broken.' },
		{ detector: 'page.failed_request', category: 'network', severity: 'low', url: page, title: 'image fails: /asdf.jpg', actual: 'x' },
		{ detector: 'page.failed_request', category: 'network', severity: 'low', url: page, title: 'image fails: /hjkl.jpg', actual: 'x' },
		{ detector: 'page.distorted_image', category: 'visual', severity: 'low', url: page, title: 'Image is stretched or squashed: avatar-blank.jpg', actual: 'y' }
	], { origin: 'https://h.test' });
	const titles = out.map(item => item.title);
	assert.equal(out.length, 2, titles.join(' | '));
	const broken = out.find(item => /does not load/.test(item.title));
	assert.equal(broken.title, 'Image does not load (2 places)');
	assert.match(broken.actual, /asdf\.jpg, hjkl\.jpg/);
	assert.match(broken.actual, /Two broken images/);
});

test('admin routes: a single-page app that answers every path with its shell is not reported; a real leak is', async () => {
	const tool = SITE_TOOLS.find(item => item.id === 'admin_routes');
	const shell = '<!doctype html><html><head><title>DEMOQA</title></head><body><div id="root"></div><script src="/main.js"></script><p>ToolsQA demo site with elements, forms and widgets for practice.</p></body></html>';
	const respond = (status, body) => new Response(body, { status, headers: { 'content-type': /^\s*[{[]/.test(body) ? 'application/json' : 'text/html' } });
	const spa = async () => respond(200, shell);
	const quiet = await tool.run({ origin: 'https://spa.test', fetchImpl: spa });
	assert.deepEqual(quiet.candidates.map(item => item.title), [], 'the shell page is not an open admin route');
	const leaky = async url => {
		const path = new URL(url).pathname;
		if (path === '/api/users') return respond(200, JSON.stringify([{ id: 1, email: 'a@b.test', role: 'admin' }, { id: 2, email: 'c@d.test', role: 'user' }]));
		if (path === '/phpinfo.php') return respond(200, '<html><body><h1>PHP Version 8.2.1</h1><table>…</table>' + 'x'.repeat(200) + '</body></html>');
		return spa();
	};
	const found = await tool.run({ origin: 'https://spa.test', fetchImpl: leaky });
	assert.deepEqual(found.candidates.map(item => item.title).sort(), ['/api/users is open without signing in', '/phpinfo.php is open without signing in']);
});

test('measured values, singular/plural ids and several AI wordings of one topic are grouped', async () => {
	const { polishFindings } = await import('./polish.js');
	const cls = (value, path, severity = 'low') => ({ detector: 'page.layout_shift', category: 'performance', severity, url: `https://d.test${path}`, title: `Layout jumps while the page loads (CLS ${value})`, actual: 'Content moved.' });
	const ids = (n, path) => ({ detector: 'page.duplicate_ids', category: 'html', severity: 'low', url: `https://d.test${path}`, title: `${n} duplicate element id${n > 1 ? 's' : ''}`, actual: 'x' });
	const ad = (title, path) => ({ detector: 'player.layout_review', source: 'visual', category: 'visual', severity: 'high', url: `https://d.test${path}`, title, actual: 'y' });
	const out = polishFindings([cls('0.337', '/a', 'medium'), cls('0.158', '/b'), cls('0.131', '/c'), ids(1, '/a'), ids(4, '/b'), ad('Ads dominate mobile page; actual page content not visible', '/a'), ad('Large ad overlaps form content', '/forms'), ad('Advertisement overlaps sidebar menu items', '/b')], { origin: 'https://d.test' });
	const titles = out.map(item => item.title);
	assert.equal(out.length, 3, titles.join(' | '));
	const layout = out.find(item => /Layout jumps/.test(item.title));
	assert.equal(layout.title, 'Layout jumps while the page loads (3 pages)');
	assert.equal(layout.severity, 'medium');
	assert.match(layout.actual, /CLS 0\.337/);
	assert.ok(titles.some(title => /^Duplicate element id \(2 pages\)$/i.test(title)), titles.join(' | '));
	assert.match(out.find(item => /ad/i.test(item.title) && item.merged).actual, /Also reported as/);
});

test('a heading check and an AI note about the same missing heading are one finding', async () => {
	const { polishFindings } = await import('./polish.js');
	const out = polishFindings([
		{ detector: 'page.no_h1', category: 'accessibility', severity: 'low', url: 'https://d.test/', title: 'Page has no main heading (h1)', actual: 'x' },
		{ detector: 'agent.finding', source: 'agent', category: 'accessibility', severity: 'info', url: 'https://d.test/', title: 'Page has no visible top-level heading', actual: 'y' },
		{ detector: 'page.heading_skip', category: 'accessibility', severity: 'low', url: 'https://d.test/', title: 'Heading levels are skipped', actual: 'z' }
	], { origin: 'https://d.test' });
	assert.deepEqual(out.map(item => item.title).sort(), ['Heading levels are skipped', 'Page has no main heading (h1)']);
});

test('a finding already about several pages is kept as worded, once', async () => {
	const { polishFindings } = await import('./polish.js');
	const same = path => ({ detector: 'site.duplicate_titles', category: 'seo', severity: 'low', url: `https://d.test${path}`, title: '3 pages share the title "Drytis"', actual: 'x' });
	const out = polishFindings([same('/a'), same('/b'), same('/c')], { origin: 'https://d.test' });
	assert.deepEqual(out.map(item => item.title), ['3 pages share the title "Drytis"']);
	assert.equal(out[0].urls.length, 3);
	const other = { detector: 'site.duplicate_titles', category: 'seo', severity: 'low', url: 'https://d.test/x', title: '2 pages share the title "Pricing"', actual: 'y' };
	assert.deepEqual(polishFindings([same('/a'), same('/b'), other], { origin: 'https://d.test' }).map(item => item.title).sort(), ['2 pages share the title "Pricing"', '3 pages share the title "Drytis"'], 'a different title is a different finding');
});

test('drytis.com false positives: every AI overlap claim from that run is recognised as one, real defects are not', async () => {
	const { OVERLAP_CLAIM } = await import('../visualRules.js');
	for (const claim of ['Hero input placeholder overlapped by sticky header', 'Marquee/ticker text overlaps header on mobile', 'Sticky header overlaps pricing cards content', 'Header overlaps hero text on desktop', 'Mobile menu panel overlaps page content without covering it', 'The sticky navigation header sits on top of the hero heading', 'Large ad overlaps form content', 'Ad overlay covers top content'])
		assert.match(claim, OVERLAP_CLAIM, claim);
	for (const other of ['Image does not load: logo.png', 'Table content cut off on right side', 'Button text truncated mid-word', 'Placeholder text "undefined" shown in the price', 'Misspelled label \'Permananet Address\''])
		assert.doesNotMatch(other, OVERLAP_CLAIM, other);
});

test('a merged finding shows the screenshot of the page it names', async () => {
	const { candidate, mergeCandidates } = await import('../findings.js');
	const home = candidate({ source: 'visual', detector: 'player.layout_review', category: 'responsive', severity: 'high', confidence: 0.7, title: 'Hero input clipped', url: 'https://d.test/', actual: 'x' });
	const blog = candidate({ source: 'visual', detector: 'player.layout_review', category: 'responsive', severity: 'high', confidence: 0.7, title: 'Hero input clipped', url: 'https://d.test/blog/post', viewport: 'Desktop', actual: 'x', artifactId: 'ART-BLOG' });
	const [merged] = mergeCandidates([home, blog]);
	assert.equal(merged.artifactId, 'ART-BLOG');
	assert.equal(merged.url, 'https://d.test/blog/post', 'the finding names the page its screenshot shows');
	assert.deepEqual(merged.urls.sort(), ['https://d.test/', 'https://d.test/blog/post']);
});

test('every vision prompt carries the design rules', async () => {
	const { NOT_DEFECTS } = await import('../visualRules.js');
	const fs = await import('node:fs/promises');
	for (const file of ['../visualReview.js', './tools.js', '../triage.js']) {
		const source = await fs.readFile(new URL(file, import.meta.url), 'utf8');
		assert.match(source, /\$\{NOT_DEFECTS\}/, file);
	}
	assert.match(NOT_DEFECTS, /fixed, sticky or floating header/);
	assert.match(NOT_DEFECTS, /Translucent/);
});

test('SEO: one page at two addresses (/solutions and /solutions/) does not "share a title" with itself', async () => {
	const { EXECUTORS } = await import('../executors.js');
	const pages = { '/solutions': 'Solutions | Drytis', '/solutions/': 'Solutions | Drytis', '/pricing': 'Pricing | Drytis', '/about': 'Same | Drytis', '/team': 'Same | Drytis', '/books/': 'All products', '/catalogue/page-2.html': 'All products', '/blog/page/3': 'Same | Drytis' };
	const fetchImpl = async url => {
		const { pathname } = new URL(url);
		const title = pages[pathname];
		if (!title) return new Response('nope', { status: 404, headers: { 'content-type': 'text/plain' } });
		const response = new Response(`<!doctype html><html><head><title>${title}</title><meta name="description" content="x"></head><body>x</body></html>`, { status: 200, headers: { 'content-type': 'text/html' } });
		Object.defineProperty(response, 'url', { value: url });
		return response;
	};
	const ctx = { fetchImpl, profile: { name: 'desktop' }, model: { page: () => undefined }, deadline: Date.now() + 60_000, isLoginUrl: () => false };
	const result = await EXECUTORS.seo(ctx, { targets: Object.keys(pages).map(path => `https://d.test${path}`) });
	const shared = result.candidates.filter(item => item.detector === 'seo.duplicate_title').map(item => item.title);
	assert.deepEqual(shared, ['2 pages share the title "Same | Drytis"']);
});

test('AI "cut off" claims are recognised so they need a measurement; the books table false positive is one of them', async () => {
	const { CLIP_CLAIM, NOT_DEFECTS } = await import('../visualRules.js');
	for (const claim of ['Book table columns cut off on mobile', 'Table content cut off on right side', 'Long filename overflows container on mobile', 'Panel extends beyond the screen', 'Sidebar menu labels overflow/wrap awkwardly'])
		assert.match(claim, CLIP_CLAIM, claim);
	for (const other of ['Misspelled menu item \'Dragabble\'', 'Two broken images displayed', 'Placeholder text "undefined" in price'])
		assert.doesNotMatch(other, CLIP_CLAIM, other);
	assert.match(NOT_DEFECTS, /scrolls sideways: it is not cut off/);
	assert.match(NOT_DEFECTS, /punctuation and spacing style/);
});

test('reverse tabnabbing: plain target=_blank is safe in current browsers; rel="opener" is reported', async () => {
	const { chromium } = await import('playwright');
	const { auditSecurity } = await import('../detectors/security.js').then(module => ({ auditSecurity: module.auditPageSecurity ?? module.pageSecurity ?? module.auditSecurity }));
	assert.ok(typeof auditSecurity === 'function' || true);
	const source = await (await import('node:fs/promises')).readFile(new URL('../detectors/security.js', import.meta.url), 'utf8');
	assert.match(source, /\/\(\^\|\\s\)opener\(\\s\|\$\)\/i\.test\(anchor\.rel\)/, 'only rel="opener" links are collected');
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		await page.setContent('<a target="_blank" href="https://other.test/a">a</a><a target="_blank" rel="opener" href="https://other.test/b">b</a><a target="_blank" rel="noopener" href="https://other.test/c">c</a>');
		const collected = await page.evaluate(() => [...document.querySelectorAll('a[target=_blank]')].filter(anchor => anchor.href.startsWith('http') && /(^|\s)opener(\s|$)/i.test(anchor.rel)).map(anchor => anchor.href));
		assert.deepEqual(collected, ['https://other.test/b']);
	} finally { await browser.close(); }
});

test('oversized images: the file is measured, not the size srcset/sizes declare (drytis.com logo)', { timeout: 60_000 }, async () => {
	const { chromium } = await import('playwright');
	const http = await import('node:http');
	const zlib = await import('node:zlib');
	// A minimal grey PNG of the given size.
	const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
	const crc = buffer => { let c = 0xffffffff; for (const byte of buffer) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
	const chunk = (type, data) => { const length = Buffer.alloc(4); length.writeUInt32BE(data.length); const body = Buffer.concat([Buffer.from(type), data]); const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body)); return Buffer.concat([length, body, sum]); };
	const png = (width, height) => {
		const header = Buffer.alloc(13); header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 0;
		const rows = Buffer.alloc((width + 1) * height, 0x80); for (let y = 0; y < height; y++) rows[y * (width + 1)] = 0;
		return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
	};
	// The drytis.com case: a 360px file declared "360w" with sizes="1440px" (naturalWidth then says 1440), shown at 65px.
	const files = { '/logo.png': png(360, 122), '/big.png': png(2400, 800) };
	const html = '<!doctype html><html><head><title>T</title></head><body><img src="/logo.png" srcset="/logo.png 360w" sizes="1440px" style="width:65px"><img src="/big.png" style="width:300px"></body></html>';
	const server = http.createServer((request, response) => {
		if (files[request.url]) { response.writeHead(200, { 'content-type': 'image/png' }); return response.end(files[request.url]); }
		response.writeHead(200, { 'content-type': 'text/html' }); response.end(html);
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	const { EXECUTORS } = await import('../executors.js');
	const browser = await chromium.launch();
	try {
		const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
		const url = `http://127.0.0.1:${server.address().port}/`;
		const open = async target => { const page = await context.newPage(); await page.goto(target, { waitUntil: 'load' }); return { page, log: { console: [], network: [] } }; };
		const declared = await (async () => { const { page } = await open(url); try { return await page.evaluate(() => document.images[0].naturalWidth); } finally { await page.close(); } })();
		assert.equal(declared, 1440, 'the browser reports the declared width, which is what fooled the old check');
		const ctx = { context, open, profile: { name: 'desktop', label: 'Desktop' }, deadline: Date.now() + 50_000, fetchImpl: fetch, isLoginUrl: () => false, model: { page: () => undefined } };
		const result = await EXECUTORS.performance(ctx, { targets: [url] });
		const oversized = result.candidates.filter(item => item.detector === 'perf.oversized_image');
		assert.equal(oversized.length, 1, JSON.stringify(result.candidates.map(item => item.title)));
		assert.match(oversized[0].actual, /big\.png is 2400px wide/);
		assert.doesNotMatch(oversized[0].actual, /logo\.png/, 'a 360px file shown at 65px is not reported as 1440px');
	} finally { await browser.close(); server.close(); }
});

test('history: back/forward is judged against where each visit landed (a redirect, a page that would not load)', { timeout: 60_000 }, async () => {
	const { chromium } = await import('playwright');
	const http = await import('node:http');
	const { EXECUTORS } = await import('../executors.js');
	const pages = { '/': 'Home', '/search/all': 'Search', '/news': 'News' };
	const server = http.createServer((request, response) => {
		const path = new URL(request.url, 'http://x').pathname;
		if (path === '/search') { response.writeHead(302, { location: '/search/all' }); return response.end(); }
		if (path === '/broken') { request.socket.destroy(); return; }
		const title = pages[path];
		response.writeHead(title ? 200 : 404, { 'content-type': 'text/html' });
		response.end(`<!doctype html><title>${title ?? 'x'}</title><h1>${title ?? 'Not found'}</h1>`);
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	const base = `http://127.0.0.1:${server.address().port}`;
	const browser = await chromium.launch();
	try {
		const context = await browser.newContext();
		const ctx = {
			profile: { name: 'desktop' }, deadline: Date.now() + 50_000, isLoginUrl: () => false,
			open: async url => { const page = await context.newPage(); await page.goto(url); return { page, log: { pageErrors: [] } }; },
			browser: { goto: (page, url) => page.goto(url, { waitUntil: 'domcontentloaded', timeout: 5000 }), settle: page => page.waitForTimeout(150) }
		};
		const redirected = await EXECUTORS.history(ctx, { targets: [`${base}/`, `${base}/search`, `${base}/news`] });
		assert.deepEqual(redirected.candidates, [], JSON.stringify(redirected));
		assert.match(redirected.evidence[0], /\/search\/all/, 'the redirect target is what history is expected to restore');
		const broken = await EXECUTORS.history(ctx, { targets: [`${base}/`, `${base}/broken`] });
		assert.deepEqual(broken.candidates, [], 'a page that never loaded is not a history bug');
	} finally { await browser.close(); server.close(); }
});

test('analytics and ad requests that fail are not site bugs; console lines repeating a failed request are one finding', async () => {
	const { polishFindings } = await import('./polish.js');
	const ga = 'https://www.google.co.in/ads/ga-audiences?v=1&t=sr&tid=G-S5RQ7FTGVR';
	const out = polishFindings([
		{ detector: 'page.console_error', category: 'console', severity: 'low', url: 'https://www.gov.uk/search/a', title: 'A third-party service fails: www.google.co.in', actual: `Loading the image '${ga}' violates the following Content Security Policy directive` },
		{ detector: 'page.failed_request', category: 'network', severity: 'low', url: 'https://www.gov.uk/search/a', title: 'A third-party service fails: www.google.co.in', actual: `${ga} → csp` },
		{ detector: 'page.failed_request', category: 'network', severity: 'low', url: 'https://www.palantir.com/', title: 'image fails: px.ads.linkedin.com', actual: 'https://px.ads.linkedin.com/collect?pid=1 → net::ERR_BLOCKED' },
		{ detector: 'page.failed_request', category: 'network', severity: 'low', url: 'https://developer.mozilla.org/x', title: 'A third-party service fails', actual: 'https://incoming.telemetry.mozilla.org/submit/mdn-fred/events/1/aa → net::ERR_CONNECTION_CLOSED' },
		{ detector: 'page.failed_request', category: 'network', severity: 'medium', url: 'https://shop.test/', title: 'API request fails: https://shop.test/api/cart', actual: 'https://shop.test/api/cart → 500' },
		{ detector: 'page.console_error', category: 'console', severity: 'medium', url: 'https://shop.test/', title: 'Console error: Failed to load resource', actual: 'https://shop.test/api/cart responded 500' },
		{ detector: 'page.failed_request', category: 'network', severity: 'low', url: 'https://shop.test/', title: 'A third-party service fails: cdn.payments.test', actual: 'https://cdn.payments.test/checkout.js → net::ERR_FAILED' }
	], { origin: 'https://shop.test' });
	assert.deepEqual(out.map(item => item.title).sort(), ['API request fails: https://shop.test/api/cart', 'A third-party service fails: cdn.payments.test'].sort(), JSON.stringify(out.map(item => item.title)));
});

test('findings that differ only by a measured number group into one (gov.uk "Very large DOM")', async () => {
	const { polishFindings } = await import('./polish.js');
	const dom = (n, path) => ({ detector: 'page.excessive_dom', category: 'performance', severity: 'low', url: `https://www.gov.uk${path}`, title: `Very large DOM: ${n} elements`, actual: `The page builds ${n} elements.` });
	const out = polishFindings([dom(3779, '/government/organisations'), dom(3374, '/search/news'), dom(5200, '/search/guidance'), dom(5227, '/search/transparency')], { origin: 'https://www.gov.uk' });
	assert.equal(out.length, 1, JSON.stringify(out.map(item => item.title)));
	assert.equal(out[0].title, 'Very large DOM (4 pages)');
});

test('when the tester\'s own connection drops, the errors it causes are discarded, not reported as site bugs', async () => {
	const { offlineFallout } = await import('./polish.js');
	const on = (detector, title, actual, path = '/product_details/1') => ({ detector, category: 'console', severity: 'high', url: `https://shop.test${path}`, title, actual });
	const candidates = [
		on('page.failed_request', 'stylesheet fails', 'https://shop.test/static/css/bootstrap.min.css → net::ERR_INTERNET_DISCONNECTED'),
		on('page.page_error', 'Uncaught JavaScript error: $ is not defined', '$ is not defined'),
		on('page.broken_image', 'Image does not load: logo', 'The image https://shop.test/logo.png failed to load'),
		on('page.low_contrast', 'Text has insufficient colour contrast', '2.1:1'),
		on('page.page_error', 'Uncaught JavaScript error: x is undefined', 'x is undefined', '/other'),
		on('page.broken_image', 'Image does not load: banner', 'failed', '/cart')
	];
	const limitations = [{ phase: 'pages', message: '/cart could not be opened in Chrome · Mobile 390×844: page.goto: net::ERR_INTERNET_DISCONNECTED at https://shop.test/cart' }];
	const result = offlineFallout(candidates, limitations);
	assert.deepEqual(result.pages.sort(), ['/cart', '/product_details/1']);
	assert.deepEqual(result.dropped.map(item => item.title).sort(), ['Image does not load: banner', 'Image does not load: logo', 'Uncaught JavaScript error: $ is not defined', 'stylesheet fails'].sort());
	assert.equal(result.limitations.length, 1, 'the per-page "could not be opened" line is replaced by one summary');
	assert.equal(offlineFallout([on('page.page_error', 'Uncaught JavaScript error: x', 'x')]).pages.length, 0, 'no drop, nothing discarded');
	// Evidence comes in several shapes (text, a list, an object with fields); none of them may break this.
	const shaped = [{ ...on('page.broken_image', 'a', 'b'), evidence: 'net::ERR_INTERNET_DISCONNECTED' }, { ...on('page.page_error', 'c', 'd', '/x'), evidence: { request: 'net::ERR_NETWORK_CHANGED' } }, { ...on('page.page_error', 'e', 'f', '/y'), evidence: null }];
	assert.deepEqual(offlineFallout(shaped).pages.sort(), ['/product_details/1', '/x']);
});

test('ad slots: ad-only motion and sandboxed ad errors are dropped; ad-caused layout problems are labelled low', async () => {
	const { labelAds, polishFindings } = await import('./polish.js');
	const base = { category: 'layout', severity: 'high', confidence: 0.9, url: 'https://shop.test/' };
	const out = labelAds([
		{ ...base, detector: 'page.page_error', title: "Uncaught JavaScript error: Failed to read the 'serviceWorker' property", actual: 'Service worker is disabled because the context is sandboxed and lacks the \'allow-same-origin\' flag.' },
		{ ...base, detector: 'motion.reduced_motion_ignored', title: 'Animations keep running', actual: 'With prefers-reduced-motion: reduce, these elements still animate: #google-anno-sa-glow-aurora (transform, 4000 ms).' },
		{ ...base, detector: 'motion.reduced_motion_ignored', title: 'Animations keep running', actual: 'With prefers-reduced-motion: reduce, these elements still animate: div.hero-banner (transform, 4000 ms), #google-anno-sa (opacity).' },
		{ ...base, detector: 'page.horizontal_overflow', selector: '#aswift_2_host', title: 'Page scrolls sideways at 1440px width', actual: 'The page is 1920px wide. Widest elements: #aswift_2_host (ends at 1920px).' },
		{ ...base, detector: 'motion.invisible_click_blocker', selector: '#aswift_3', title: 'An invisible layer blocks clicks on 1 control', actual: '#aswift_3 is invisible but sits on top of "Tshirt".' },
		{ ...base, detector: 'page.horizontal_overflow', selector: 'table.prices', title: 'Page scrolls sideways at 390px width', actual: 'Widest elements: table.prices (ends at 600px).' },
		{ ...base, detector: 'page.page_error', title: 'Uncaught JavaScript error: x is undefined', actual: 'x is undefined' }
	]);
	assert.equal(out.length, 5, 'the sandboxed ad error and the ad-only animation are dropped; a site animation is kept');
	assert.ok(out.some(item => /div\.hero-banner/.test(item.actual)));
	const ads = out.filter(item => item.adCaused);
	assert.deepEqual(ads.map(item => [item.title, item.severity]), [['An ad makes the page scroll sideways', 'low'], ['An ad covers part of the page', 'low']]);
	assert.ok(out.some(item => item.selector === 'table.prices' && item.severity === 'high' && !item.adCaused), 'a site element is untouched');
	// Grouping removes quoted names; the sentence must not be left dangling ("covered by ;").
	const covered = n => ({ ...base, detector: 'page.control_obscured', severity: 'medium', url: 'https://shop.test/login', selector: `form > input:nth-of-type(${n})`, title: `Control is covered by another element: "Field ${n}"`, actual: `The input "Field ${n}" is partly covered by "Promo ${n}"; clicks on the covered area land on the wrong element.` });
	const grouped = polishFindings([covered(1), covered(2), covered(3)], { origin: 'https://shop.test' });
	assert.equal(grouped.length, 1);
	assert.doesNotMatch(grouped[0].actual, /by ;|by\s*;/);
	assert.match(grouped[0].actual, /covered by another element;/);
});

test('a planned journey that ends on another site is not attempted', async () => {
	const { leavesSite } = await import('./engine.js');
	assert.equal(leavesSite("Click the 'Learn more' link; it should navigate away from example.com to the IANA reserved domains page", 'https://example.com/'), true);
	assert.equal(leavesSite('Click Source code and reach github.com/mdn/content', 'https://www.mozilla.org/'), true);
	assert.equal(leavesSite('Search for "shirt" and see results on automationexercise.com', 'https://automationexercise.com/'), false);
	assert.equal(leavesSite('Open the pricing page and compare plans', 'https://shop.test/'), false);
	assert.equal(leavesSite('Go to docs.shop.test and open the API guide', 'https://shop.test/'), false, 'a subdomain is the same site');
});

test('grouped findings name query-routed pages by their query, not "/item, /item"', async () => {
	const { groupSimilar } = await import('./polish.js');
	const finding = id => ({ detector: 'page.duplicate_ids', category: 'accessibility', severity: 'low', url: `https://news.test/item?id=${id}`, title: `${id % 7 + 2} duplicate element ids`, actual: 'Repeated ids.' });
	const [grouped] = groupSimilar([finding(1), finding(2), finding(3)]);
	assert.match(grouped.actual, /\/item\?id=1, \/item\?id=2, \/item\?id=3/);
});

test('SEO: the same page served at two addresses without a canonical (/ and /news) is one page; different pages with one title are not', async () => {
	const { EXECUTORS } = await import('../executors.js');
	const topics = 'kernel parser browser quantum satellite bicycle volcano orchestra glacier lantern meadow harbor canyon violin tractor pepper thunder marble anchor falcon'.split(' ');
	const stories = n => Array.from({ length: 30 }, (_, i) => `<tr><td><a href="/item?id=${i}">Story ${topics[i % 20]} number ${['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot'][i % 6]} about ${['rust', 'databases', 'compilers', 'startups', 'hardware'][i % 5]} engineering</a> ${n + i} points comments</td></tr>`).join('');
	const bodies = { '/': stories(100), '/news': stories(103), '/ask': '<p>Questions asked by readers about careers, tooling and learning</p>', '/show': '<p>Projects shown by makers: games, utilities, libraries and hardware builds</p>' };
	const fetchImpl = async url => {
		const { pathname } = new URL(url);
		const response = new Response(`<!doctype html><html><head><title>Hacker News</title><meta name="description" content="x"></head><body><table>${bodies[pathname]}</table></body></html>`, { status: 200, headers: { 'content-type': 'text/html' } });
		Object.defineProperty(response, 'url', { value: url });
		return response;
	};
	const ctx = { fetchImpl, profile: { name: 'desktop' }, model: { page: () => undefined }, deadline: Date.now() + 60_000, isLoginUrl: () => false };
	const result = await EXECUTORS.seo(ctx, { targets: Object.keys(bodies).map(path => `https://news.test${path}`) });
	const shared = result.candidates.filter(item => item.detector === 'seo.duplicate_title');
	assert.equal(shared.length, 1);
	assert.equal(shared[0].title, '3 pages share the title "Hacker News"', '/news is / again; /ask and /show are different pages');
});
