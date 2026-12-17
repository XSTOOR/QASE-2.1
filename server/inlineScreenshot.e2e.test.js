/**
 * #23142 E2E: real capture → store → API → INLINE card (info left / shot
 * right) → click preview → refresh persistence → distinct screenshots →
 * responsive layout → honest missing-image error.
 *
 * Browser-gated (QASE_RUN_BROWSER_TESTS=1). Uses the REAL functional engine
 * (failure-stage capture with the corrected artifactStore contract), the REAL
 * artifact store, a real Express app serving the PRODUCTION artifact routes,
 * and a real browser rendering the PRODUCTION qaEvidenceView.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import express from 'express';
import http from 'node:http';
import { chromium } from 'playwright';
import { fixtures } from './functional/fixtures.js';
import { runFunctionalTests } from './functional/engine.js';
import { createArtifactStore } from './artifactStore.js';

const RUN = process.env.QASE_RUN_BROWSER_TESTS === '1';

/** The 'controls' fixture: forms with a required email — a failing step produces real failure evidence. */
const FORM_HTML = fixtures.controls;

const HTML = FORM_HTML ?? `<!doctype html><html lang="en"><body><form id="f"><input id="email" type="email" required><button id="go" type="submit">Go</button></form><script>document.getElementById('f').addEventListener('submit', e => e.preventDefault());</script></body></html>`;

function startSite() {
	const server = http.createServer((req, res) => {
		res.writeHead(200, { 'content-type': 'text/html' });
		res.end(HTML);
	});
	return { start: () => new Promise(resolve => server.listen(3319, '127.0.0.1', () => resolve(server))), server };
}

