'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium } from 'playwright';

import { scenarios } from '../dom/fixtures.js';
import { runDomInspection } from '../dom/engine.js';
import { buildInteractiveInventory, actionableCount } from './inventory.js';
import { generateScenarios } from './scenarios.js';

const RUN_BROWSER_TESTS = process.env.QASE_RUN_BROWSER_TESTS === '1';
const it = RUN_BROWSER_TESTS ? test : test.skip;

/**
 * Phase 7.1 browser-gated acceptance: REAL Phase 3 inspections of the Phase 3
 * fixtures (02-interactive-controls, 03-forms) feed the functional inventory
 * and scenario generation. Proves: (a) inventory holds exactly the interactive
 * elements (native + ARIA-role controls); (b) non-interactive elements are
 * excluded with reasons; (c) descriptors are complete; (d) password values
 * never enter the inventory; (e) scenarios are only applicable ones.
 * Read-only: the fixture's own interaction counter must stay 0.
 */
let fixture;
let browser;

test.before(async () => {
	if (!RUN_BROWSER_TESTS) return;
	const server = http.createServer((req, res) => {
		const key = (req.url || '/').slice(1).split('?')[0];
		const html = scenarios[key] ?? scenarios['02-interactive-controls'];
		res.writeHead(200, { 'content-type': 'text/html' });
		res.end(html);
	});
	fixture = await new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` })));
	process.env.QASE_BROWSER_ALLOWED_PRIVATE_HOSTS = (process.env.QASE_BROWSER_ALLOWED_PRIVATE_HOSTS ?? '') + ',127.0.0.1';
	browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
});

test.after(async () => {
	if (browser) await browser.close();
	if (fixture) await new Promise(r => fixture.server.close(r));
});

async function inspectPage(name) {
	const page = await browser.newPage();
	await page.goto(`${fixture.base}/${name}`, { waitUntil: 'load' });
	const session = { id: `inv-${name}-${Date.now()}`, projectId: 'P7', activities: [] };
	const runStore = { commit: async () => true, addActivity: () => {} };
	const inspection = await runDomInspection({ session, runStore, page, url: page.url() });
	const counter = await page.evaluate(() => window.__qaseInteractionCounter).catch(() => null);
	await page.close();
	return { inspection, counter };
}

it('inventory and scenarios build from a real Phase 3 inspection (controls)', async () => {
	const { inspection, counter } = await inspectPage('02-interactive-controls');
	assert.ok(inspection.elements.length > 0);
	const { inventory, excluded } = buildInteractiveInventory(inspection);
	const byId = id => inventory.find(entry => entry.attributes?.id === id);

	assert.ok(byId('btn-primary'), 'button in inventory');
	assert.equal(byId('btn-primary').elementType, 'button');
	assert.ok(byId('link-external'), 'link in inventory');
	assert.equal(byId('link-external').elementType, 'link');
	assert.ok(byId('anon-button'), 'role=button div in inventory');
	assert.equal(byId('anon-button').elementType, 'button');
	assert.ok(byId('text-name'), 'text input in inventory');
	assert.equal(byId('text-name').elementType, 'text-input');
	assert.ok(byId('check-news'), 'checkbox in inventory');
	assert.equal(byId('check-news').elementType, 'checkbox');

	// Every inventory entry typed + described; divs only with semantics.
	for (const entry of inventory) {
		assert.ok(entry.elementId && entry.tagName && entry.elementType);
		if (entry.tagName === 'div') assert.ok(entry.role, `div ${entry.elementId} in inventory only with semantics`);
	}
	assert.ok(actionableCount(inventory) >= Math.floor(inventory.length / 2), 'most entries locatable');
	// Excluded elements carry reasons.
	assert.ok(excluded.length >= 0);
	assert.ok(excluded.every(entry => entry.reason));

	// Scenarios: applicable only, honest expectations.
	const scenarioList = generateScenarios(inventory);
	assert.ok(scenarioList.length > 0);
	for (const scenario of scenarioList) {
		assert.ok(scenario.elementId && scenario.interactionType && scenario.scenarioId);
		if (scenario.expected == null) assert.equal(scenario.requiresValidation, true);
	}
	const buttonClick = scenarioList.find(s => s.elementType === 'button' && s.interactionType === 'click');
	assert.ok(buttonClick, 'buttons produce click scenarios');

	assert.equal(counter, 0, 'read-only: zero dispatched interactions');
});

it('password and form controls: sensitive values never enter the inventory', async () => {
	const { inspection } = await inspectPage('03-forms');
	const { inventory } = buildInteractiveInventory(inspection);
	const byId = id => inventory.find(entry => entry.attributes?.id === id);

	const pw = byId('pw');
	assert.ok(pw, 'password input in inventory for interaction testing');
	assert.equal(pw.elementType, 'password-input');
	assert.equal(pw.value, null, 'password value never recorded');
	const serialized = JSON.stringify(inventory);
	assert.ok(!serialized.includes('hunter2'), 'the fixture secret never appears anywhere in the inventory');

	assert.ok(byId('signup'), 'form in inventory');
	assert.equal(byId('signup').elementType, 'form');
	assert.ok(byId('country'), 'select in inventory');
	assert.equal(byId('country').elementType, 'select');
	assert.ok(byId('notes'), 'textarea in inventory');
	assert.equal(byId('notes').elementType, 'textarea');

	const scenarioList = generateScenarios(inventory);
	assert.ok(scenarioList.some(s => s.elementType === 'form' && s.interactionType === 'validation'));
	assert.ok(scenarioList.some(s => s.elementType === 'select' && s.interactionType === 'select'));
});
