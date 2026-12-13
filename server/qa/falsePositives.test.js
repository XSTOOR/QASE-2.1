/**
 * Regression tests for false findings seen on a real run (drytis.com, Dec 2026):
 * a current date called "in the future", decorative animations, spaced footer
 * links called too small, hash-route links called broken, a muted hero video
 * called uncaptioned, a long legal page called an excessive DOM, faded text
 * measured mid-reveal, and a scrollbar shift reported on a phone.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { withToday, todayIso } from './models.js';
import { auditPage } from './detectors/page.js';
import { testIdle } from './detectors/dom.js';
import { testInteractions } from './detectors/interactions.js';
import { EXECUTORS } from './executors.js';

let browser;
test.before(async () => { browser = await chromium.launch(); });
test.after(async () => { await browser?.close(); });

async function audit(html, { touch = false, width = 1280 } = {}) {
	const page = await browser.newPage({ viewport: { width, height: 800 }, hasTouch: touch });
	await page.setContent(html);
	const { candidates } = await auditPage(page, { url: 'https://site.test/', viewport: touch ? 'mobile' : 'desktop', touch, save: async () => undefined, maxScreens: 1 });
	await page.close();
	return candidates.map(item => item.detector);
}

test('every model call is told today\'s date, so this year\'s dates are not "in the future"', () => {
	const at = Date.parse('2026-12-04T10:00:00Z');
	const [system] = withToday([{ role: 'system', content: 'You review pages.' }, { role: 'user', content: 'x' }], at);
	assert.match(system.content, /^Today's date is 2026-12-04/);
	assert.match(system.content, /You review pages\.$/);
	assert.deepEqual(withToday([{ role: 'user', content: 'x' }], at), [{ role: 'user', content: 'x' }], 'a call with no instructions (the vision self-check) is left alone');
	assert.equal(withToday(withToday([{ role: 'system', content: 'a' }], at), at)[0].content.match(/Today's date/g).length, 1, 'added once');
	assert.equal(todayIso(at), '2026-12-04');
});

test('a visible destination heading is content, a hidden heading cannot rescue a blank page', async () => {
	const blank = detectors => detectors.some(id => id.endsWith('blank_page'));
	assert.equal(blank(await audit('<h1>About us</h1>')), false);
	assert.equal(blank(await audit('<h1 hidden>About us</h1>')), true);
});

test('paint-heavy off-screen animations are warnings, compositor animations stay quiet', async () => {
	const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
	await page.setContent(`<style>@keyframes spin{to{transform:rotate(360deg)}} @keyframes glow{50%{box-shadow:0 0 20px red}}
		.a{animation:spin 1s infinite;width:20px;height:20px} .b{animation:glow 1s infinite;width:20px;height:20px}</style>
		<div style="height:3000px"></div><div class="a"></div>`);
	assert.deepEqual((await testIdle(page, { url: 'https://site.test/', viewport: 'desktop', ms: 400 })).warnings, []);
	await page.setContent(`<style>@keyframes glow{50%{box-shadow:0 0 20px red}} .b{animation:glow 1s infinite;width:20px;height:20px}</style><div style="height:3000px"></div><div class="b"></div>`);
	const result = await testIdle(page, { url: 'https://site.test/', viewport: 'desktop', ms: 400 });
	assert.deepEqual(result.candidates, []);
	assert.match(result.warnings.join(' '), /Warning:.*glow \(boxShadow\)/);
	await page.close();
});

test('small links spaced 29px apart pass WCAG 2.5.8; links packed 16px apart do not', async () => {
	const links = gap => `<footer>${Array.from({ length: 4 }, (_, i) => `<a href="/p${i}" style="display:block;height:19px;line-height:19px;margin-bottom:${gap}px;width:200px">Link ${i}</a>`).join('')}</footer>`;
	assert.ok(!(await audit(links(10), { touch: true, width: 390 })).includes('page.small_touch_targets'));
	assert.ok((await audit(`<footer>${Array.from({ length: 4 }, (_, i) => `<a href="/p${i}" style="display:inline-block;width:14px;height:14px;margin-right:2px">${i}</a>`).join('')}</footer>`, { touch: true, width: 390 })).includes('page.small_touch_targets'));
});

test('hash-route links ("#essay/slug") are not broken in-page links; a missing #section is', async () => {
	const body = target => `<main><h1>Blog</h1><p>${'Text '.repeat(60)}</p><a href="#${target}">Read the essay</a></main>`;
	assert.ok(!(await audit(body('essay/there-is-no-such-thing'))).includes('page.broken_anchor'));
	assert.ok((await audit(body('pricing-table'))).includes('page.broken_anchor'));
});

test('a tall button underneath a fixed header is not a neighbour of its 22px-high link', async () => {
	const html = '<button style="position:absolute;top:0;left:0;width:380px;height:50px">Buy</button><header style="position:fixed;inset:0 0 auto;height:50px;background:white"><a href="/" style="display:block;width:360px;height:22px">Home</a></header>';
	assert.ok(!(await audit(html, { touch: true, width: 820 })).includes('page.small_touch_targets'));
});

test('a six-second progress bar on a responsive control is harmless, a delayed panel reveal is detected', async () => {
	for (const delayed of [false, true]) {
		const page = await browser.newPage();
		try {
			const html = `<style>@keyframes fill {to{transform:scaleX(1)}} @keyframes reveal {0%,95%{opacity:0}100%{opacity:1}}
			#meter{display:block;height:2px}.active #meter{animation:fill 6s linear both}
			${delayed ? '#panel:not([hidden]){animation:reveal 1.45s linear both}' : ''}</style>
			<button aria-controls="panel" onclick="document.body.classList.add('active');document.querySelector('#panel').hidden=false">Show details<span id="meter"></span></button>
			<section hidden id="panel">Account details</section>`;
			const reload = () => page.setContent(html);
			await reload();
			const result = await testInteractions(page, { url: 'https://site.test/', viewport: 'desktop', browser: { interact: callback => callback() }, reload, save: async () => undefined, loaders: false, limit: 1 });
			assert.equal(result.tested, 1);
			assert.equal(result.candidates.some(candidate => candidate.detector === 'motion.slow_animation'), delayed);
		} finally { await page.close(); }
	}
});

test('SEO checks the observed WWW alias and distinguishes a missing declared map from a missing default', async () => {
	const origin = 'https://www.site.test', canonical = 'https://site.test';
	for (const [declares, status, issue] of [[true, 200, false], [true, 404, true], [false, 404, false]]) {
		const requests = [];
		const mapPath = declares ? '/index-map.xml' : '/sitemap.xml';
		const result = await EXECUTORS.seo({ origin, observedEntryUrl: canonical + '/', browser: { inScope: url => new URL(url).origin === canonical },
			profile: { name: 'desktop' }, fetchImpl: async url => {
				requests.push(url);
				if (url.endsWith('/robots.txt')) return new Response(declares ? 'Sitemap: ' + canonical + mapPath : '');
				return new Response('', { status });
			} }, { targets: [] });
		assert.deepEqual(requests, [canonical + '/robots.txt', canonical + mapPath]);
		assert.equal(result.candidates.some(c => c.detector === 'seo.sitemap_missing'), issue);
	}
});

test('a long flat legal page is not an "excessive DOM"', async () => {
	assert.ok(!(await audit(`<main><h1>Terms</h1><div>${'<p>Clause text.</p>'.repeat(280)}</div></main>`)).includes('page.excessive_dom'));
});

test('text that is still fading in is not measured for contrast', async () => {
	const html = op => `<main><h1>Title</h1><div style="background:#f4f4f0;opacity:${op}"><span style="color:#80eaff">5 LAYERS · ENGINEER-REVIEWED</span></div></main>`;
	assert.ok(!(await audit(html(0.3))).includes('page.low_contrast'));
});
