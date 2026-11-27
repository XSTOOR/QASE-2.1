'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium } from 'playwright';

import { fixtures } from './fixtures.js';
import { createActor } from './actions.js';
import { withSync } from './sync.js';
import { revalidateElement, detectTransition, stampDocumentKey } from './revalidation.js';
import { runDomInspection } from '../dom/engine.js';
import { buildInteractiveInventory } from './inventory.js';

const RUN_BROWSER_TESTS = process.env.QASE_RUN_BROWSER_TESTS === '1';
const it = RUN_BROWSER_TESTS ? test : test.skip;

let fixture;
let browser;

test.before(async () => {
	if (!RUN_BROWSER_TESTS) return;
	const server = http.createServer((req, res) => {
		const key = (req.url || '/').slice(1).split('?')[0];
		res.writeHead(200, { 'content-type': 'text/html' });
		res.end(fixtures[key] ?? fixtures.controls);
	});
	fixture = await new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` })));
	process.env.QASE_BROWSER_ALLOWED_PRIVATE_HOSTS = (process.env.QASE_BROWSER_ALLOWED_PRIVATE_HOSTS ?? '') + ',127.0.0.1';
	browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
});

test.after(async () => {
	if (browser) await browser.close();
	if (fixture) await new Promise(r => fixture.server.close(r));
});

/** A thin bridge over raw Playwright exposing only the primitives the actor uses. */
function rawBridge(page) {
	return {
		interact: async work => work(),
		activate: async locator => locator.click({ timeout: 5000 }),
		settle: async (p) => p.waitForTimeout(50).catch(() => {}),
	};
}

async function newPage(name) {
	const page = await browser.newPage();
	await page.goto(`${fixture.base}/${name}`, { waitUntil: 'load' });
	return page;
}

it('working click produces an observable state change; dead button does not', async () => {
	const page = await newPage('controls');
	try {
		const actor = createActor({ browser: rawBridge(page), page });
		const working = await actor.click({ elementId: 'w', elementType: 'button', accessibleName: 'Save', cssSelector: '#working-btn', attributes: { id: 'working-btn' }, frameId: 'main' });
		assert.equal(working.dispatched, true);
		assert.equal(await page.evaluate(() => window.__qaseState.clicks), 1, 'click dispatched and landed');
		assert.equal(await page.textContent('#status'), 'saved 1', 'observable state change recorded');

		const dead = await actor.click({ elementId: 'd', elementType: 'button', accessibleName: 'Ghost', cssSelector: '#dead-btn', attributes: { id: 'dead-btn' }, frameId: 'main' });
		assert.equal(dead.dispatched, true);
		assert.equal(await page.evaluate(() => window.__qaseState.clicks), 1, 'dead button: dispatched but NO state change — the oracle sees the difference');
	} finally { await page.close(); }
});

it('destructive label is refused BEFORE any dispatch', async () => {
	const page = await newPage('controls');
	try {
		const actor = createActor({ browser: rawBridge(page), page });
		const evidence = await actor.click({ elementId: 'x', elementType: 'button', accessibleName: 'Delete account', cssSelector: '#delete-btn', attributes: { id: 'delete-btn' }, frameId: 'main' });
		assert.equal(evidence.dispatched, false);
		assert.match(evidence.refused, /Refused before dispatch/);
		assert.equal(await page.evaluate(() => window.__qaseState.clicks), 0);
	} finally { await page.close(); }
});

it('fill works on text/email/number/search/textarea; password value never observable in evidence', async () => {
	const page = await newPage('controls');
	try {
		const actor = createActor({ browser: rawBridge(page), page });
		await actor.fill({ elementId: 't', elementType: 'text-input', cssSelector: '#text-input', attributes: {}, frameId: 'main', inputType: 'text' }, 'John Tester');
		assert.equal(await page.inputValue('#text-input'), 'John Tester');
		await actor.fill({ elementId: 'e', elementType: 'text-input', cssSelector: '#email-input', attributes: {}, frameId: 'main', inputType: 'email' }, 'john@example.test');
		await actor.fill({ elementId: 'n', elementType: 'text-input', cssSelector: '#number-input', attributes: {}, frameId: 'main', inputType: 'number' }, '5');
		assert.equal(await page.inputValue('#number-input'), '5');
		await actor.fill({ elementId: 's', elementType: 'search-field', cssSelector: '#search-input', attributes: {}, frameId: 'main', inputType: 'search' }, 'widgets');
		await actor.fill({ elementId: 'a', elementType: 'textarea', cssSelector: '#notes', attributes: {}, frameId: 'main' }, 'note text');
		const pw = await actor.fill({ elementId: 'p', elementType: 'password-input', cssSelector: '#pw-input', attributes: {}, frameId: 'main', inputType: 'password' }, 'never-log-me');
		assert.equal(pw.detail.valueRecorded, false);
		assert.ok(!JSON.stringify(pw).includes('never-log-me'));
	} finally { await page.close(); }
});

it('type + Enter submits via keyboard; select/check/uncheck/radio verbs change state', async () => {
	const page = await newPage('controls');
	try {
		const actor = createActor({ browser: rawBridge(page), page });
		await actor.type({ elementId: 't', elementType: 'text-input', cssSelector: '#text-input', attributes: {}, frameId: 'main' }, 'typed', { then: 'Enter' });
		assert.equal(await page.inputValue('#text-input'), 'typed');

		await actor.select({ elementId: 'c', elementType: 'select', cssSelector: '#country', attributes: {}, frameId: 'main' }, 'fr');
		assert.equal(await page.inputValue('#country'), 'fr');

		await actor.check({ elementId: 'o', elementType: 'checkbox', cssSelector: '#opt-in', attributes: {}, frameId: 'main', inputType: 'checkbox' });
		assert.equal(await page.isChecked('#opt-in'), true);
		await actor.uncheck({ elementId: 'o', elementType: 'checkbox', cssSelector: '#opt-in', attributes: {}, frameId: 'main', inputType: 'checkbox' });
		assert.equal(await page.isChecked('#opt-in'), false);

		await actor.click({ elementId: 'pa', elementType: 'radio', cssSelector: '#plan-a', attributes: {}, frameId: 'main', inputType: 'radio' });
		assert.equal(await page.isChecked('#plan-a'), true);
		await actor.click({ elementId: 'pb', elementType: 'radio', cssSelector: '#plan-b', attributes: {}, frameId: 'main', inputType: 'radio' });
		assert.equal(await page.isChecked('#plan-b'), true);
		assert.equal(await page.isChecked('#plan-a'), false, 'radio group is exclusive');
	} finally { await page.close(); }
});

it('tabs, menu and modal open/close through real verbs; hover/focus drive real focus', async () => {
	const page = await newPage('components');
	try {
		const actor = createActor({ browser: rawBridge(page), page });
		const el = (selector, type, extra = {}) => ({ cssSelector: selector, elementType: type, attributes: {}, frameId: 'main', accessibleName: selector, ...extra });

		await actor.click(el('#tab-b', 'tab'));
		assert.equal(await page.getAttribute('#tab-b', 'aria-selected'), 'true', 'tab switch is observable');
		assert.equal(await page.evaluate(() => window.__qaseState.tab), 'b');

		await actor.click(el('#menu-btn', 'button'));
		assert.equal(await page.evaluate(() => window.__qaseState.menu), true, 'menu opens');
		await actor.click(el('#menu-btn', 'button'));
		assert.equal(await page.evaluate(() => window.__qaseState.menu), false, 'menu closes');

		await actor.click(el('#open-modal', 'button'));
		assert.equal(await page.evaluate(() => window.__qaseState.modal), true, 'modal opens');
		await actor.escape();
		// This fixture only closes via its button; the modal stays (Escape
		// behavior is page-specific). Close it explicitly.
		await actor.click(el('#close-modal', 'button'));
		assert.equal(await page.evaluate(() => window.__qaseState.modal), false, 'modal closes via control');

		await actor.hover(el('#hover-target', 'button'));
		assert.equal(await page.evaluate(() => window.__qaseState.hovered), true, 'hover observed');
		await actor.focus(el('#hover-target', 'button'));
		assert.equal(await page.evaluate(() => document.activeElement.id), 'hover-target', 'real focus');

		await actor.press('Tab');
		assert.notEqual(await page.evaluate(() => document.activeElement.id), 'hover-target', 'Tab moves focus on');
		await actor.press('Shift+Tab');
		assert.equal(await page.evaluate(() => document.activeElement.id), 'hover-target', 'Shift+Tab returns focus');
	} finally { await page.close(); }
});

it('stale locator: revalidation re-locates after a re-render, and honestly fails for vanished elements', async () => {
	const page = await newPage('dynamic');
	try {
		await stampDocumentKey(page);
		const before = { beforeUrl: page.url(), beforeDocumentKey: await stampDocumentKey(page) };

		const original = { elementId: 't0', elementType: 'button', accessibleName: 'Target v0', cssSelector: '#target-btn', attributes: { id: 'target-btn' }, frameId: 'main' };
		// The clone keeps the same id: the CSS selector still matches (the
		// element node itself is replaced — a detached handle, live locator ok).
		let check = await revalidateElement(page, original);
		assert.equal(check.found, true, 'original locatable');
		await page.click('#rerender-btn');
		check = await revalidateElement(page, original);
		assert.equal(check.found, true, 'id selector re-locates the replaced node');

		const gone = { elementId: 'g', elementType: 'button', accessibleName: 'Nope', cssSelector: '#not-there', attributes: {}, frameId: 'main' };
		const result = await revalidateElement(page, gone);
		assert.equal(result.found, false);
		assert.match(result.reason, /failed to re-locate/);

		const transition = await detectTransition(page, before);
		assert.equal(transition.kind, 'none', 'no navigation happened');
	} finally { await page.close(); }
});

it('SPA navigation is detected as spa-navigation, not a document navigation', async () => {
	const page = await newPage('dynamic');
	try {
		const key = await stampDocumentKey(page);
		const before = { beforeUrl: page.url(), beforeDocumentKey: key };
		await page.click('#spa-link');
		const transition = await detectTransition(page, before);
		assert.equal(transition.kind, 'spa-navigation');
		assert.equal(await page.evaluate(() => window.__qaseState.spaRouted), true);
		// And a real reload is a document navigation.
		await page.reload({ waitUntil: 'load' });
		const afterReload = await detectTransition(page, before);
		assert.equal(afterReload.kind, 'document-navigation');
	} finally { await page.close(); }
});

it('withSync retries a transient failure once after revalidation, never on noRetry', async () => {
	const page = await newPage('controls');
	try {
		const actor = createActor({ browser: rawBridge(page), page });
		const element = { elementId: 'w', elementType: 'button', accessibleName: 'Save', cssSelector: '#working-btn', attributes: { id: 'working-btn' }, frameId: 'main' };
		let attempts = 0;
		const evidence = await withSync(async () => {
			attempts++;
			if (attempts === 1) {
				return { dispatched: false, verb: 'click', elementId: 'w', label: 'Save', before: null, after: null, refused: null, error: 'timeout', syncFailure: 'timeout', detail: {} };
			}
			return actor.click(element);
		}, { revalidate: () => revalidateElement(page, element) });
		assert.equal(attempts, 2, 'retried exactly once');
		assert.equal(evidence.dispatched, true);
		assert.equal(await page.evaluate(() => window.__qaseState.clicks), 1);

		// noRetry: a submit-class failure is never re-dispatched.
		let submitAttempts = 0;
		const noRetryEvidence = await withSync(async () => {
			submitAttempts++;
			return { dispatched: false, verb: 'click', elementId: 's', label: 'Submit', before: null, after: null, refused: null, error: 'timeout', syncFailure: 'timeout', detail: {} };
		}, { noRetry: true, revalidate: () => revalidateElement(page, element) });
		assert.equal(submitAttempts, 1);
		assert.match(noRetryEvidence.detail.reason, /not retried/);
	} finally { await page.close(); }
});

it('actor verbs drive a real Phase 3 inventory (end-to-end chain)', async () => {
	const page = await newPage('controls');
	try {
		const session = { id: `act-${Date.now()}`, projectId: 'P7', activities: [] };
		const inspection = await runDomInspection({ session, runStore: { commit: async () => true, addActivity: () => {} }, page, url: page.url() });
		const { inventory } = buildInteractiveInventory(inspection);
		const byId = id => inventory.find(e => e.cssSelector?.includes(`#${id}`));
		const save = byId('working-btn');
		assert.ok(save, 'working button found via the real chain');

		const actor = createActor({ browser: rawBridge(page), page });
		const evidence = await actor.click(save);
		assert.equal(evidence.dispatched, true);
		assert.equal(await page.evaluate(() => window.__qaseState.clicks), 1, 'descriptor-driven click lands');
	} finally { await page.close(); }
});
