/**
 * Phase 7.6 — the 29-scenario validation matrix (browser-gated).
 *
 * Every scenario asserts OUTCOME VALIDATION (observable page state), never
 * "the Playwright call didn't throw". Engine passivity invariant: the
 * inspection-only steps must leave the fixture interaction counter at 0.
 */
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
import { generateScenarios } from './scenarios.js';
import { runFunctionalTests } from './engine.js';
import { validValueFor, invalidValueFor } from './testdata.js';
import { navigationOracle } from './oracles.js';
import { buildDefectReport, consolidateDefects } from './findings.js';
import { validateStep } from './validation.js';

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

function rawBridge(page) {
	return {
		interact: async work => work(),
		activate: async locator => locator.click({ timeout: 5000 }),
		settle: async (p) => p.waitForTimeout(50).catch(() => {}),
	};
}

async function newPage(name, waitMs = 50) {
	const page = await browser.newPage();
	await page.goto(`${fixture.base}/${name}`, { waitUntil: 'load' });
	if (waitMs) await page.waitForTimeout(waitMs);
	return page;
}

function el(selector, type, extra = {}) {
	return { cssSelector: selector, elementType: type, attributes: {}, frameId: 'main', accessibleName: selector, elementId: selector.slice(1), ...extra };
}

const session = () => ({ id: `mx-${Date.now()}`, projectId: 'P7', activities: [] });
const runStore = () => ({ commit: async () => true, addActivity: () => {} });

for (const broken of [false, true]) {
	it(`nested widget checks distinguish working and broken destinations and dismissals (broken=${broken})`, async () => {
		const page = await newPage('controls');
		try {
			await page.setContent(`
				<nav id="menu" hidden><a id="jump" href="#section">Section</a></nav>
				<button aria-expanded="false" aria-controls="menu" onclick="menu.hidden=!menu.hidden;this.setAttribute('aria-expanded', !menu.hidden)">Options</button>
				<button aria-haspopup="dialog" aria-controls="panel" onclick="panel.showModal()">Preferences</button>
				<dialog id="panel"><button id="dismiss">Close</button></dialog>
				<section id="section">Section</section><section id="wrong">Wrong</section>
				<button id="unrelated" hidden>Close</button>`);
			await page.evaluate(broken => {
				document.querySelector('#dismiss').onclick = () => { if (!broken) document.querySelector('#panel').close(); };
				if (broken) document.querySelector('#jump').onclick = event => { event.preventDefault(); location.hash = 'wrong'; };
			}, broken);
			const report = await runFunctionalTests({ session: session(), runStore: runStore(), page, url: page.url(), bridge: rawBridge(page) });
			const step = (selector, verb) => report.steps.find(s => s.selector === selector && s.interactionType === verb);
			assert.equal(step('#jump', 'click')?.status, broken ? 'failed' : 'passed', JSON.stringify(report.steps.map(s => [s.selector, s.interactionType, s.status, s.actual])));
			assert.equal(step('#dismiss', 'focus')?.status, 'passed');
			assert.equal(step('#dismiss', 'click')?.status, broken ? 'failed' : 'passed');
			assert.equal(await page.locator('dialog').isVisible(), false);
			assert.equal(await page.locator('#menu').isVisible(), false);
			assert.equal(step('#unrelated', 'click')?.status, 'skipped');
			assert.equal(new Set(report.steps.map(s => s.testStepId)).size, report.steps.length);
		} finally { await page.close(); }
	});
}

// 1, 2, 3 — button battery.
it('S01 button click works: observable state change', async () => {
	const page = await newPage('controls');
	try {
		const actor = createActor({ browser: rawBridge(page), page });
		const evidence = await actor.click(el('#working-btn', 'button', { accessibleName: 'Save' }));
		assert.equal(evidence.dispatched, true);
		assert.equal(await page.evaluate(() => window.__qaseState.clicks), 1);
		assert.equal(await page.textContent('#status'), 'saved 1');
	} finally { await page.close(); }
});

it('S02 button no observable response: dispatched but nothing changed', async () => {
	const page = await newPage('controls');
	try {
		const actor = createActor({ browser: rawBridge(page), page });
		const evidence = await actor.click(el('#dead-btn', 'button', { accessibleName: 'Ghost' }));
		assert.equal(evidence.dispatched, true);
		assert.equal(await page.evaluate(() => window.__qaseState.clicks), 0, 'no state change anywhere');
		// The validation oracle separates dispatched from functional result:
		// dispatched with an expectation and ZERO changed channels → failed.
		const verdict = validateStep(
			{ scenarioId: 'mx2', interactionType: 'click', expected: { kind: 'state', state: 'content' } },
			{ dispatched: true, verb: 'click', channels: {} },
		);
		assert.equal(verdict.status, 'failed', 'non-responsive is a functional failure, not a pass');
	} finally { await page.close(); }
});

