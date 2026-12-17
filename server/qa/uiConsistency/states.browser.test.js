/**
 * UIC-06 (#24548) — interactive state consistency, real-browser tests.
 *
 * Fixture site: two pages sharing a design-system .btn, but page B's stylesheet
 * drops the :hover override (missing visual feedback) and changes the
 * .is-disabled hook colors. A real Chromium must:
 *   1. capture default + hover + disabled state styles via the production
 *      collectors (hook-based and, on Chromium, CDP forcePseudoState),
 *   2. classify coverage honestly (hover styled on A, none/pseudo-only on B),
 *   3. report exactly the seeded state inconsistencies, and
 *   4. restore the DOM (no probe leftovers).
 *
 * Gate: QASE_RUN_BROWSER_TESTS=1.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium } from 'playwright';
import { collectComponentStates, collectStateViaCdp, compareStateCoverage, compareStateProperties } from './states.js';
import { compareProperty } from './comparison.js';

const RUN_BROWSER_TESTS = process.env.QASE_RUN_BROWSER_TESTS === '1';

const SHARED_BTN = `<button class="btn btn-primary" type="button">Continue</button>`;

const PAGES = {
	'/a': `
	<style>
		.btn { font-size:14px; padding:8px 16px; background-color:#0078d4; color:#fff; border-radius:6px; border:1px solid #005a9e; cursor:pointer; }
		.btn:hover { background-color:#106ebe; }
		.btn.is-disabled { background-color:#c8c8c8; color:#666; cursor:not-allowed; }
	</style>
	<main>${SHARED_BTN}</main>`,
	'/b': `
	<style>
		.btn { font-size:14px; padding:8px 16px; background-color:#0078d4; color:#fff; border-radius:6px; border:1px solid #005a9e; cursor:pointer; }
		/* page B dropped the .btn:hover rule entirely */
		.btn.is-disabled { background-color:#e8e8e8; color:#999; cursor:not-allowed; }
	</style>
	<main>${SHARED_BTN}</main>`
};

function startFixtureServer() {
	const server = http.createServer((request, response) => {
		const path = request.url.split('?')[0];
		if (PAGES[path]) {
			response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
			response.end(`<!doctype html><html><body>${PAGES[path]}</body></html>`);
		} else {
			response.writeHead(404);
			response.end('not found');
		}
	});
	return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function buttonPath(page) {
	// Child-ordinal path from <html> to the .btn button (same contract as
	// collectComponentStyle). <html><body><main><button.btn>
	return page.evaluate(`(() => {
		const target = document.querySelector('button.btn');
		const path = [];
		let node = target;
		while (node.parentElement) {
			const siblings = Array.from(node.parentElement.children);
			path.push({ type: 'child', index: siblings.indexOf(node) });
			node = node.parentElement;
		}
		return path.reverse();
	})()`);
}

test('real browser: hook-based state capture, seeded hover+disabled inconsistency detected, DOM restored (#24548)', { skip: !RUN_BROWSER_TESTS }, async () => {
	const server = await startFixtureServer();
	const port = server.address().port;
	const browser = await chromium.launch({ headless: true });
	try {
		const collected = {};
		for (const path of ['/a', '/b']) {
			const page = await browser.newPage();
			await page.goto(`http://127.0.0.1:${port}${path}`, { waitUntil: 'load' });
			const before = await page.evaluate(() => document.querySelectorAll('[data-qase-state-probe]').length);
			assert.equal(before, 0, 'no probe before collection');
			const path_ = await buttonPath(page);
			const states = await collectComponentStates(page, path_);
			assert.ok(states.ok, `state collection failed on ${path}: ${JSON.stringify(states)}`);
			// default state values are REAL computed values from a REAL browser.
			assert.match(states.states.default.style['font-size'], /px$/);
			assert.ok(states.states.default.style['background-color'].startsWith('rgb'));
			// disabled hook: .is-disabled class exists on BOTH pages → styled on both
			assert.equal(states.stateStyleCoverage.disabled, 'styled', `disabled styled on ${path}`);
			// The probe must clean itself up.
			const after = await page.evaluate(() => document.querySelectorAll('[data-qase-state-probe]').length);
			assert.equal(after, 0, 'probe removed after collection');
			collected[path] = states;
			await page.close();
		}
		// Coverage comparison: hover must be INCONSISTENT (A has :hover rule; B has none).
		const { stateDiffs, consistent } = compareStateCoverage(collected['/a'], collected['/b']);
		assert.equal(consistent, false, 'hover coverage differs → inconsistent');
		const hoverDiff = stateDiffs.find(d => d.state === 'hover');
		assert.ok(hoverDiff, 'hover state-coverage diff reported');
		// Disabled is styled on both pages → property diff path (colors differ).
		const disabledA = collected['/a'].states.disabled;
		const disabledB = collected['/b'].states.disabled;
		const propDiffs = compareStateProperties(disabledA, disabledB, compareProperty);
		assert.ok(propDiffs.some(d => d.property === 'background-color' || d.property === 'color'),
			'disabled hook colors differ across pages');
	} finally {
		await browser.close();
		server.close();
	}
});

test('real browser: CDP forcePseudoState harvests genuine :hover values on Chromium (#24548)', { skip: !RUN_BROWSER_TESTS }, async () => {
	const server = await startFixtureServer();
	const port = server.address().port;
	const browser = await chromium.launch({ headless: true });
	try {
		const page = await browser.newPage();
		await page.goto(`http://127.0.0.1:${port}/a`, { waitUntil: 'load' });
		const cdp = await page.context().newCDPSession(page);
		const { root } = await cdp.send('DOM.getDocument');
		const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: 'button.btn' });
		assert.ok(nodeId, 'button resolved via CDP');
		const hover = await collectStateViaCdp(cdp, nodeId, 'hover');
		assert.ok(hover.ok, `CDP hover harvest: ${JSON.stringify(hover)}`);
		assert.equal(hover.via, 'cdp');
		// The page's real :hover rule: background-color #106ebe → rgb(16, 110, 190)
		assert.equal(hover.style['background-color'], 'rgb(16, 110, 190)', 'genuine :hover value from the page CSS');
		// default is #0078d4 → rgb(0, 120, 212) — different, proving pseudo-state was forced
		assert.notEqual(hover.style['background-color'], 'rgb(0, 120, 212)');
		// forced state must be released (a second harvest of 'active' must not
		// still carry hover's value).
		const active = await collectStateViaCdp(cdp, nodeId, 'active');
		assert.ok(active.ok);
		assert.equal(active.style['background-color'], 'rgb(0, 120, 212)', 'forced pseudo-state released after harvest');
		await cdp.detach();
		await page.close();
	} finally {
		await browser.close();
		server.close();
	}
});
