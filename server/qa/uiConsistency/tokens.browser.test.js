/**
 * UIC-04 (#24546) — real-browser design-token tests.
 *
 * Fixture site with a REAL CSS custom-property design system (:root tokens).
 * Page B drifts --color-primary. A real Chromium must harvest the tokens
 * (declared + computed), cluster them, detect the drifted token between the
 * pages' baselines, and classify component usage (var() → token, near-miss →
 * near-token, off-vocabulary → hardcoded).
 *
 * Gate: QASE_RUN_BROWSER_TESTS=1.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium } from 'playwright';
import { harvestTokens, clusterTokens, analyzeTokenUsage, compareTokenBaselines } from './tokens.js';

const RUN_BROWSER_TESTS = process.env.QASE_RUN_BROWSER_TESTS === '1';

const STYLE = `
	<style>
		:root {
			--color-primary: #2563eb;
			--color-danger: #dc2626;
			--radius-md: 6px;
			--space-4: 16px;
			--shadow-sm: 0 1px 2px rgba(0, 0, 0, 0.1);
		}
		* { font-family: 'Segoe UI', sans-serif; box-sizing: border-box; margin: 0; }
		.btn { display: inline-block; padding: 10px 24px; border-radius: var(--radius-md);
			background: var(--color-primary); color: #ffffff; border: none; height: 40px; cursor: pointer; }
		.btn-danger { background: var(--color-danger); }
	</style>`;

const PAGES = {
	'/a': `${STYLE}
		<button class="btn">Primary</button>
		<button class="btn btn-danger">Delete</button>
		<footer style="padding: 16px; border-radius: 7px;">© 2026</footer>`,
	'/b': `${STYLE}
		<style>:root { --color-primary: #1d4ed8; }</style>
		<button class="btn">Primary B</button>
		<button class="btn btn-danger">Delete B</button>
		<footer style="padding: 16px; border-radius: 7px;">© 2026 — B</footer>`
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

test('real browser: token harvest, clustering, drift detection, usage classification (#24546)', { skip: !RUN_BROWSER_TESTS }, async () => {
	const server = await startFixtureServer();
	const port = server.address().port;
	const browser = await chromium.launch({ headless: true });
	try {
		const harvests = {};
		for (const path of ['/a', '/b']) {
			const page = await browser.newPage();
			await page.goto(`http://127.0.0.1:${port}${path}`, { waitUntil: 'load' });
			const harvest = await harvestTokens(page);
			assert.ok(harvest.ok, `harvest on ${path}: ${JSON.stringify(harvest)}`);
			assert.ok(harvest.tokenCount >= 5, `expected ≥5 tokens, got ${harvest.tokenCount}`);
			harvests[path] = harvest;
			await page.close();
		}

		// Clustering on the REAL harvest (page A).
		const { families } = clusterTokens(harvests['/a']);
		assert.ok(families.colors.length >= 2, `color tokens: ${families.colors.map(t => t.name).join(',')}`);
		assert.ok(families.radius.length >= 1, 'radius token found');
		assert.ok(families.spacing.length >= 1, 'spacing token found');
		assert.ok(families.shadows.length >= 1, 'shadow token found');
		// Computed values are the RESOLVED runtime truth.
		const primary = families.colors.find(token => token.name === '--color-primary');
		assert.ok(primary.computedValue.includes('rgb(') || primary.computedValue.includes('#'), `computed primary: ${primary.computedValue}`);

		// Cross-page token baseline: --color-primary drifted on B.
		const comparison = compareTokenBaselines(harvests['/a'], harvests['/b']);
		assert.equal(comparison.consistent, false);
		const drift = comparison.differences.find(diff => diff.name === '--color-primary');
		assert.ok(drift, 'drifted token reported');
		// Real computed values differ (rgb(37,99,235) vs rgb(29,78,216)).
		assert.notEqual(drift.expected, drift.actual);

		// Usage classification on REAL component styles.
		const page = await browser.newPage();
		await page.goto(`http://127.0.0.1:${port}/a`, { waitUntil: 'load' });
		const styles = await page.evaluate(`(() => {
			const btn = document.querySelector('.btn');
			const cs = getComputedStyle(btn);
			const footer = document.querySelector('footer');
			const fs = getComputedStyle(footer);
			return { 'background-color': cs.backgroundColor, 'border-radius': cs.borderRadius, 'padding-top': fs.paddingTop, 'footer-radius': fs.borderRadius };
		})()`);
		const analysis = analyzeTokenUsage({ 'background-color': styles['background-color'], 'border-radius': styles['border-radius'] }, harvests['/a']);
		// .btn background resolves through var(--color-primary) → token usage.
		const background = analysis.usage.find(entry => entry.property === 'background-color');
		assert.equal(background.verdict, 'token');
		// border-radius computed '6px' exactly matches --radius-md → token.
		const radius = analysis.usage.find(entry => entry.property === 'border-radius');
		assert.ok(['token', 'near-token'].includes(radius.verdict), `radius verdict: ${radius.verdict}`);
		await page.close();
	} finally {
		await browser.close();
		server.close();
	}
});

test('real browser: near-token drift detection on real computed styles (#24546)', { skip: !RUN_BROWSER_TESTS }, async () => {
	const server = await startFixtureServer();
	const port = server.address().port;
	const browser = await chromium.launch({ headless: true });
	try {
		const page = await browser.newPage();
		await page.goto(`http://127.0.0.1:${port}/a`, { waitUntil: 'load' });
		const harvest = await harvestTokens(page);
		// The footer hardcodes 7px where --radius-md is 6px → near-token drift.
		const footer = await page.evaluate(`(() => {
			const cs = getComputedStyle(document.querySelector('footer'));
			return { 'border-radius': cs.borderRadius };
		})()`);
		const analysis = analyzeTokenUsage(footer, harvest);
		const radius = analysis.usage.find(entry => entry.property === 'border-radius');
		assert.equal(radius.verdict, 'near-token', `footer 7px vs --radius-md 6px → near-token, got ${radius.verdict}`);
		assert.equal(radius.nearestToken, '--radius-md');
		assert.equal(radius.nearestDelta, 1);
		await page.close();
	} finally {
		await browser.close();
		server.close();
	}
});