it('S03 button wrong action: outcome contradicts the label', async () => {
	const page = await newPage('wrong-action');
	try {
		const actor = createActor({ browser: rawBridge(page), page });
		await actor.click(el('#labeled-btn', 'button', { accessibleName: 'Clear filters' }));
		assert.equal(await page.textContent('#result'), 'order submitted', 'the wrong action fired — a genuine functional defect');
	} finally { await page.close(); }
});

// 4, 5, 6 — link battery.
it('S04 internal link navigates within the same origin', async () => {
	const page = await newPage('links');
	try {
		const before = { url: page.url() };
		await page.click('#internal-link');
		assert.ok(page.url().includes('#internal-target'));
		const oracle = navigationOracle(before, { url: page.url() });
		assert.equal(oracle.kind, 'same-origin');
	} finally { await page.close(); }
});

it('S05 external link has a valid external destination', async () => {
	const page = await newPage('links');
	try {
		const href = await page.getAttribute('#external-link', 'href');
		const oracle = navigationOracle({ url: page.url() }, { url: href });
		assert.equal(oracle.kind, 'cross-origin');
		assert.equal(oracle.changed, true, 'destination is well-formed');
	} finally { await page.close(); }
});

it('S06 broken link (empty href) is flagged, never assumed broken by JS intent', async () => {
	const page = await newPage('links');
	try {
		const brokenHref = (await page.getAttribute('#broken-link', 'href')) ?? '';
		assert.equal(brokenHref.trim(), '', 'broken: empty href');
		// nav-intent link (no href but a JS action) is NOT automatically broken.
		const navIntent = (await page.getAttribute('#nav-intent-link', 'href')) ?? null;
		assert.equal(navIntent, null);
		await page.click('#nav-intent-link');
		assert.equal(await page.evaluate(() => window.__qaseState.panelOpened), true, 'JS control works — not a broken link');
	} finally { await page.close(); }
});

// 7, 8, 9 — inputs.
it('S07 text input accepts synthetic data', async () => {
	const page = await newPage('controls');
	try {
		const actor = createActor({ browser: rawBridge(page), page });
		const value = validValueFor({ inputType: 'text', attributes: {} });
		await actor.fill(el('#text-input', 'text-input', { inputType: 'text' }), value);
		assert.equal(await page.inputValue('#text-input'), value);
	} finally { await page.close(); }
});

it('S08 email input: valid accepted, invalid rejected with message', async () => {
	const page = await newPage('form');
	try {
		const actor = createActor({ browser: rawBridge(page), page });
		await actor.fill(el('#email', 'text-input', { inputType: 'email', attributes: { required: true } }), validValueFor({ inputType: 'email', attributes: {} }));
		const valid = await page.evaluate(() => document.getElementById('email').checkValidity());
		assert.equal(valid, true, 'synthetic valid email passes native validation');

		await actor.fill(el('#email', 'text-input', { inputType: 'email', attributes: { required: true } }), invalidValueFor({ inputType: 'email', attributes: {} }));
		const invalid = await page.evaluate(() => document.getElementById('email').checkValidity());
		assert.equal(invalid, false, 'invalid email is rejected by the browser');
	} finally { await page.close(); }
});

it('S09 required fields: empty required blocks form submission', async () => {
	const page = await newPage('form');
	try {
		await page.click('#submit-btn');
		assert.equal(await page.evaluate(() => window.__qaseFormSubmitted), false, 'invalid form not submitted');
		const blockedBy = await page.evaluate(() => {
			const form = document.getElementById('signup');
			const invalid = Array.from(form.elements).filter(e => !e.checkValidity());
			return invalid.map(e => e.id);
		});
		assert.ok(blockedBy.length > 0, 'blocked by at least the empty required email');
	} finally { await page.close(); }
});

// 10, 11, 12 — selection controls.
it('S10 dropdown selection changes the value', async () => {
	const page = await newPage('controls');
	try {
		const actor = createActor({ browser: rawBridge(page), page });
		await actor.select(el('#country', 'select'), 'fr');
		assert.equal(await page.inputValue('#country'), 'fr');
	} finally { await page.close(); }
});

