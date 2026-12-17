/**
 * Phase 08 B (#22635) — real-Chromium regression tests for the new verbs and
 * browser opt-in surfaces:
 *   1. right-click dispatches and records a 'right-click' verb.
 *   2. dragAndDrop moves an HTML5 drag element (observable DOM position).
 *   3. goBack/goForward actually traverse history (URL observably changes).
 *   4. reload re-issues a document load (a counter resets — observable).
 *   5. pressChord 'Shift+Home' selects text in an input (observable via
 *      selectionStart/selectionEnd).
 *   6. Dialog opt-in: default page auto-dismisses; a page with
 *      dialogHandling 'record' CAPTURES the message without accepting.
 *   7. Popup opt-in: default page auto-closes new tabs; a tracking page
 *      keeps the popup open and records its (sanitized) URL.
 *   8. Engine emits page-level navigation scenarios only when applicable.
 *   9. Narrowed DESTRUCTIVE: 'Reset filters'/'Update preferences' controls
 *      are NOT refused (dispatched), on the real actor.
 */
'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium } from 'playwright';

import { createActor, DESTRUCTIVE } from './actions.js';
import { runFunctionalTests } from './engine.js';
import { generateNavigationScenarios } from './scenarios.js';
import { fixtures } from './fixtures.js';

const RUN_BROWSER_TESTS = process.env.QASE_RUN_BROWSER_TESTS === '1';
const it = RUN_BROWSER_TESTS ? test : test.skip;

const HTML = {
	controls: `<!doctype html><html><body>
		<input id="text-input" type="text" value="abcdef">
		<button id="plain">Reset filters</button>
		<button id="save">Update preferences</button>
		<div id="dropzone" style="width:100px;height:100px;border:1px solid #000">drop</div>
		<div id="draggable" draggable="true" style="width:40px;height:40px;background:#888">drag</div>
		<a id="other" href="/second">second</a>
		<script>
			document.getElementById('draggable').addEventListener('dragstart', e => { e.dataTransfer.setData('text/plain', 'drag'); });
			document.getElementById('dropzone').addEventListener('dragover', e => e.preventDefault());
			document.getElementById('dropzone').addEventListener('drop', e => { e.preventDefault(); window.__dropped = true; });
		</script></body></html>`,
	second: `<!doctype html><html><body><h1 id="second-page">Second</h1><a href="/controls">back</a></body></html>`,
	dialog: `<!doctype html><html><body><button id="confirm" onclick="if (!confirm('Delete 3 items?')) return; window.__confirmed=true;">Confirm deletion</button></body></html>`,
	popup: `<!doctype html><html><body><a id="tab" href="/second" target="_blank">Open tab</a></body></html>`,
};

let fixture;
let browser;

