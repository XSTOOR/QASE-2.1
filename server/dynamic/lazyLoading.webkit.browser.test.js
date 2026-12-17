/**
 * SF5 (#23277) — lazy-loading validation on REAL WebKit (Safari engine).
 * Gated: QASE_RUN_BROWSER_TESTS=1 QASE_WEBKIT_TESTS=1 NODE_ENV=test
 * QASE_BROWSER_ALLOWED_PRIVATE_HOSTS=127.0.0.1
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { launchTestBrowser, wantsWebKit } from '../testing/testBrowser.js';
import { validateLazyLoading, LAZY_STATUSES, lazyToClassificationInputs } from './lazyLoading.js';

function lazyPage({ broken = true } = {}) {
	return `<!doctype html>
<html><head><meta charset="utf-8"><title>Lazy fixture</title></head>
<body style="margin:0">
  <main id="app">
    <img id="hero" src="/img.png" alt="hero">
    <div style="height: 2000px"></div>
    <img id="lazy-img" loading="lazy" src="/img.png" alt="deferred">
    <img id="data-img" data-src="/img.png" alt="data-src deferred">
    ${broken ? '<img id="broken-img" src="/missing.png" alt="broken">' : ''}
    <img id="never-src" alt="no source at all">
  </main>
</body></html>`;
}

/** Inline fixture: real PNG served, 404 for missing. */
async function startImageFixture() {
	const http = await import('node:http');
	const { PNG } = await import('pngjs');
	const png = new PNG({ width: 60, height: 40 });
	for (let i = 0; i < png.data.length; i += 4) {
		png.data[i] = 200; png.data[i + 1] = 120; png.data[i + 2] = 60; png.data[i + 3] = 255;
	}
	const pngBytes = PNG.sync.write(png);
	const server = http.createServer((req, res) => {
		if (req.url === '/img.png') {
			res.writeHead(200, { 'content-type': 'image/png' });
			res.end(pngBytes);
			return;
		}
		res.writeHead(404, { 'content-type': 'text/plain' });
		res.end('not found');
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	const base = `http://127.0.0.1:${server.address().port}`;
	return { url: (p) => base + p, close: () => new Promise(done => server.closeAllConnections?.() ?? server.close(done)) };
}

test('SF5 lazy-loading — real WebKit: deferred convention honored, broken and missing detected', { skip: !wantsWebKit }, async () => {
	const fixture = await startImageFixture();
	const browser = await launchTestBrowser();
	const page = await browser.newPage();
	try {
		const url = fixture.url('/');
		await page.goto(url, { waitUntil: 'domcontentloaded' });
		await page.setContent(lazyPage({ broken: true }));
		const report = await validateLazyLoading({ page, runtimeFacts: { browser: 'webkit', pageUrl: url }, scroll: false });
		// Honest expectation: hero loaded; lazy-img/data-img intentionally deferred
		// (off-screen); broken-img broken (real src, complete, 0 natural width — the
		// 404 load completes with 0 dims); never-src NOT_LOADING.
		const byId = Object.fromEntries(report.elements.map(e => [e.id, e]));
		assert.ok(byId.hero, 'hero read');
		assert.ok(['loaded', 'pending'].includes(byId.hero.status), `hero honest: ${byId.hero.status}`);
		// WebKit-GTK MiniBrowser eagerly fetches loading="lazy" images with a real
		// src (honest capability difference vs Safari on macOS) — both outcomes
		// are non-defects; the assertion accepts either.
		assert.ok([LAZY_STATUSES.INTENTIONALLY_DEFERRED, LAZY_STATUSES.LOADED, LAZY_STATUSES.PENDING, LAZY_STATUSES.LOADED_ON_APPROACH].includes(byId['lazy-img'].status), `lazy-img: ${byId['lazy-img'].status}`);
		// data-src convention with no materialized src: pending (visible, awaiting
		// src) or deferred — both honest non-defect states, never a finding.
		assert.ok([LAZY_STATUSES.INTENTIONALLY_DEFERRED, LAZY_STATUSES.PENDING].includes(byId['data-img'].status), `data-img: ${byId['data-img'].status}`);
		assert.equal(byId['broken-img'].status, LAZY_STATUSES.BROKEN_ON_APPROACH, `broken-img: ${byId['broken-img'].status}`);
		assert.equal(byId['never-src'].status, LAZY_STATUSES.NOT_LOADING, `never-src: ${byId['never-src'].status}`);
		assert.equal(report.status, 'has-defect-candidates');
		// Intentionally deferred and pending never become inputs:
		const inputs = lazyToClassificationInputs(report);
		const kinds = inputs.map(i => i.defectKind).sort();
		assert.ok(kinds.includes('lazy-content-missing'));
		assert.ok(kinds.includes('broken-media'));
		assert.ok(!kinds.includes('deferred'));
	} finally {
		await page.close().catch(() => {});
		await browser.close().catch(() => {});
		await fixture.close();
	}
});

test('SF5 lazy-loading — real WebKit: approach scroll loads deferred image on approach', { skip: !wantsWebKit }, async () => {
	const fixture = await startImageFixture();
	const browser = await launchTestBrowser();
	const page = await browser.newPage();
	try {
		const url = fixture.url('/');
		await page.goto(url, { waitUntil: 'domcontentloaded' });
		await page.setContent(lazyPage({ broken: true }));
		const report = await validateLazyLoading({ page, runtimeFacts: { browser: 'webkit', pageUrl: url }, scroll: true });
		const byId = Object.fromEntries(report.elements.map(e => [e.id, e]));
		// After scrolling one viewport the lazy-img (loading=lazy) should resolve
		// to loaded-on-approach (or loaded) — never a defect candidate.
		const lazyImg = byId['lazy-img'];
		assert.ok(lazyImg, 'lazy-img present after scroll');
		assert.ok([LAZY_STATUSES.LOADED_ON_APPROACH, LAZY_STATUSES.LOADED, LAZY_STATUSES.PENDING].includes(lazyImg.status), `lazy-img after approach: ${lazyImg.status}`);
		const inputs = lazyToClassificationInputs(report);
		for (const input of inputs) {
			assert.ok(['lazy-content-missing', 'broken-media'].includes(input.defectKind));
		}
		assert.ok(report.reproduction.length >= 2);
	} finally {
		await page.close().catch(() => {});
		await browser.close().catch(() => {});
		await fixture.close();
	}
});
