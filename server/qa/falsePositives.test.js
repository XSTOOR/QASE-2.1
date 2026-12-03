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

test('off-screen animations of transform/opacity are cheap and not reported; paint-heavy ones are', async () => {
	const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
	await page.setContent(`<style>@keyframes spin{to{transform:rotate(360deg)}} @keyframes glow{50%{box-shadow:0 0 20px red}}
		.a{animation:spin 1s infinite;width:20px;height:20px} .b{animation:glow 1s infinite;width:20px;height:20px}</style>
		<div style="height:3000px"></div><div class="a"></div>`);
	assert.ok(!(await testIdle(page, { url: 'https://site.test/', viewport: 'desktop', ms: 400 })).candidates.some(item => item.detector === 'page.offscreen_animation'));
	await page.setContent(`<style>@keyframes glow{50%{box-shadow:0 0 20px red}} .b{animation:glow 1s infinite;width:20px;height:20px}</style><div style="height:3000px"></div><div class="b"></div>`);
	assert.ok((await testIdle(page, { url: 'https://site.test/', viewport: 'desktop', ms: 400 })).candidates.some(item => item.detector === 'page.offscreen_animation'));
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

test('a long flat legal page is not an "excessive DOM"', async () => {
	assert.ok(!(await audit(`<main><h1>Terms</h1><div>${'<p>Clause text.</p>'.repeat(280)}</div></main>`)).includes('page.excessive_dom'));
});

test('text that is still fading in is not measured for contrast', async () => {
	const html = op => `<main><h1>Title</h1><div style="background:#f4f4f0;opacity:${op}"><span style="color:#80eaff">5 LAYERS · ENGINEER-REVIEWED</span></div></main>`;
	assert.ok(!(await audit(html(0.3))).includes('page.low_contrast'));
});
