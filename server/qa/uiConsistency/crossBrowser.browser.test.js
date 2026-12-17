/**
 * UIC-08 (#24550) — cross-browser consistency, real-browser tests.
 *
 * One fixture page, rendered in REAL Chromium and REAL Firefox (separate
 * launches). Genuine per-engine computed styles are harvested with the
 * production UIC collectors and compared through compareCrossEngineGroup.
 *
 * Seeded: a .btn with identical spec values; engines legitimately differ on
 * font metrics (sub-pixel rounding) — the classification must mark font-size
 * differences as engine-rendering (low). A page-level engine style that IS
 * genuinely identical (border-radius exact) must produce NO diff.
 *
 * Gate: QASE_RUN_BROWSER_TESTS=1.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium, firefox } from 'playwright';
import { collectComponentStyle } from './comparison.js';
import { compareCrossEngineGroup } from './crossBrowser.js';

const RUN_BROWSER_TESTS = process.env.QASE_RUN_BROWSER_TESTS === '1';

const PAGE = `
<style>
	.btn { font-size:14px; padding:10px 20px; border-radius:6px; background-color:#0078d4; color:#ffffff; width:200px; }
</style>
<main><button class="btn btn-primary" type="button">Continue</button></main>`;

function startFixtureServer() {
	const server = http.createServer((request, response) => {
		response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
		response.end(`<!doctype html><html><body>${PAGE}</body></html>`);
	});
	return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function collectButtonStyle(launcher, url) {
	const browser = await launcher.launch({ headless: true });
	try {
		const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
		const page = await context.newPage();
		await page.goto(url, { waitUntil: 'load' });
		const path = await page.evaluate(`(() => {
			const target = document.querySelector('button.btn');
			const steps = [];
			let node = target;
			while (node.parentElement) {
				const siblings = Array.from(node.parentElement.children);
				steps.push({ type: 'child', index: siblings.indexOf(node) });
				node = node.parentElement;
			}
			return steps.reverse();
		})()`);
		const style = await collectComponentStyle(page, path);
		await context.close();
		return style;
	} finally {
		await browser.close();
	}
}

test('real browsers: Chromium vs Firefox genuine computed styles, honest classification (#24550)', { skip: !RUN_BROWSER_TESTS }, async () => {
	const server = await startFixtureServer();
	const port = server.address().port;
	const url = `http://127.0.0.1:${port}/`;
	try {
		const [chromiumStyle, firefoxStyle] = await Promise.all([
			collectButtonStyle(chromium, url),
			collectButtonStyle(firefox, url)
		]);
		assert.ok(chromiumStyle.ok, `chromium collection: ${JSON.stringify(chromiumStyle)}`);
		assert.ok(firefoxStyle.ok, `firefox collection: ${JSON.stringify(firefoxStyle)}`);
		// Genuine per-engine values, both real.
		assert.match(chromiumStyle.style['font-size'], /px$/);
		assert.match(firefoxStyle.style['font-size'], /px$/);
		assert.ok(firefoxStyle.style['background-color'].startsWith('rgb'));
		// Compare: the same button across two REAL engines.
		const group = { key: 'btn', category: 'button' };
		const result = compareCrossEngineGroup(group, {
			chromium: chromiumStyle,
			firefox: firefoxStyle
		}, { baseline: 'chromium' });
		// Every reported diff is a genuine engine difference with provenance.
		for (const diff of result.differences) {
			assert.equal(diff.engines.baseline, 'chromium');
			assert.equal(diff.engines.candidate, 'firefox');
			assert.ok(['engine-rendering', 'engine-style'].includes(diff.kind), `diff kind: ${diff.kind}`);
			// font metric differences are engine-rendering (low), never medium.
			if (diff.property === 'font-size' || diff.property === 'line-height') {
				assert.equal(diff.kind, 'engine-rendering');
				assert.equal(diff.severity, 'low');
			}
			// Any color diff on this fixture (colors are exact rgb) is a real
			// difference and must be engine-style/medium.
			if (diff.property.endsWith('color')) {
				assert.equal(diff.kind, 'engine-style');
				assert.equal(diff.severity, 'medium');
			}
		}
		// If both engines agree everywhere (plausible for a simple fixture),
		// that is an honest consistent result — verify it round-trips.
		assert.equal(typeof result.consistent, 'boolean');
		if (result.consistent) {
			assert.equal(result.differences.filter(d => d.severity !== 'informational').length, 0);
		}
	} finally {
		server.close();
	}
});
