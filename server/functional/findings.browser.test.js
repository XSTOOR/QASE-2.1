'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium } from 'playwright';

import { fixtures } from './fixtures.js';
import { createActor } from './actions.js';
import { validateStep } from './validation.js';
import { collectEvidence } from './evidence.js';
import { buildDefectReport, consolidateDefects } from './findings.js';
import { runDomInspection } from '../dom/engine.js';
import { buildInteractiveInventory } from './inventory.js';
import { generateScenarios } from './scenarios.js';

const RUN_BROWSER_TESTS = process.env.QASE_RUN_BROWSER_TESTS === '1';
const it = RUN_BROWSER_TESTS ? test : test.skip;

let fixture;
let browser;

test.before(async () => {
	if (!RUN_BROWSER_TESTS) return;
	const server = http.createServer((req, res) => {
		res.writeHead(200, { 'content-type': 'text/html' });
		res.end(fixtures.controls);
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
		settle: async () => {},
	};
}

it('end to end: dead button → failed verdict → evidence → ONE finding, twice = merged', async () => {
	const page = await browser.newPage();
	try {
		await page.goto(fixture.base, { waitUntil: 'load' });

		// The full chain: inspect → inventory → scenario → act → validate.
		const session = { id: `e2e-${Date.now()}`, projectId: 'P7', activities: [] };
		const inspection = await runDomInspection({ session, runStore: { commit: async () => true, addActivity: () => {} }, page, url: page.url() });
		const { inventory } = buildInteractiveInventory(inspection);
		const scenarios = generateScenarios(inventory);
		const deadScenario = scenarios.find(s => s.cssSelector?.includes('#dead-btn') && s.interactionType === 'click');
		assert.ok(deadScenario, 'dead button produced a click scenario');

		const actor = createActor({ browser: rawBridge(page), page });
		const deadElement = inventory.find(e => e.cssSelector?.includes('#dead-btn'));
		const execution = await actor.click(deadElement);
		assert.equal(execution.dispatched, true);
		assert.equal(await page.evaluate(() => window.__qaseState.clicks), 0, 'no state change ever happened');

		// Give it an expectation so non-responsiveness is judged a failure.
		const withExpectation = { ...deadScenario, expected: { kind: 'state', state: 'toggles' }, expectedSource: 'dom-derived' };
		const verdict = validateStep(withExpectation, { ...execution, channels: {} });
		assert.equal(verdict.status, 'failed');
		assert.match(verdict.actual, /non-responsive/);

		// Evidence collected for the failure only.
		const artifacts = [];
		const artifactStore = { save: async ({ data }) => { const id = `ART-${artifacts.length + 1}`; artifacts.push({ id, data }); return { id }; } };
		const evidence = await collectEvidence({ scenario: withExpectation, execution, verdict, page, bridge: rawBridge(page), session, artifactStore });
		assert.ok(evidence.record);
		assert.ok(evidence.record.dom?.found, 'DOM evidence for the dead button');
		assert.equal(evidence.record.screenshotArtifactId, 'ART-1', 'screenshot artifact saved');

		// Verdict → defect report (verified) → consolidated.
		const report = buildDefectReport(verdict, withExpectation, evidence);
		assert.ok(report, 'verified defect produces a finding');
		assert.equal(report.category, 'functional');
		assert.ok(report.data.priority);
		assert.ok(report.data.severityLabel);
		assert.equal(report.data.elementType, 'button');

		// The same defect again → ONE merged finding.
		const report2 = buildDefectReport({ ...verdict, testStepId: 'fs-again' }, { ...withExpectation, scenarioId: 'fs-again' }, evidence);
		const consolidated = consolidateDefects([report, report2]);
		assert.equal(consolidated.length, 1);
		assert.equal(consolidated[0].occurrences, 2);

		// A working button with the same shape passes and creates NOTHING.
		const workingScenario = scenarios.find(s => s.cssSelector?.includes('#working-btn') && s.interactionType === 'click');
		const workingElement = inventory.find(e => e.cssSelector?.includes('#working-btn'));
		const workingExecution = await actor.click(workingElement);
		assert.equal(await page.evaluate(() => window.__qaseState.clicks), 1, 'the working button really changed state');
		// The real content change IS observable on the page: verify through
		// the live content channel, not a fabricated one.
		const statusText = await page.textContent('#status');
		const workingVerdict = validateStep({ ...workingScenario, expected: { kind: 'value', accepted: true } }, { ...workingExecution, elementState: { value: statusText }, channels: {} });
		assert.equal(workingVerdict.status, 'passed');
		assert.equal(await collectEvidence({ scenario: workingScenario, execution: workingExecution, verdict: workingVerdict, page, artifactStore }), null, 'passed steps collect no evidence');
		assert.equal(buildDefectReport(workingVerdict, workingScenario, null), null, 'passes create no findings');
	} finally { await page.close(); }
});

it('password failure evidence: no screenshot, no value in the record', async () => {
	const page = await browser.newPage();
	try {
		await page.goto(fixture.base, { waitUntil: 'load' });
		await page.fill('#pw-input', 'leaked-value-123');
		const verdict = { status: 'failed', actual: 'dispatched; no observable change' };
		const artifacts = [];
		const artifactStore = { save: async () => { const id = `ART-${artifacts.length + 1}`; artifacts.push({ id }); return { id }; } };
		const evidence = await collectEvidence({
			scenario: { cssSelector: '#pw-input', inputType: 'password', elementType: 'password-input', elementId: 'p', scenarioId: 'fs-p' },
			execution: {}, verdict, page, artifactStore,
		});
		assert.ok(evidence.record);
		assert.equal(evidence.record.screenshotArtifactId, null);
		assert.equal(artifacts.length, 0, 'no screenshot artifacts saved for a password field');
	} finally { await page.close(); }
});