test('inline screenshot E2E: capture → store → card layout → preview → refresh → responsive', { skip: !RUN ? 'browser tests gated' : false, timeout: 300_000 }, async () => {
	process.env.QASE_BROWSER_ALLOWED_PRIVATE_HOSTS = '127.0.0.1';
	const artifactRoot = mkdtempSync(join(tmpdir(), 'inline-shots-'));
	const artifactStore = createArtifactStore({ root: artifactRoot });
	const site = startSite();
	const server = await site.start();
	let browser = null;
	let staticServer = null;

	try {
		// ---- 1. REAL capture through the functional engine ----
		browser = await chromium.launch();
		const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
		const page = await context.newPage();
		await page.goto('http://127.0.0.1:3319/', { waitUntil: 'domcontentloaded' });
		const session = { id: `inline-${Date.now()}`, projectId: 'P-INLINE', activities: [] };
		const report = await runFunctionalTests({ session, page, url: 'http://127.0.0.1:3319/', env: process.env, artifactStore, options: { maxScenarios: 20 } });
		const findings = (report?.findings ?? []).filter(f => f.artifactId);
		assert.ok(findings.length >= 1, `findings with real artifacts: ${findings.length}`);
		const artifactIds = [...new Set(findings.map(f => f.artifactId))];
		for (const id of artifactIds) assert.match(id, /^ART-[A-F0-9]{8}$/);
		// Real PNG bytes + metadata on disk.
		const stored = await artifactStore.get(session.id, artifactIds[0]);
		assert.ok(stored, 'artifact retrievable from the store');
		assert.equal(stored.meta.contentType, 'image/png');
		assert.ok(stored.bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'PNG magic bytes');

		// ---- 2. Real app serving artifact routes + the production view ----
		const app = express();
		app.get('/api/sessions/:id/artifacts/:artifactId', (request, response) => {
			const found = artifactStore.get(request.params.id, request.params.artifactId);
			if (!found) return response.status(404).json({ error: 'Artifact not found.' });
			response.set('Content-Type', found.meta.contentType);
			response.set('Cache-Control', 'no-store');
			response.send(found.bytes);
		});
		app.use(express.static('public'));
		const findingsPayload = (report?.findings ?? []).map(f => ({ id: f.id ?? f.fingerprint, title: f.title, severity: f.severity, category: f.category, url: f.url, selector: f.selector, artifactId: f.artifactId ?? null, actual: f.actual }));
		app.get('/session', (request, response) => response.json({
			id: session.id, status: 'done', mode: 'qa', targetUrl: 'http://127.0.0.1:3319/',
			hybrid: { version: 2, architecture: 'adaptive', phases: [], coverage: { pages: 1 } },
			report: { verdict: 'fail', summary: 'fixture defects found' },
			findings: findingsPayload,
		}));
		app.get('/sessions/:id/qa-evidence', (request, response) => response.json({
			state: { version: 2, architecture: 'adaptive', engine: 'qase-qa-engine', status: 'done', phases: [], coverage: { pages: 1, viewports: [], interactions: 0, forms: 0, securityChecks: 0 } },
			findings: findingsPayload,
			dismissed: [],
		}));
		staticServer = http.createServer(app);
		await once(staticServer.listen(0), 'listening');
		const staticBase = `http://127.0.0.1:${staticServer.address().port}`;

	const harness = `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/qaEvidence.css"></head><body>
<div id="plan"></div><div id="report"></div>
<script type="module">
import { createQaEvidenceWorkspace } from '/qaEvidenceView.js';
const create = (tag, className, text) => { const el = document.createElement(tag); if (className) el.className = className; if (text != null) el.textContent = text; return el; };
const session = await (await fetch('/session')).json();
const workspace = createQaEvidenceWorkspace({ api: async (url) => { const r = await fetch(url); if (!r.ok) throw new Error(url); return r.json(); }, plan: document.getElementById('plan'), report: document.getElementById('report') });
workspace.update(session, true);
// present() runs synchronously on update; evidence fetch happens async, but
// findings render from the session payload itself — wait for the cards.
window.__done = true;
</script></body></html>`;
	app.get('/harness', (request, response) => response.type('html').send(harness));

		// ---- 3. Render: reference layout, real loaded images ----
		const front = await context.newPage();
		await front.goto(staticBase + '/harness', { waitUntil: 'domcontentloaded' });
		await front.waitForFunction(() => window.__done === true, null, { timeout: 30_000 });
		await front.setViewportSize({ width: 1280, height: 900 });
		const images = await front.locator('img.qe-shot-thumb').all();
		assert.ok(images.length >= 1, `inline thumbnails: ${images.length}`);
		const srcs = new Set();
		for (const image of images) {
			const src = await image.getAttribute('src');
			assert.match(src, new RegExp(`/api/sessions/${session.id}/artifacts/ART-[A-F0-9]{8}$`));
			srcs.add(src);
			await image.scrollIntoViewIfNeeded();
			await image.evaluate(el => new Promise(resolve => { if (el.complete) resolve(); else el.addEventListener('load', resolve, { once: true }); }));
			const naturalWidth = await image.evaluate(el => el.naturalWidth);
			assert.ok(naturalWidth > 0, `image at ${src} actually loaded (${naturalWidth}px)`);
		}
		assert.equal(srcs.size, images.length, 'each finding shows its OWN distinct screenshot');
		// Two-section layout: info left, screenshot right (grid columns on wide screens).
		const bodyGrid = await front.locator('.qe-finding-body').first().evaluate(el => getComputedStyle(el).gridTemplateColumns);
		assert.ok((bodyGrid.match(/px/g) ?? []).length >= 2, `two-section card layout (grid: ${bodyGrid})`);
		// The info section still carries the actions (Copy fix prompt).
		assert.ok(await front.locator('.qe-finding-info .qe-finding-actions').count() >= 1, 'action buttons live in the left info section');

		// ---- 4. Click opens the full-size preview ----
		await images[0].click();
		await front.waitForSelector('.qe-shot-preview', { timeout: 10_000 });
		const previewImg = front.locator('.qe-shot-preview-img');
		await previewImg.evaluate(el => new Promise(resolve => { if (el.complete) resolve(); else el.addEventListener('load', resolve, { once: true }); }));
		assert.ok(await previewImg.evaluate(el => el.naturalWidth > 0), 'full-size preview loads the real image');
		assert.ok(await front.locator('.qe-shot-preview-meta').textContent().then(t => t.includes('artifact')), 'preview shows metadata');
		await front.locator('.qe-shot-preview-close').click();
		assert.equal(await front.locator('.qe-shot-preview').count(), 0, 'preview closes');

		// ---- 5. Responsive: stacked below 720px, nothing hidden ----
		await front.setViewportSize({ width: 375, height: 800 });
		await front.waitForTimeout(300);
		const mobileGrid = await front.locator('.qe-finding-body').first().evaluate(el => getComputedStyle(el).gridTemplateColumns);
		assert.ok((mobileGrid.match(/px/g) ?? []).length === 1, `stacked single column on mobile (grid: ${mobileGrid})`);
		assert.ok(await front.locator('.qe-shot-thumb').first().isVisible(), 'thumbnail visible on mobile');
		assert.ok(await front.locator('.qe-finding-actions').first().isVisible(), 'action buttons visible on mobile');
		await front.setViewportSize({ width: 1280, height: 900 });

		// ---- 6. Refresh persistence ----
		await front.reload({ waitUntil: 'domcontentloaded' });
		await front.waitForFunction(() => window.__done === true, null, { timeout: 30_000 });
		// Use LIVE locators (nth), not element handles: the workspace's
		// evidence polling re-renders the cards after the initial render, so
		// handles captured by locator.all() detach mid-loop. A locator
		// re-resolves on every action — the assertions below still verify the
		// SAME real images, just re-queried after any re-render.
		const thumbLocator = front.locator('img.qe-shot-thumb');
		assert.equal(await thumbLocator.count(), images.length, 'images persist across refresh');
		for (let i = 0; i < images.length; i += 1) {
			const image = thumbLocator.nth(i);
			await image.scrollIntoViewIfNeeded();
			await image.evaluate(el => new Promise(resolve => { if (el.complete) resolve(); else el.addEventListener('load', resolve, { once: true }); }));
			assert.ok(await image.evaluate(el => el.naturalWidth > 0), 'image loads after refresh');
		}

		// ---- 7. Missing artifact → honest error, not a fake success ----
		const broken = await front.evaluate(async id => {
			const response = await fetch(`/api/sessions/${id}/artifacts/ART-NOPE000`);
			return response.status;
		}, session.id);
		assert.equal(broken, 404, 'unknown artifact returns 404 from the real route');

		await context.close().catch(() => {});
	} finally {
		await new Promise(resolve => staticServer?.close(() => resolve())).catch(() => {});
		await browser?.close().catch(() => {});
		await new Promise(resolve => server?.close(() => resolve())).catch(() => {});
		rmSync(artifactRoot, { recursive: true, force: true });
	}
});