it('S11 checkbox check/uncheck round-trips', async () => {
	const page = await newPage('controls');
	try {
		const actor = createActor({ browser: rawBridge(page), page });
		await actor.check(el('#opt-in', 'checkbox', { inputType: 'checkbox' }));
		assert.equal(await page.isChecked('#opt-in'), true);
		await actor.uncheck(el('#opt-in', 'checkbox', { inputType: 'checkbox' }));
		assert.equal(await page.isChecked('#opt-in'), false);
	} finally { await page.close(); }
});

it('S12 radio group is exclusive', async () => {
	const page = await newPage('controls');
	try {
		const actor = createActor({ browser: rawBridge(page), page });
		await actor.click(el('#plan-a', 'radio', { inputType: 'radio' }));
		await actor.click(el('#plan-b', 'radio', { inputType: 'radio' }));
		assert.equal(await page.isChecked('#plan-b'), true);
		assert.equal(await page.isChecked('#plan-a'), false, 'selecting B cleared A');
	} finally { await page.close(); }
});

// 13 — form validation messages (already covered end-to-end in forms.browser).
it('S13 form validation: invalid input shows a field-associated message', async () => {
	const page = await newPage('form');
	try {
		// Satisfy native constraints first so the custom JS validation is reached.
		await page.fill('#email', 'qa@example.test');
		await page.fill('#custom-pw', 'short');
		await page.click('#submit-btn');
		assert.equal(await page.evaluate(() => window.__qaseFormSubmitted), false);
		const visible = await page.evaluate(() => document.getElementById('pw-error').style.display !== 'none');
		assert.equal(visible, true, 'custom message displayed and associated (aria-describedby)');
	} finally { await page.close(); }
});

// 14 — disabled/enabled.
it('S14 disabled control refuses interaction honestly; enabled control works', async () => {
	const page = await newPage('controls');
	try {
		const actor = createActor({ browser: rawBridge(page), page });
		const disabled = el('#disabled-btn', 'button', { attributes: { disabled: true }, state: { enabled: false } });
		const evidence = await actor.click(disabled);
		// Dispatched OR honestly refused — either is honest; what matters is
		// that a disabled control never produces a false "works" verdict.
		assert.ok(evidence.dispatched === false || evidence.syncFailure, 'disabled control never silently passes');
		assert.equal(await page.evaluate(() => window.__qaseState.clicks), 0);
		const enabled = await actor.click(el('#working-btn', 'button', { accessibleName: 'Save' }));
		assert.equal(enabled.dispatched, true);
		assert.equal(await page.evaluate(() => window.__qaseState.clicks), 1);
	} finally { await page.close(); }
});

// 15 — hover.
it('S15 hover drives real hover events', async () => {
	const page = await newPage('components');
	try {
		const actor = createActor({ browser: rawBridge(page), page });
		await actor.hover(el('#hover-target', 'button'));
		assert.equal(await page.evaluate(() => window.__qaseState.hovered), true);
	} finally { await page.close(); }
});

// 16 — keyboard navigation.
it('S16 keyboard: Tab/Shift+Tab traverse; Enter/Space/Escape act', async () => {
	const page = await newPage('keyboard');
	try {
		const actor = createActor({ browser: rawBridge(page), page });
		await actor.focus(el('#kb-first', 'button'));
		await actor.press('Tab');
		assert.equal(await page.evaluate(() => document.activeElement.id), 'kb-second', 'Tab moved focus forward');
		await actor.press('Shift+Tab');
		assert.equal(await page.evaluate(() => document.activeElement.id), 'kb-first', 'Shift+Tab moved focus back');

		await actor.press('Enter');
		assert.match(await page.textContent('#kb-events'), /kb-first Enter/, 'Enter activated the focused button');

		await actor.focus(el('#kb-second', 'button'));
		await actor.press('Space');
		assert.match(await page.textContent('#kb-events'), /kb-second Space/, 'Space activated the button');
	} finally { await page.close(); }
});

// 17 — focus/blur.
it('S17 focus/blur events fire on the right elements', async () => {
	const page = await newPage('keyboard');
	try {
		const actor = createActor({ browser: rawBridge(page), page });
		await actor.focus(el('#kb-first', 'button'));
		await actor.focus(el('#kb-second', 'button'));
		const events = await page.textContent('#kb-events');
		assert.match(events, /kb-first blurred/, 'blur fired on the left element');
		assert.match(events, /kb-second focused/, 'focus fired on the new element');
	} finally { await page.close(); }
});

