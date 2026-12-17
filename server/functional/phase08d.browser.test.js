/**
 * Phase 08 D (#22637) — real-Chromium regression tests for the
 * authorization surface and evidence upgrades:
 *   1. External links are NEVER dispatched — the scenario is reported
 *      blocked with the policy reason (static validation only).
 *   2. Internal links still dispatch and navigate.
 *   3. Authorization object flows through runFunctionalTests without
 *      breaking the cycle (authorization is honored for destructive-label
 *      refusal which is already covered by S27; here we verify the
 *      parameter contract).
 *   4. Reproduction steps for a failed step include the element reference.
 */
'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium } from 'playwright';

import { fixtures } from './fixtures.js';
import { runFunctionalTests } from './engine.js';
import { buildDefectReport } from './findings.js';

const RUN_BROWSER_TESTS = process.env.QASE_RUN_BROWSER_TESTS === '1';
const it = RUN_BROWSER_TESTS ? test : test.skip;

let fixture;
let browser;

test.before(async () => {
	if (!RUN_BROWSER_TESTS) return;
	const server = http.createServer((req, res) => {
		const key = (req.url || '/').slice(1).split('?')[0];
		res.writeHead(200, { 'content-type': 'text/html' });
		res.end(fixtures[key] ?? fixtures.links);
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
		settle: async p => p.waitForTimeout(100).catch(() => {}),
	};
}

function policySession() {
	return { id: `phase08d-${Date.now()}`, projectId: 'p1', mode: 'qa', targetUrl: 'about:blank' };
}

async function newPage(name, waitMs = 50) {
	const page = await browser.newPage();
	await page.goto(`${fixture.base}/${name}`, { waitUntil: 'load' });
	await page.waitForTimeout(waitMs);
	return page;
}

it('1. external link is blocked by policy — reported, never dispatched', async () => {
	const page = await newPage('links');
	const report = await runFunctionalTests({
		session: policySession(),
		runStore: null,
		page,
		url: page.url(),
		bridge: rawBridge(page),
		env: { ...process.env, QASE_QA_DOM_INSPECTION: 'true' },
		options: { maxScenarios: 100 },
		authorization: {},
	});
	const externalSteps = report.steps.filter(s => s.interactionType === 'blocked-external-navigation');
	assert.ok(externalSteps.length >= 1, `expected a blocked-external-navigation step (interactions seen: ${[...new Set(report.steps.map(s => s.interactionType))].join(', ')})`);
	for (const step of externalSteps) {
		assert.equal(step.observation?.dispatched, false, 'the external link must never be dispatched');
		assert.match(String(step.errorDetails), /navigation authorization policy/, 'the blocked reason must be recorded');
	}
	// The page URL never left the fixture origin.
	assert.match(page.url(), /127\.0\.0\.1/, 'the page must still be on the fixture origin');
	await page.close();
});

it('2. internal link still dispatches and navigates', async () => {
	const page = await newPage('links');
	const report = await runFunctionalTests({
		session: policySession(),
		runStore: null,
		page,
		url: page.url(),
		bridge: rawBridge(page),
		env: { ...process.env, QASE_QA_DOM_INSPECTION: 'true' },
		options: { maxScenarios: 100 },
		authorization: {},
	});
	const internalSteps = report.steps.filter(s => /internal-link/i.test(String(s.elementId)) || (s.interactionType === 'click' && s.observation?.channels?.navigation?.changed));
	assert.ok(internalSteps.length >= 1, 'the internal link must be dispatched (hash navigation counts)');
	await page.close();
});

it('3. reproduction steps include the element reference', () => {
	const step = {
		status: 'failed', interactionType: 'click', pageUrl: 'https://app.test/x', actual: 'dispatched; no observable change (non-responsive)',
		elementId: 'e12', observation: { dispatched: true, observableChanged: false, changedChannels: [], channels: {} },
		expected: { kind: 'state', state: 'enabled' },
	};
	const candidate = buildDefectReport(step, { cssSelector: '#save-btn', elementId: 'e12', accessibleName: 'Save' });
	assert.ok(candidate, 'a verified defect must produce a candidate');
	assert.ok(candidate.steps.some(s => /Element reference: e12/.test(s)), 'the element reference must be in the reproduction steps');
	assert.ok(candidate.steps.some(s => /#save-btn/.test(s)), 'the selector must be in the reproduction steps');
});
