/**
 * UIC-07 (#24549) — responsive consistency, real-browser tests.
 *
 * Fixture: two pages sharing a .btn; at DESKTOP both render identically, but
 * page B has a mobile media query that shrinks the button differently than
 * page A's mobile rule (genuine responsive inconsistency at mobile ONLY).
 * A real Chromium must:
 *   1. identify components at each viewport via the real collector,
 *   2. compare WITHIN device class (desktop consistent, mobile inconsistent),
 *   3. never report the desktop↔mobile size difference itself as a defect
 *      (cross-class transform is by design).
 *
 * Gate: QASE_RUN_BROWSER_TESTS=1.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium } from 'playwright';
import { collectComponents, componentFingerprint } from './components.js';
import { collectComponentStyle, compareComponentStyles } from './comparison.js';
import { DEFAULT_DEVICE_VIEWPORTS, compareResponsiveGroup } from './responsive.js';

const RUN_BROWSER_TESTS = process.env.QASE_RUN_BROWSER_TESTS === '1';

const SHARED_DESKTOP = `.btn { font-size:14px; padding:10px 20px; border-radius:6px; background-color:#0078d4; color:#fff; }`;

const PAGES = {
	'/a': `
	<style>
		${SHARED_DESKTOP}
		@media (max-width: 600px) { .btn { font-size:13px; padding:8px 16px; } }
	</style>
	<main><button class="btn btn-primary" type="button">Continue</button></main>`,
	'/b': `
	<style>
		${SHARED_DESKTOP}
		@media (max-width: 600px) { .btn { font-size:11px; padding:6px 12px; border-radius:3px; } }
	</style>
	<main><button class="btn btn-primary" type="button">Continue</button></main>`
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

async function collectButtonStyles(browser, port, path, viewport) {
	// One page per (page, viewport) pair, opened at the right viewport BEFORE
	// navigation — the engine-cycle contract (never resize the working page).
	const context = await browser.newContext({ viewport });
	const page = await context.newPage();
	await page.goto(`http://127.0.0.1:${port}${path}`, { waitUntil: 'load' });
	const path_ = await page.evaluate(`(() => {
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
	const style = await collectComponentStyle(page, path_);
	// verify the page really rendered at the requested viewport
	const actual = await page.evaluate(() => ({ w: innerWidth, h: innerHeight }));
	await context.close();
	return { style, actual };
}

test('real browser: desktop consistent, mobile inconsistent within-class, cross-class by design (#24549)', { skip: !RUN_BROWSER_TESTS }, async () => {
	const server = await startFixtureServer();
	const port = server.address().port;
	const browser = await chromium.launch({ headless: true });
	try {
		const styles = {};
		for (const deviceClass of ['desktop', 'mobile']) {
			const viewport = DEFAULT_DEVICE_VIEWPORTS[deviceClass];
			styles[deviceClass] = {};
			for (const path of ['/a', '/b']) {
				const { style, actual } = await collectButtonStyles(browser, port, path, { width: viewport.width, height: viewport.height });
				assert.ok(style.ok, `style collection failed ${path}@${deviceClass}: ${JSON.stringify(style)}`);
				assert.equal(actual.w, viewport.width, `page really at ${deviceClass} width`);
				styles[deviceClass][path] = style;
			}
		}
		// Desktop: both pages identical → consistent.
		const desktopResult = compareResponsiveGroup(
			{ key: 'btn', category: 'button' },
			{ 'https://a': styles.desktop['/a'], 'https://b': styles.desktop['/b'] },
			{ deviceClass: 'desktop' }
		);
		assert.equal(desktopResult.consistent, true, `desktop must be consistent (diffs: ${JSON.stringify(desktopResult.differences)})`);
		// Mobile: page B's media query diverges → font-size and padding diff.
		const mobileResult = compareResponsiveGroup(
			{ key: 'btn', category: 'button' },
			{ 'https://a': styles.mobile['/a'], 'https://b': styles.mobile['/b'] },
			{ deviceClass: 'mobile' }
		);
		assert.equal(mobileResult.consistent, false, 'mobile must be inconsistent');
		const mobileProps = mobileResult.differences.map(d => d.property);
		assert.ok(mobileProps.includes('font-size'), `font-size diff at mobile: ${JSON.stringify(mobileProps)}`);
		assert.ok(mobileProps.some(p => p.startsWith('padding-')), 'padding diff at mobile');
		// Cross-class difference (desktop font-size 14px vs mobile 13px on page A)
		// is by design — comparing page A desktop vs page A mobile through the
		// within-class engine is NOT a defect path; assert the engine never
		// mixes classes by checking deviceClass provenance is stamped.
		assert.equal(desktopResult.deviceClass, 'desktop');
		assert.equal(mobileResult.deviceClass, 'mobile');
		// Responsive exception suppresses the mobile diff honestly.
		const mobileException = { id: 'ex1', kind: 'responsive', deviceClasses: ['mobile'], properties: mobileProps, reason: 'approved compact variant' };
		const suppressed = compareResponsiveGroup(
			{ key: 'btn', category: 'button' },
			{ 'https://a': styles.mobile['/a'], 'https://b': styles.mobile['/b'] },
			{ deviceClass: 'mobile', responsiveExceptions: [mobileException] }
		);
		assert.equal(suppressed.consistent, true, 'responsive exception suppresses mobile diffs');
	} finally {
		await browser.close();
		server.close();
	}
});