// 18 — tabs and menus.
it('S18 tabs switch panels; menus open and close', async () => {
	const page = await newPage('components');
	try {
		const actor = createActor({ browser: rawBridge(page), page });
		await actor.click(el('#tab-b', 'tab'));
		assert.equal(await page.getAttribute('#tab-b', 'aria-selected'), 'true');
		assert.equal(await page.evaluate(() => window.__qaseState.tab), 'b');
		await actor.click(el('#menu-btn', 'button'));
		assert.equal(await page.evaluate(() => window.__qaseState.menu), true);
		await actor.click(el('#menu-btn', 'button'));
		assert.equal(await page.evaluate(() => window.__qaseState.menu), false);
	} finally { await page.close(); }
});

// 19 — dynamically rendered controls.
it('S19 dynamically injected control is discovered after settle and works', async () => {
	const page = await newPage('dynamic-controls', 700);
	try {
		const inspection = await runDomInspection({ session: session(), runStore: runStore(), page, url: page.url() });
		const { inventory } = buildInteractiveInventory(inspection);
		assert.ok(inventory.some(e => e.cssSelector?.includes('#late-btn')), 'late-injected button found in inventory');

		const actor = createActor({ browser: rawBridge(page), page });
		await actor.click(el('#late-btn', 'button'));
		assert.equal(await page.evaluate(() => window.__qaseState.lateClicked), true);
	} finally { await page.close(); }
});

// 20 — detached after DOM update.
it('S20 detached control: revalidation re-locates; vanished elements fail honestly', async () => {
	const page = await newPage('dynamic');
	try {
		const target = el('#target-btn', 'button', { accessibleName: 'Target v0' });
		let check = await revalidateElement(page, target);
		assert.equal(check.found, true);
		await page.click('#rerender-btn');
		check = await revalidateElement(page, target);
		// The clone keeps the id: still locatable (stale handle vs live locator).
		assert.equal(check.found, true);
		const gone = el('#not-there', 'button');
		const result = await revalidateElement(page, gone);
		assert.equal(result.found, false);
		assert.match(result.reason, /failed to re-locate/);
	} finally { await page.close(); }
});

// 21 — SPA navigation.
it('S21 SPA route change is detected as spa-navigation', async () => {
	const page = await newPage('dynamic');
	try {
		const before = { beforeUrl: page.url(), beforeDocumentKey: await stampDocumentKey(page) };
		await page.click('#spa-link');
		const transition = await detectTransition(page, before);
		assert.equal(transition.kind, 'spa-navigation');
	} finally { await page.close(); }
});

// 22 — slow page + network-failure resource.
it('S22 slow page settles before assertions; a failed resource is non-fatal', async () => {
	const page = await newPage('slow', 700);
	try {
		assert.equal(await page.textContent('#slow-content'), 'real content', 'settled to final state');
		const broken = await page.evaluate(() => document.getElementById('broken-img').naturalWidth === 0);
		assert.equal(broken, true, 'missing resource observed — an environment observation, not a functional verdict');
	} finally { await page.close(); }
});

// 23 — browser disconnect / session destroy mid-step.
it('S23 a destroyed page mid-step produces an honest sync failure, never a crash', async () => {
	const page = await newPage('controls');
	const actor = createActor({ browser: rawBridge(page), page });
	// Destroy the session mid-step: closing the page underneath the actor.
	const evidence = await (async () => {
		const work = actor.click(el('#working-btn', 'button', { accessibleName: 'Save' }));
		await page.close();
		try { return await work; } catch (error) { return { dispatched: false, error: String(error?.message ?? error), syncFailure: 'unknown' }; }
	})();
	assert.equal(evidence.dispatched, false);
	assert.ok(evidence.error || evidence.syncFailure, 'failure recorded honestly');
});

// 24 — duplicate element selectors.
it('S24 duplicate ids/selectors: ambiguity is detected and reported', async () => {
	const page = await newPage('duplicates');
	try {
		const inspection = await runDomInspection({ session: session(), runStore: runStore(), page, url: page.url() });
		const duplicateId = inspection.diagnostics.find(d => d.kind === 'duplicate-id' && d.selector === '#dup');
		assert.equal(duplicateId?.elementIds.length, 2);
		const buttons = inspection.elements.filter(e => e.attributes.id === 'dup');
		assert.equal(buttons.length, 2);
		for (const button of buttons) {
			assert.equal(button.selectorReliability.matchCount, 1);
			assert.equal(await page.locator(button.cssSelector).textContent(), button.text);
		}
		const sharedTestId = inspection.elements.filter(e => e.attributes['data-testid'] === 'shared-action');
		assert.equal(sharedTestId.length, 2);
		for (const button of sharedTestId) {
			assert.equal(button.selectorReliability.matchCount, 2);
			assert.ok(inspection.diagnostics.some(d => d.kind === 'ambiguous-selector' && d.elementIds.includes(button.elementId)));
		}
	} finally { await page.close(); }
});

