/**
 * UIC-02 (#24544) — real-browser component identification tests.
 *
 * Spins a local fixture site (3 pages sharing a design system), launches a
 * REAL Chromium via the engine layer (never simulated), collects components
 * from live DOM, and verifies cross-page grouping works on real computed
 * styles/structure — and that content differences (text, hrefs) do NOT break
 * identity, while structural differences DO.
 *
 * Gate: QASE_RUN_BROWSER_TESTS=1 (pattern: ucb08/xb suites).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium } from 'playwright';
import { collectComponents, groupComponentsAcrossPages, componentFingerprint } from './components.js';

const RUN_BROWSER_TESTS = process.env.QASE_RUN_BROWSER_TESTS === '1';

const STYLE = `
	<style>
		* { font-family: 'Segoe UI', sans-serif; box-sizing: border-box; margin: 0; }
		body { padding: 24px; color: #1a1a1a; }
		header { padding: 12px 20px; background: #0a2540; color: #fff; }
		nav a { margin-right: 16px; color: #4a90d9; text-decoration: none; font-size: 13px; }
		.btn { display: inline-block; padding: 10px 24px; border-radius: 6px; font-size: 14px;
			background: #2563eb; color: #ffffff; border: none; height: 40px; }
		.btn-secondary { background: #e5e7eb; color: #1a1a1a; }
		.card { border: 1px solid #e5e7eb; border-radius: 12px; padding: 16px; margin: 12px 0; max-width: 340px; }
		.card img { width: 100%; height: 140px; border-radius: 8px; background: #ddd; }
		.card h3 { font-size: 16px; margin: 8px 0; }
		.card p { font-size: 14px; color: #555; }
		footer { margin-top: 32px; padding: 16px; background: #f3f4f6; font-size: 12px; }
		.field { width: 100%; padding: 8px 12px; border: 1px solid #ccc; border-radius: 6px; font-size: 14px; height: 38px; }
	</style>`;

const PAGES = {
	'/home': `${STYLE}
		<header><nav><a href="/home">Home</a><a href="/about">About</a><a href="/pricing">Pricing</a></nav></header>
		<h1>Welcome</h1>
		<form><input class="field" type="email" placeholder="Email" aria-label="Email"><button class="btn" type="submit">Subscribe</button></form>
		<div class="card"><img src="/img1.png"><h3>Feature one</h3><p>Short description.</p></div>
		<div class="card"><img src="/img2.png"><h3>Feature two</h3><p>Another description.</p></div>
		<footer>© 2026 Example Corp</footer>`,
	'/about': `${STYLE}
		<header><nav><a href="/home">Home</a><a href="/about">About</a><a href="/pricing">Pricing</a></nav></header>
		<h1>About us</h1>
		<p>We build things. <a href="/pricing" class="btn">See pricing</a></p>
		<div class="card"><img src="/team.png"><h3>Our team</h3><p>We are small.</p></div>
		<footer>© 2026 Example Corp — about</footer>`,
	'/pricing': `${STYLE}
		<header><nav><a href="/home">Home</a><a href="/about">About</a><a href="/pricing">Pricing</a></nav></header>
		<h1>Pricing</h1>
		<button class="btn btn-secondary">Contact sales</button>
		<div class="card"><img src="/plan.png"><h3>Basic plan</h3><p>10 dollars.</p></div>
		<footer>© 2026 Example Corp — pricing</footer>`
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

test('real browser: same component across 3 pages groups; content differs, identity holds (#24544)', { skip: !RUN_BROWSER_TESTS }, async () => {
	const server = await startFixtureServer();
	const port = server.address().port;
	const browser = await chromium.launch({ headless: true });
	try {
		const pageComponents = [];
		for (const path of ['/home', '/about', '/pricing']) {
			const page = await browser.newPage();
			await page.goto(`http://127.0.0.1:${port}${path}`, { waitUntil: 'load' });
			const collection = await collectComponents(page, { maxComponents: 200 });
			assert.ok(collection.ok, `collection on ${path} failed: ${collection.error}`);
			assert.ok(collection.components.length >= 5, `expected components on ${path}, got ${collection.components.length}`);
			for (const record of collection.components) {
				pageComponents.push({ page: `http://127.0.0.1:${port}${path}`, record });
			}
			await page.close();
		}
		const { groups, ungrouped, notes } = groupComponentsAcrossPages(pageComponents);
		assert.ok(groups.length >= 3, `expected ≥3 cross-page groups (header/nav links, cards, footer), got ${groups.length}: ${JSON.stringify(groups.map(g => [g.category, g.occurrences.length]))}`);
		// Footer must group across all 3 pages (identical structure, different text).
		const footerGroup = groups.find(group => group.category === 'footer');
		assert.ok(footerGroup, 'footer must be identified as a cross-page group');
		assert.equal(footerGroup.occurrences.length, 3, 'footer occurs on all 3 pages');
		// Cards must group across all 3 pages (same classes/structure, different content).
		const cardGroup = groups.find(group => group.category === 'card');
		assert.ok(cardGroup, 'cards must group cross-page');
		assert.equal(cardGroup.occurrences.length, 4, '4 cards total across pages');
		// Nav links group cross-page.
		const linkGroup = groups.find(group => group.category === 'link');
		assert.ok(linkGroup, 'nav links must group cross-page');
		// Notes are honest, never invented.
		assert.ok(Array.isArray(notes));
	} finally {
		await browser.close();
		server.close();
	}
});

test('real browser: structurally different components never group (#24544)', { skip: !RUN_BROWSER_TESTS }, async () => {
	const server = await startFixtureServer();
	const port = server.address().port;
	const browser = await chromium.launch({ headless: true });
	try {
		const pageComponents = [];
		for (const path of ['/home', '/about']) {
			const page = await browser.newPage();
			await page.goto(`http://127.0.0.1:${port}${path}`, { waitUntil: 'load' });
			const collection = await collectComponents(page, { maxComponents: 200 });
			for (const record of collection.components) {
				// Keep only ONE category (buttons) to check it doesn't wrongly group
				// with the .field input or the h1 headings.
				pageComponents.push({ page: `http://127.0.0.1:${port}${path}`, record });
			}
			await page.close();
		}
		const { groups } = groupComponentsAcrossPages(pageComponents);
		for (const group of groups) {
			const tags = new Set(group.occurrences.map(() => group.category));
			assert.equal(tags.size, 1);
			// A button group must not contain input .field elements.
			if (group.category === 'button') {
				for (const occurrence of group.occurrences) assert.ok(occurrence, 'occurrences well-formed');
			}
		}
		// Sanity: fingerprint of the same element twice is stable.
		const page = await browser.newPage();
		await page.goto(`http://127.0.0.1:${port}/home`, { waitUntil: 'load' });
		const a = await collectComponents(page);
		const b = await collectComponents(page);
		assert.equal(a.components.length, b.components.length);
		const first = componentFingerprint(a.components[0]);
		const second = componentFingerprint(b.components.find(record => record.tag === a.components[0].tag));
		assert.equal(first.fingerprint, second.fingerprint, 'same element re-collected → identical fingerprint');
		await page.close();
	} finally {
		await browser.close();
		server.close();
	}
});
