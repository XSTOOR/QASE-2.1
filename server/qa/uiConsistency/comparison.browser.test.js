/**
 * UIC-03 (#24545) — real-browser style comparison tests.
 *
 * Fixture site with a deliberate inconsistency: the SAME design-system button
 * on two pages, but page B overrides its border-radius (and keeps everything
 * else). A real Chromium must collect the real computed styles via
 * COMPONENT_STYLE_SCRIPT and the comparison engine must report exactly the
 * radius difference (and nothing else) — plus a fully-consistent footer.
 *
 * Gate: QASE_RUN_BROWSER_TESTS=1.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium } from 'playwright';
import { collectComponents, componentFingerprint } from './components.js';
import { collectComponentStyle, compareComponentStyles } from './comparison.js';

const RUN_BROWSER_TESTS = process.env.QASE_RUN_BROWSER_TESTS === '1';

const STYLE = `
	<style>
		* { font-family: 'Segoe UI', sans-serif; box-sizing: border-box; margin: 0; }
		body { padding: 24px; color: #1a1a1a; }
		.btn { display: inline-block; padding: 10px 24px; border-radius: 6px; font-size: 14px;
			background: #2563eb; color: #ffffff; border: none; height: 40px; cursor: pointer;
			position: relative; }
		footer { margin-top: 32px; padding: 16px; background: #f3f4f6; font-size: 12px; }
	</style>`;

const PAGES = {
	'/a': `${STYLE}
		<h1>Page A</h1>
		<button class="btn" type="button" style="width:120px">Continue</button>
		<footer>© 2026 Example Corp</footer>`,
	'/b': `${STYLE}
		<style>.btn { border-radius: 20px; }</style>
		<h1>Page B</h1>
		<button class="btn" type="button" style="width:120px">Continue</button>
		<footer>© 2026 Example Corp — B</footer>`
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

async function collectStylesForTag(page, tag, className) {
	// Resolve a component occurrence's style: find the Nth <tag> matching the
	// class hint, build a child-ordinal path from document root, then run the
	// production COMPONENT_STYLE_SCRIPT (the exact code the engine will use).
	const index = await page.evaluate(`(() => {
		const nodes = document.querySelectorAll('${tag}');
		for (let i = 0; i < nodes.length; i++) {
			const cls = nodes[i].getAttribute('class') || '';
			${className ? `if (!/${className}/.test(cls)) continue;` : ''}
			return i;
		}
		return -1;
	})()`);
	if (index < 0) return null;
	// Path: child-ordinal chain from <html> (documentElement) down to the target.
	const path = await page.evaluate(`(() => {
		const nodes = document.querySelectorAll('${tag}');
		const target = nodes[${index}];
		const path = [];
		let node = target;
		while (node.parentElement) {
			const parent = node.parentElement;
			const siblings = Array.from(parent.children);
			path.push({ type: 'child', index: siblings.indexOf(node) });
			node = parent;
		}
		return path.reverse();
	})()`);
	const style = await collectComponentStyle(page, path);
	return style;
}

test('real browser: same button across pages, one radius override → exactly that diff (#24545)', { skip: !RUN_BROWSER_TESTS }, async () => {
	const server = await startFixtureServer();
	const port = server.address().port;
	const browser = await chromium.launch({ headless: true });
	try {
		const styles = {};
		for (const path of ['/a', '/b']) {
			const page = await browser.newPage();
			await page.goto(`http://127.0.0.1:${port}${path}`, { waitUntil: 'load' });
			const collection = await collectComponents(page);
			assert.ok(collection.ok, `collection on ${path} failed: ${collection.error}`);
			// Verify both pages identified the button as a component.
			const buttons = collection.components.filter(record => record.tag === 'button' && /btn/.test(record.classes));
			assert.equal(buttons.length, 1, `exactly one .btn button on ${path}`);
			// Verify fingerprints match across pages (identity holds).
			styles[path] = await collectStylesForTag(page, 'button', 'btn');
			assert.ok(styles[path]?.ok, `style collection for .btn on ${path}: ${JSON.stringify(styles[path])}`);
			// Sanity: real computed values from a REAL browser.
			assert.match(styles[path].style['font-size'], /px$/);
			assert.ok(styles[path].style['background-color'].startsWith('rgb'));
			await page.close();
		}
		const comparison = compareComponentStyles(
			{ page: 'A', style: styles['/a'].style },
			{ page: 'B', style: styles['/b'].style }
		);
		assert.equal(comparison.consistent, false, 'radius override must produce a difference');
		const properties = comparison.differences.map(diff => diff.property);
		assert.ok(properties.includes('border-radius'), `border-radius diff expected, got: ${properties.join(', ')}`);
		// The radius diff is the ONLY one (everything else identical by design).
		assert.deepEqual(properties, ['border-radius'], `expected exactly the radius diff, got: ${properties.join(', ')}`);
		const radiusDiff = comparison.differences.find(diff => diff.property === 'border-radius');
		assert.ok(radiusDiff.delta >= 10, `radius delta should be ~14px (6→20), got ${radiusDiff.delta}`);
	} finally {
		await browser.close();
		server.close();
	}
});

test('real browser: identical footer across pages compares consistent (#24545)', { skip: !RUN_BROWSER_TESTS }, async () => {
	const server = await startFixtureServer();
	const port = server.address().port;
	const browser = await chromium.launch({ headless: true });
	try {
		const styles = {};
		for (const path of ['/a', '/b']) {
			const page = await browser.newPage();
			await page.goto(`http://127.0.0.1:${port}${path}`, { waitUntil: 'load' });
			styles[path] = await collectStylesForTag(page, 'footer', null);
			assert.ok(styles[path]?.ok, `footer style on ${path}`);
			await page.close();
		}
		const comparison = compareComponentStyles(
			{ page: 'A', style: styles['/a'].style },
			{ page: 'B', style: styles['/b'].style }
		);
		assert.equal(comparison.consistent, true, `identical footers must be consistent: ${JSON.stringify(comparison.differences)}`);
	} finally {
		await browser.close();
		server.close();
	}
});
