import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { testForms } from './detectors/forms.js';
import { clearBlockingDialogs } from './overlays.js';
import { scopedAdapters, scopedOutcome } from './scopedTools.js';

let browser;
test.before(async () => { browser = await chromium.launch(); });
test.after(async () => { await browser?.close(); });

async function fixture(t, body) {
	const page = await browser.newPage();
	t.after(() => page.close());
	await page.setContent('<!doctype html><script>window.events=[]</script>' + body);
	return page;
}

test('dismiss the top two safe modal layers and leave unrelated notices alone', async t => {
	const page = await fixture(t, `
		<div role="status"><button onclick="events.push('notice')">Close</button></div>
		<dialog id="first"><button onclick="events.push(1); first.close()">Not now</button></dialog>
		<dialog id="second"><button onclick="events.push(2); second.close()">Skip tour</button></dialog>
		<script>first.showModal(); second.showModal()</script>`);
	assert.equal(await clearBlockingDialogs(page), undefined);
	assert.deepEqual(await page.evaluate(() => window.events), [2, 1]);
});

test('do not accept consent, submit an associated form, choose Continue or retry a stuck button', async t => {
	const page = await fixture(t, `
		<form id="outside" onsubmit="event.preventDefault();events.push('submit')"></form>
		<dialog><button class="close" aria-label="Close">Accept all</button>
		<button form="outside">Close</button><button>Continue</button></dialog>
		<script>document.querySelector('dialog').showModal();document.onclick=e=>events.push(e.target.textContent)</script>`);
	assert.match(await clearBlockingDialogs(page), /dialog covers/);
	assert.deepEqual(await page.evaluate(() => window.events), []);
	await page.locator('dialog').evaluate(el => el.innerHTML = '<button>Dismiss</button>');
	assert.match(await clearBlockingDialogs(page), /dialog covers/);
	assert.deepEqual(await page.evaluate(() => window.events), ['Dismiss']);
});

test('a dialog appearing on input stops the malformed submit and correction', async t => {
	const body = `<dialog><p>Which workspace?</p><button onclick="events.push('unsafe')">Continue</button></dialog>
		<form><input required type="email" oninvalid="events.push('empty')"
		oninput="events.push('input');document.querySelector('dialog').showModal()"><button>Save</button></form>`;
	const page = await fixture(t, body);
	const result = await testForms(page, {
		url: page.url(), viewport: 'desktop', browser: { interact: work => work() }, blocked: () => 0,
		reload: () => page.setContent(body),
		guard: async () => {
			const blocked = await clearBlockingDialogs(page);
			if (blocked) return { tested: 0, blocked };
		}
	});
	assert.match(result.blocked, /dialog covers/);
	assert.equal(result.tested, 0);
	assert.deepEqual(result.candidates, []);
	assert.deepEqual(await page.evaluate(() => window.events), ['empty', 'input']);
});

for (const stuck of [false, true]) test('scoped email validation observes recovery, persistent error = ' + stuck, async t => {
	const page = await fixture(t, `<form onsubmit="event.preventDefault();events.push('submit')">
		<input type="email" required oninvalid="events.push('empty')" oninput="events.push(this.validity.valid?'valid':'invalid')"
		${stuck ? 'onblur="this.setAttribute(\'aria-invalid\',\'true\')"' : ''}><button>Save</button></form>`);
	const tools = scopedAdapters({ browser: { interact: work => work() }, save: async () => 'proof' });
	const selection = { tool: 'forms', section: 'main', runId: 'run', checkId: 'check', sourceUrl: page.url() };
	const result = await tools.forms.execute(selection, { page, signal: AbortSignal.timeout(5000) });
	const outcome = scopedOutcome({ selection, status: 'dispatched', result }, {}, { viewport: page.viewportSize() }, 'chromium', assert.fail, {});
	assert.equal(outcome.tested, stuck ? 0 : 1);
	assert.match(outcome.evidence.join(' '), stuck ? /Could not verify/ : /cleared the field error/);
	assert.deepEqual(await page.evaluate(() => window.events), ['empty', 'invalid', 'valid']);
});