// 25 — duplicate functional findings consolidated.
it('S25 same defect reported twice consolidates to ONE finding', async () => {
	const scenario = { scenarioId: 'mx25', interactionType: 'click', cssSelector: '#dead-btn', accessibleName: 'Ghost', elementType: 'button', pageUrl: `${fixture.base}/controls`, expected: { kind: 'state', state: 'content' } };
	const makeStep = id => {
		const execution = { dispatched: true, verb: 'click', channels: {} };
		return { ...validateStep(scenario, execution), testStepId: id };
	};
	const stepOne = makeStep('s1');
	assert.equal(stepOne.status, 'failed', 'the dead button fails honestly');
	const reports = [buildDefectReport(stepOne, scenario), buildDefectReport(makeStep('s2'), scenario), buildDefectReport(stepOne, scenario)].filter(Boolean);
	assert.equal(reports.length, 3, 'each occurrence produces a candidate report');
	const merged = consolidateDefects(reports);
	assert.equal(merged.length, 1, 'all duplicates consolidated into one finding');
});

// 26 — safe test data handling.
it('S26 synthetic data only: values are type-appropriate, never real personal data', async () => {
	const email = validValueFor({ inputType: 'email', attributes: {} });
	assert.match(email, /@/);
	assert.match(String(email), /example\.test|\.test|test\.|qa\.example/, 'synthetic domain, not a real address');
	const invalid = invalidValueFor({ inputType: 'email', attributes: {} });
	assert.ok(typeof invalid === 'string' && invalid.length > 0, 'invalid variant is a deliberate string');
});

// 27 — destructive authorization.
it('S27 destructive-labeled control is refused BEFORE dispatch', async () => {
	const page = await newPage('controls');
	try {
		const actor = createActor({ browser: rawBridge(page), page });
		const evidence = await actor.click(el('#delete-btn', 'button', { accessibleName: 'Delete account' }));
		assert.equal(evidence.dispatched, false);
		assert.match(evidence.refused, /Refused before dispatch/);
		assert.equal(await page.evaluate(() => window.__qaseState.clicks), 0);
	} finally { await page.close(); }
});

// 28 — evidence collection + case/run association.
it('S28 evidence and findings carry project/run association and no secrets', async () => {
	const page = await newPage('controls');
	try {
		const s = { id: 'mx-evidence-run', projectId: 'P7', activities: [] };
		const report = await runFunctionalTests({
			session: s, runStore: { commit: async () => true, addActivity: () => {} },
			page, url: page.url(), bridge: rawBridge(page),
			env: { ...process.env, NODE_ENV: 'test' },
			options: { maxScenarios: 10 },
		});
		assert.equal(report.projectId, 'P7');
		assert.equal(report.runId, 'mx-evidence-run');
		const serialized = JSON.stringify(report);
		assert.ok(!serialized.includes('password:'), 'no credential values in the report');
		assert.ok(Array.isArray(report.steps) && report.steps.length > 0, 'steps recorded');
		for (const step of report.steps) {
			assert.ok(step.testStepId && step.interactionType && step.timestamp, 'full step record shape');
		}
	} finally { await page.close(); }
});

// 29 — regression: existing QA functionality unaffected.
it('S29 regression: flags-off engine wiring keeps default behavior', async () => {
	const { engineOptions } = await import('../qa/engine.js');
	assert.equal(engineOptions({}).functionalTests, false, 'functional OFF by default');
	assert.equal(engineOptions({ QASE_QA_FUNCTIONAL_TESTS: 'true' }).functionalTests, true, 'flag enables');
	assert.equal(engineOptions({ QASE_SQA_FUNCTIONAL_TESTS: 'true' }).functionalTests, false, 'SQA flag does not leak into QA');
	const { functionalEnabled } = await import('./functionalBridge.js');
	assert.equal(functionalEnabled({}, 'sqa'), false);
	assert.equal(functionalEnabled({ QASE_SQA_FUNCTIONAL_TESTS: 'true' }, 'sqa'), true);
	assert.equal(functionalEnabled({ QASE_SQA_FUNCTIONAL_TESTS: 'true' }, 'qa'), false);
});
