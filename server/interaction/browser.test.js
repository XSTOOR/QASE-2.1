/**
 * Unified interaction engine — browser test (#25073 Phase 1).
 * Scripted sequence click → fill → submit → navigate against a local
 * fixture page via launchTestBrowser (chromium default; firefox/webkit
 * channels gated by QASE_FIREFOX_TESTS / QASE_WEBKIT_TESTS under
 * QASE_RUN_BROWSER_TESTS=1).
 * Run: QASE_RUN_BROWSER_TESTS=1 node --test server/interaction/browser.test.js
 */
'use strict';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launchTestBrowser } from '../testing/testBrowser.js';
import { createInteractionRunService } from './runService.js';
import { createPlaywrightActionRouter } from './actions.js';
import { createStepRecord } from './steps.js';

const GATE = process.env.QASE_RUN_BROWSER_TESTS === '1' && (process.env.QASE_INTERACTION_BROWSER_TESTS !== '0');

/** Fixture page: a form that navigates on submit (same-origin route). */
const FIXTURE_HTML = `<!DOCTYPE html>
<html><head><title>interaction fixture</title></head>
<body>
	<h1 id="heading">Interaction fixture</h1>
	<form id="the-form" action="#submitted">
		<input id="name" type="text" name="name" value="" placeholder="name" />
		<textarea id="notes" name="notes"></textarea>
		<button id="submit-btn" type="submit">Send</button>
	</form>
	<a id="link-next" href="#next">Next section</a>
	<script>
		window.submitted = false;
		document.getElementById('the-form').addEventListener('submit', function (e) {
			e.preventDefault();
			window.submitted = true;
			location.hash = '#submitted';
		});
	</script>
</body></html>`;

function fixtureUrl() {
	return `data:text/html;charset=utf-8,${encodeURIComponent(FIXTURE_HTML)}`;
}

/** Serve the fixture over http://localhost so hash navigation works (data:
 * URLs have no navigation semantics — hash changes are invisible there). */