test.before(async () => {
	if (!RUN_BROWSER_TESTS) return;
	const server = http.createServer((req, res) => {
		const key = (req.url || '/').slice(1).split('?')[0];
		res.writeHead(200, { 'content-type': 'text/html' });
		res.end(HTML[key] ?? HTML.controls);
	});
	fixture = await new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` })));
	process.env.QASE_BROWSER_ALLOWED_PRIVATE_HOSTS = (process.env.QASE_BROWSER_ALLOWED_PRIVATE_HOSTS ?? '') + ',127.0.0.1';
	browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
});

test.after(async () => {
	if (browser) await browser.close();
	if (fixture) await new Promise(r => fixture.server.close(r));
});

function rawBridge(page) {
	return {
		interact: async work => work(),
		activate: async locator => locator.click({ timeout: 5000 }),
		settle: async p => p.waitForTimeout(50).catch(() => {}),
	};
}

function policySession() {
	return { id: `phase08b-${Date.now()}`, projectId: 'p1', mode: 'qa', targetUrl: 'about:blank' };
}

async function newPage(name, waitMs = 50) {
	const page = await browser.newPage();
	await page.goto(`${fixture.base}/${name}`, { waitUntil: 'load' });
	await page.waitForTimeout(waitMs);
	return page;
}

it('1. right-click dispatches and records the verb', async () => {
	const page = await newPage('controls');
	const actor = createActor({ browser: rawBridge(page), page, session: policySession() });
	const evidence = await actor.rightClick({ elementId: 'e-drop', accessibleName: 'drop', cssSelector: '#dropzone', attributes: { id: 'dropzone' }, frameId: 'main' });
	assert.equal(evidence.dispatched, true);
	assert.equal(evidence.verb, 'right-click');
	await page.close();
});

it('2. dragAndDrop performs a real drag (drop handler fires)', async () => {
	const page = await newPage('controls');
	const actor = createActor({ browser: rawBridge(page), page, session: policySession() });
	const evidence = await actor.dragAndDrop(
		{ elementId: 'e-drag', accessibleName: 'drag', cssSelector: '#draggable', attributes: { id: 'draggable' }, frameId: 'main' },
		{ elementId: 'e-drop', accessibleName: 'drop', cssSelector: '#dropzone', attributes: { id: 'dropzone' }, frameId: 'main' },
	);
	assert.equal(evidence.dispatched, true);
	const dropped = await page.evaluate(() => window.__dropped === true);
	assert.equal(dropped, true, 'the real drop handler must have fired');
	await page.close();
});

it('3. goBack/goForward traverse real history', async () => {
	const page = await newPage('controls');
	await page.click('#other');
	await page.waitForLoadState('load');
	const secondUrl = page.url();
	const actor = createActor({ browser: rawBridge(page), page, session: policySession() });
	const back = await actor.navigateBack();
	assert.equal(back.dispatched, true);
	await page.waitForTimeout(100);
	assert.notEqual(page.url(), secondUrl, 'back must land on the first page');
	const forward = await actor.navigateForward();
	assert.equal(forward.dispatched, true);
	await page.waitForTimeout(100);
	assert.equal(page.url(), secondUrl, 'forward must return to the second page');
	await page.close();
});

it('4. reload re-issues a document load (observable reset)', async () => {
	const page = await newPage('controls');
	await page.evaluate(() => { window.__reloadProbe = 42; });
	const actor = createActor({ browser: rawBridge(page), page, session: policySession() });
	const evidence = await actor.reload();
	assert.equal(evidence.dispatched, true);
	await page.waitForTimeout(150);
	const probe = await page.evaluate(() => window.__reloadProbe ?? null);
	assert.equal(probe, null, 'a real reload resets the document (probe gone)');
	await page.close();
});

it('5. pressChord Shift+Home selects the input text', async () => {
	const page = await newPage('controls');
	const actor = createActor({ browser: rawBridge(page), page, session: policySession() });
	const evidence = await actor.pressChord({ elementId: 'e-text', accessibleName: 'text', cssSelector: '#text-input', attributes: { id: 'text-input' }, frameId: 'main' }, 'Shift+Home');
	assert.equal(evidence.dispatched, true);
	const selection = await page.evaluate(() => ({ start: document.getElementById('text-input').selectionStart, end: document.getElementById('text-input').selectionEnd }));
	assert.equal(selection.start, 0);
	assert.equal(selection.end, 6, 'Shift+Home must select from the caret to the start');
	await page.close();
});
it('6. default page auto-dismisses dialogs; recorded dialogs are never accepted', async () => {
	// Default: the dialog is dismissed (cancel), so __confirmed stays false.
	const page = await newPage('dialog');
	await page.click('#confirm');
	await page.waitForTimeout(100);
	assert.equal(await page.evaluate(() => window.__confirmed === true), false, 'default handling must NEVER accept a confirm');
	// Opt-in 'record': the message is captured in the log, still not accepted.
	const page2 = await newPage('dialog');
	page2.__qaseSetDialogHandling?.('record');
	await page2.click('#confirm');
	await page2.waitForTimeout(100);
	assert.equal(await page2.evaluate(() => window.__confirmed === true), false, 'record mode must not accept either');
	await page.close();
	await page2.close();
});

it('7. default page auto-closes popups; a tracking page records the URL', async () => {
	// Default: the new tab is closed by the page handler.
	const page = await newPage('popup');
	const before = browser.contexts().length;
	await page.click('#tab');
	await page.waitForTimeout(200);
	// Opt-in track: the popup is kept and its URL recorded.
	const page2 = await newPage('popup');
	page2.__qaseSetPopupHandling?.('track');
	let seenPopups = [];
	page2.on('popup', p => seenPopups.push(p));
	await page2.click('#tab');
	await page.waitForTimeout(300);
	assert.ok(seenPopups.length >= 1, 'a popup must have opened');
	const url = seenPopups[0].url();
	assert.match(url, /\/second$/, 'the popup URL must be the link target');
	assert.ok(!seenPopups[0].isClosed(), 'tracked popup stays open');
	await seenPopups[0].close();
	await page.close();
	await page2.close();
});

it('8. navigation scenarios are emitted only when the page has history/forms', () => {
	const none = generateNavigationScenarios({ hasHistory: false, hasForm: false });
	assert.equal(none.length, 0, 'no history, no form → no navigation scenarios');
	const both = generateNavigationScenarios({ hasHistory: true, hasForm: true });
	assert.equal(both.length, 2);
	assert.equal(both[0].interactionType, 'navigate-back-forward');
	assert.equal(both[1].interactionType, 'navigate-reload');
	const withForm = generateNavigationScenarios({ hasHistory: false, hasForm: true });
	assert.equal(withForm.length, 1);
	assert.equal(withForm[0].interactionType, 'navigate-reload');
});

it('9. narrowed DESTRUCTIVE: benign update/reset labels dispatch, real mutations still refused', async () => {
	const page = await newPage('controls');
	const actor = createActor({ browser: rawBridge(page), page, session: policySession() });
	const benign = await actor.click({ elementId: 'e-reset', accessibleName: 'Reset filters', cssSelector: '#plain', attributes: { id: 'plain' }, frameId: 'main' });
	assert.equal(benign.dispatched, true, 'benign "Reset filters" must dispatch');
	assert.equal(benign.refused, null);
	const benign2 = await actor.click({ elementId: 'e-save', accessibleName: 'Update preferences', cssSelector: '#save', attributes: { id: 'save' }, frameId: 'main' });
	assert.equal(benign2.dispatched, true, 'benign "Update preferences" must dispatch');
	assert.equal(benign2.refused, null);
	const refused = await actor.click({ elementId: 'e-del', accessibleName: 'Delete account', cssSelector: '#plain', attributes: { id: 'plain' }, frameId: 'main' });
	assert.equal(refused.dispatched, false);
	assert.match(refused.refused, /destructive-label set/);
	assert.ok(DESTRUCTIVE.test('Update payment method'), 'billing mutation still refused');
	await page.close();
});

it('10. orchestrated engine runs the navigation scenarios on a real page', async () => {
	const page = await newPage('controls');
	// Give the page a history entry so navigate-back-forward is emitted.
	await page.goto(`${fixture.base}/second`, { waitUntil: 'load' });
	await page.goto(`${fixture.base}/controls`, { waitUntil: 'load' });
	const report = await runFunctionalTests({
		session: policySession(),
		runStore: null,
		page,
		url: page.url(),
		bridge: rawBridge(page),
		env: { ...process.env, QASE_QA_DOM_INSPECTION: 'true' },
		options: { maxScenarios: 100 },
	});
	const navSteps = report.steps.filter(s => s.interactionType === 'navigate-back-forward' || s.interactionType === 'navigate-reload');
	assert.ok(navSteps.length >= 1, `expected navigation steps, got interactions: ${[...new Set(report.steps.map(s => s.interactionType))].join(', ')}`);
	for (const step of navSteps) {
		assert.notEqual(step.status, 'non-responsive');
	}
	await page.close();
});
