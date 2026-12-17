/**
 * UIC-09 (#24551) — component screenshot comparison, real-browser tests.
 *
 * Two fixture pages sharing a .btn; page B colors it differently. A real
 * Chromium captures COMPONENT-CLIPPED screenshots (bounding-box isolation) via
 * captureComponentClip, compares via compareComponentClips (real pixelmatch
 * diff with overlay), and persists evidence through the existing
 * artifactStore shape (ART- ids).
 *
 * Gate: QASE_RUN_BROWSER_TESTS=1.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium } from 'playwright';
import { captureComponentClip, compareComponentClips, persistComponentEvidence } from './screenshots.js';

const RUN_BROWSER_TESTS = process.env.QASE_RUN_BROWSER_TESTS === '1';

const PAGES = {
	'/a': `<style>.btn{font-size:14px;padding:10px 20px;border-radius:6px;background-color:#0078d4;color:#fff;}</style>
	<main><button class="btn btn-primary" type="button">Continue</button></main>`,
	'/b': `<style>.btn{font-size:14px;padding:10px 20px;border-radius:6px;background-color:#d13438;color:#fff;}</style>
	<main><button class="btn btn-primary" type="button">Continue</button></main>`,
	'/c': `<style>.btn{font-size:14px;padding:10px 20px;border-radius:6px;background-color:#0078d4;color:#fff;}</style>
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

async function clipButton(browser, port, path, { padding = 0 } = {}) {
	const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
	const page = await context.newPage();
	await page.goto(`http://127.0.0.1:${port}${path}`, { waitUntil: 'load' });
	const clip = await captureComponentClip(page, page.locator('button.btn'), { padding });
	await context.close();
	return clip;
}

test('real browser: component-clip comparison detects the seeded color change with evidence (#24551)', { skip: !RUN_BROWSER_TESTS }, async () => {
	const server = await startFixtureServer();
	const port = server.address().port;
	const browser = await chromium.launch({ headless: true });
	try {
		const [a, b, c] = await Promise.all([
			clipButton(browser, port, '/a'),
			clipButton(browser, port, '/b'),
			clipButton(browser, port, '/c')
		]);
		// clips captured from a REAL browser with real bounding boxes
		assert.ok(a.ok, `clip a: ${JSON.stringify(a)}`);
		assert.ok(b.ok, `clip b: ${JSON.stringify(b)}`);
		assert.ok(c.ok, `clip c: ${JSON.stringify(c)}`);
		assert.ok(a.png.length > 0 && a.png.length < 200 * 1024, 'clip is a real, bounded image');
		assert.ok(Math.abs(a.clip.width - b.clip.width) <= 2, 'same component geometry (padding-independent)');

		// identical pages (/a vs /c) → zero diff, not notable
		const identical = compareComponentClips(a, c);
		assert.equal(identical.status, 'diff');
		assert.equal(identical.diffPixels, 0, 'identical pages produce zero diff pixels');
		assert.equal(identical.notable, false);

		// changed color (/a vs /b) → real diff with overlay + honest numbers
		const changed = compareComponentClips(a, b);
		assert.equal(changed.status, 'diff');
		assert.ok(changed.diffPixels > 100, `substantial diff (got ${changed.diffPixels})`);
		assert.ok(changed.diffRatio > 0.1, `most of the button differs (ratio ${changed.diffRatio})`);
		assert.equal(changed.notable, true);
		assert.ok(changed.diffPng?.length > 0, 'diff overlay produced');

		// persist through the artifactStore shape (ART- ids, evidence trio)
		const store = {
			saves: [],
			save(session, entry) {
				const id = `ART-${String(this.saves.length + 1).padStart(8, '0')}`;
				this.saves.push({ id, ...entry });
				return { artifactId: id };
			},
			remove(sessionId, id) { this.saves = this.saves.filter(s => s.id !== id); }
		};
		const evidence = await persistComponentEvidence(store, { id: 'sess' }, {
			componentKey: 'btn-primary',
			before: a,
			after: b,
			diff: changed,
			label: 'CTA button cross-page'
		});
		assert.equal(evidence.ok, true);
		assert.match(evidence.artifacts.before, /^ART-/);
		assert.match(evidence.artifacts.after, /^ART-/);
		assert.match(evidence.artifacts.diff, /^ART-/);
		assert.equal(store.saves.length, 3);
	} finally {
		await browser.close();
		server.close();
	}
});

test('real browser: hidden element clip refused honestly, padding bounded (#24551)', { skip: !RUN_BROWSER_TESTS }, async () => {
	const server = http.createServer((request, response) => {
		response.writeHead(200, { 'content-type': 'text/html' });
		response.end(`<!doctype html><html><body><button class="btn" style="display:none" type="button">x</button></body></html>`);
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
	const browser = await chromium.launch({ headless: true });
	try {
		const port = server.address().port;
		const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
		const page = await context.newPage();
		await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'load' });
		const hidden = await captureComponentClip(page, page.locator('button.btn'));
		assert.equal(hidden.ok, false);
		assert.match(hidden.reason, /no visible bounding box/);
		// padding clamped: 1000 → 40
		const visible = await page.evaluate(() => { document.querySelector('button.btn').style.display = 'inline-block'; });
		const padded = await captureComponentClip(page, page.locator('button.btn'), { padding: 1000 });
		assert.ok(padded.ok);
		assert.ok(padded.clip.width < 200, 'padding clamped to 40, clip stays bounded');
		await context.close();
	} finally {
		await browser.close();
		server.close();
	}
});