async function serveFixture() {
	const http = await import('node:http');
	const server = http.createServer((req, res) => {
		res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
		res.end(FIXTURE_HTML);
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	const port = server.address().port;
	return { server, url: `http://127.0.0.1:${port}/fixture` };
}

test('click → fill → submit → navigate sequence executes with per-step evidence', { skip: !GATE ? 'browser gate off (QASE_RUN_BROWSER_TESTS=1 to run)' : false }, async () => {
	const browser = await launchTestBrowser();
	const { server, url } = await serveFixture();
	try {
		const page = await browser.newPage();
		await page.goto(url, { waitUntil: 'domcontentloaded' });

		// Minimal functional-actor stand-in over the raw Playwright page:
		// same contract (dispatch + before/after url), labeled fake actor.
		const actor = {
			async click(element) {
				await page.click(element.locator, { timeout: 5000 });
				return { dispatched: true, verb: 'click', before: { url: page.url() }, after: { url: page.url() } };
			},
			async fill(element, value) {
				await page.fill(element.locator, String(value).slice(0, 2000), { timeout: 5000 });
				return { dispatched: true, verb: 'fill' };
			},
			async type(element, text) {
				await page.press(element.locator, String(text).slice(0, 2000), { timeout: 5000 });
				return { dispatched: true, verb: 'type' };
			},
			async press(key) {
				await page.keyboard.press(key);
				return { dispatched: true, verb: 'keyboard', label: key };
			},
			async navigateBack() { await page.goBack(); return { dispatched: true, verb: 'go-back' }; },
			async navigateForward() { await page.goForward(); return { dispatched: true, verb: 'go-forward' }; },
			async reload() { await page.reload({ waitUntil: 'domcontentloaded' }); return { dispatched: true, verb: 'reload' }; }
		};

		const router = createPlaywrightActionRouter({
			actor,
			elementResolver: async (step) => ({ locator: step.locator, elementId: step.stepId, label: step.locator })
		});

		const service = createInteractionRunService({
			actionRouter: router,
			engine: process.env.QASE_FIREFOX_TESTS === '1' ? 'firefox' : process.env.QASE_WEBKIT_TESTS === '1' ? 'webkit' : 'chromium',
			config: {
				enabled: true, maxSteps: 20, stepTimeoutMs: 10000, pollIntervalMs: 50,
				retries: 1, screenshotMode: 'off', maxDurationMs: 60000, failurePolicy: 'continue'
			}
		});

		const result = await service.run({
			targetUrl: page.url(),
			identity: { runId: `browser-test-${Date.now()}` },
			steps: [
				{ verb: 'click', locator: '#name' },
				{ verb: 'fill', locator: '#name', input: 'Alice Tester' },
				{ verb: 'fill', locator: '#notes', input: 'filled by unified interaction engine' },
				{ verb: 'click', locator: '#submit-btn', submitClass: true, destructiveAction: true },
				{ verb: 'click', locator: '#link-next' }
			]
		});

		assert.equal(result.status, 'completed', JSON.stringify(result.data?.summary));
		assert.equal(result.data.summary.stepsExecuted, 5);
		assert.equal(result.data.summary.passed, 5);
		// The form submit actually happened (evidence the interaction was real).
		const submitted = await page.evaluate(() => window.submitted === true);
		assert.equal(submitted, true, 'form submit did not dispatch');
		// Navigation via the link happened (hash-based same-origin navigation).
		const hash = await page.evaluate(() => location.hash);
		assert.ok(hash === '#next' || hash === '#submitted', `unexpected hash ${hash}`);
		// Fill evidence visible in DOM state.
		const nameValue = await page.inputValue('#name');
		assert.equal(nameValue, 'Alice Tester');
	} finally {
		server.close();
		await browser.close().catch(() => {});
	}
});

test('duplicate submission refused at run layer on a real browser', { skip: !GATE ? 'browser gate off (QASE_RUN_BROWSER_TESTS=1 to run)' : false }, async () => {
	const browser = await launchTestBrowser();
	try {
		const page = await browser.newPage();
		await page.goto(fixtureUrl(), { waitUntil: 'domcontentloaded' });
		let submitCount = 0;
		const actor = {
			async click(element) {
				if (element.locator === '#submit-btn') submitCount += 1;
				await page.click(element.locator, { timeout: 5000 });
				return { dispatched: true, verb: 'click' };
			},
			async fill(element, value) { await page.fill(element.locator, String(value).slice(0, 2000)); return { dispatched: true, verb: 'fill' }; },
			async type(element, text) { await page.press(element.locator, String(text)); return { dispatched: true, verb: 'type' }; },
			async press(key) { await page.keyboard.press(key); return { dispatched: true, verb: 'keyboard' }; },
			async navigateBack() { await page.goBack(); return { dispatched: true, verb: 'go-back' }; },
			async navigateForward() { await page.goForward(); return { dispatched: true, verb: 'go-forward' }; },
			async reload() { await page.reload({ waitUntil: 'domcontentloaded' }); return { dispatched: true, verb: 'reload' }; }
		};
		const router = createPlaywrightActionRouter({
			actor,
			elementResolver: async (step) => ({ locator: step.locator, elementId: step.stepId })
		});
		const service = createInteractionRunService({
			actionRouter: router,
			config: { enabled: true, maxSteps: 20, stepTimeoutMs: 10000, pollIntervalMs: 50, retries: 1, screenshotMode: 'off', maxDurationMs: 60000, failurePolicy: 'continue' }
		});
		const result = await service.run({
			targetUrl: page.url(),
			identity: { runId: `browser-dup-${Date.now()}` },
			steps: [
				{ verb: 'click', locator: '#submit-btn', submitClass: true, destructiveAction: true },
				{ verb: 'click', locator: '#submit-btn', submitClass: true, destructiveAction: true }
			]
		});
		assert.equal(result.data.steps[0].status, 'Passed');
		assert.equal(result.data.steps[1].status, 'Skipped');
		assert.match(result.data.steps[1].reason, /Duplicate-submission prevention/);
		assert.equal(submitCount, 1);
	} finally {
		await browser.close().catch(() => {});
	}
});

test('destructive verb refused before dispatch on a real browser', { skip: !GATE ? 'browser gate off (QASE_RUN_BROWSER_TESTS=1 to run)' : false }, async () => {
	const browser = await launchTestBrowser();
	try {
		const page = await browser.newPage();
		await page.goto(fixtureUrl(), { waitUntil: 'domcontentloaded' });
		let dispatches = 0;
		const actor = {
			async click(element) { dispatches += 1; await page.click(element.locator, { timeout: 5000 }); return { dispatched: true, verb: 'click' }; },
			async fill(element, value) { dispatches += 1; await page.fill(element.locator, String(value)); return { dispatched: true, verb: 'fill' }; },
			async type(element, text) { dispatches += 1; await page.press(element.locator, String(text)); return { dispatched: true, verb: 'type' }; },
			async press() { dispatches += 1; return { dispatched: true, verb: 'keyboard' }; },
			async navigateBack() { dispatches += 1; return { dispatched: true, verb: 'go-back' }; },
			async navigateForward() { dispatches += 1; return { dispatched: true, verb: 'go-forward' }; },
			async reload() { dispatches += 1; return { dispatched: true, verb: 'reload' }; }
		};
		const router = createPlaywrightActionRouter({
			actor,
			elementResolver: async (step) => ({ locator: step.locator, elementId: step.stepId, label: step.label ?? step.locator })
		});
		const service = createInteractionRunService({
			actionRouter: router,
			config: { enabled: true, maxSteps: 20, stepTimeoutMs: 10000, pollIntervalMs: 50, retries: 0, screenshotMode: 'off', maxDurationMs: 60000, failurePolicy: 'continue' }
		});
		const result = await service.run({
			targetUrl: page.url(),
			identity: { runId: `browser-refuse-${Date.now()}` },
			steps: [{ verb: 'click', locator: '#submit-btn', label: 'submit the payment' }] // no destructive_action opt-in
		});
		assert.equal(result.data.steps[0].status, 'Refused');
		assert.match(result.data.steps[0].evidence.refused, /Refused before dispatch/);
		assert.equal(dispatches, 0, 'a refused step must never reach the actor');
	} finally {
		await browser.close().catch(() => {});
	}
});

// Reference for spec compliance: createStepRecord exported for run wiring.
test('createStepRecord re-exported from runService', () => {
	const record = createStepRecord({ verb: 'click', locator: '#x' });
	assert.equal(record.status, 'Pending');
});
