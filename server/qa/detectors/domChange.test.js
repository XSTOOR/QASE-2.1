import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { snapshotPage, diffSnapshots, openChangeCandidates, closeChangeCandidates } from './domChange.js';

let browser;
test.before(async () => { browser = await chromium.launch(); });
test.after(async () => { await browser?.close(); });

const content = Array.from({ length: 12 }, (_, i) => `<h2>Section ${i}</h2><p>Paragraph ${i} text</p>`).join('');
const base = { url: 'https://app.test/', viewport: 'desktop', selector: '#open', steps: [] };

async function open(html) {
	const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
	await page.setContent(html);
	return page;
}

test('an overlay that shifts the page underneath is reported; one that keeps it still is not', async () => {
	const page = await open(`<button id="open">Menu</button><main>${content}</main><nav id="menu" style="display:none;position:fixed;top:0;right:0;width:200px;background:#fff">Links</nav>
		<script>document.getElementById('open').onclick = () => { menu.style.display = 'block'; document.body.style.paddingLeft = '17px'; };</script>`);
	const before = await snapshotPage(page, { exclude: ['#open'] });
	await page.click('#open');
	const during = await snapshotPage(page, { exclude: ['#open', '#menu'] });
	const [finding] = openChangeCandidates(diffSnapshots(before, during), { overlay: true, trigger: 'Menu', base });
	assert.equal(finding.detector, 'dom.page_shift_on_open');
	assert.match(finding.actual, /17px sideways/);
	await page.close();

	const still = await open(`<button id="open">Menu</button><main>${content}</main><nav id="menu" style="display:none;position:fixed;top:0;right:0">Links</nav>
		<script>document.getElementById('open').onclick = () => { menu.style.display = 'block'; };</script>`);
	const b2 = await snapshotPage(still, { exclude: ['#open'] });
	await still.click('#open');
	assert.equal(openChangeCandidates(diffSnapshots(b2, await snapshotPage(still, { exclude: ['#open', '#menu'] })), { overlay: true, trigger: 'Menu', base }).length, 0);
	await still.close();
});

test('an accordion pushing content down is expected; one that removes other content is not', async () => {
	const page = await open(`<button id="open">FAQ</button><div id="panel" style="display:none;height:300px">Answer</div><main>${content}</main>
		<script>document.getElementById('open').onclick = () => { panel.style.display = 'block'; };</script>`);
	const before = await snapshotPage(page, { exclude: ['#open'] });
	await page.click('#open');
	assert.equal(openChangeCandidates(diffSnapshots(before, await snapshotPage(page, { exclude: ['#open', '#panel'] })), { overlay: false, trigger: 'FAQ', base }).length, 0);
	await page.close();

	const wipes = await open(`<button id="open">FAQ</button><div id="panel" style="display:none">Answer</div><main id="m">${content}</main>
		<script>document.getElementById('open').onclick = () => { panel.style.display = 'block'; m.innerHTML = '<p>Loading</p>'; };</script>`);
	const b2 = await snapshotPage(wipes, { exclude: ['#open'] });
	await wipes.click('#open');
	const [finding] = openChangeCandidates(diffSnapshots(b2, await snapshotPage(wipes, { exclude: ['#open', '#panel'] })), { overlay: false, trigger: 'FAQ', base });
	assert.equal(finding.detector, 'dom.content_lost_on_open');
	assert.equal(openChangeCandidates(diffSnapshots(b2, await snapshotPage(wipes, { exclude: ['#open', '#panel'] })), { overlay: true, modal: true, trigger: 'FAQ', base }).length, 0, 'a modal may hide the page');
	await wipes.close();
});

test('closing must restore scroll position and typed values', async () => {
	const page = await open(`<input id="name" value=""><button id="open">Menu</button><main>${content}${content}${content}</main><nav id="menu" style="display:none;position:fixed;top:0">Links</nav>
		<script>open.onclick = () => { menu.style.display = 'block'; };
		document.addEventListener('keydown', e => { if (e.key === 'Escape') { menu.style.display = 'none'; window.scrollTo(0, 0); document.getElementById('name').value = ''; } });</script>`);
	await page.fill('#name', 'QASE test');
	await page.evaluate(() => window.scrollTo(0, 600));
	const before = await snapshotPage(page, { exclude: ['#open'] });
	await page.evaluate(() => document.getElementById('open').click());
	await page.keyboard.press('Escape');
	const [finding] = closeChangeCandidates(diffSnapshots(before, await snapshotPage(page, { exclude: ['#open'] })), { trigger: 'Menu', base });
	assert.equal(finding.detector, 'dom.state_lost_after_close');
	assert.match(finding.actual, /scrolled up by 600px/);
	assert.match(finding.actual, /form field\(s\) lost their value/);
	assert.equal(finding.severity, 'medium');
	await page.close();
});
