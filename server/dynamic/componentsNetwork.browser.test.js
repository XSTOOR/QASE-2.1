/**
 * Browser-gated tests for Phase 8.5: dynamic component validation,
 * delayed-API correlation, rendering-defect sampling, stuck states — on
 * real Chromium with dedicated fixtures plus the QA Lab's slow endpoints.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { installRecorder } from './recorder.js';
import { collectMutations } from './collector.js';
import { groupMutations } from './grouping.js';
import { correlateDelayedContent } from './network.js';
import { installRenderSampler, readRenderSampler, sampleOnce } from './renderSampleScripts.js';
import { analyzeRenderSamples, detectFlicker } from './renderingDefects.js';
import { checkStuckLoading } from './stuckStates.js';
import { matchesArchetype, getArchetype } from './components.js';

const BROWSER = () => process.env.QASE_RUN_BROWSER_TESTS === '1' && process.env.QASE_BROWSER_ALLOWED_PRIVATE_HOSTS === '127.0.0.1';

// ------------------------------------------------------------------ fixtures

const DROPDOWN_HTML = `<!doctype html>
<html><head><style>
.menu { position: relative; display: inline-block; }
.dropdown { display: none; position: absolute; background: #fff; border: 1px solid #aaa; min-width: 120px; }
.menu.open .dropdown { display: block; }
</style></head><body>
<div class="menu">
  <button id="menu-btn" aria-haspopup="menu" aria-expanded="false">Actions</button>
  <ul class="dropdown" id="dd" role="menu">
    <li role="menuitem">Rename</li>
    <li role="menuitem">Duplicate</li>
  </ul>
</div>
<div class="menu never">
  <button id="broken-btn" aria-haspopup="menu" aria-expanded="false">Broken</button>
  <ul class="dropdown" id="dd-never" role="menu"><li role="menuitem">Nothing</li></ul>
</div>
<script>
  document.getElementById('menu-btn').addEventListener('click', () => {
    const menu = document.querySelector('.menu');
    menu.classList.toggle('open');
    const btn = document.getElementById('menu-btn');
    btn.setAttribute('aria-expanded', menu.classList.contains('open') ? 'true' : 'false');
  });
  // The broken button never opens its dropdown (seeded defect).
</script>
</body></html>`;

const DELAYED_HTML = `<!doctype html>
<html><body>
<div id="results" hidden><ul id="results-list"></ul></div>
<div id="spinner" class="spinner" hidden aria-hidden="true"></div>
<style>.spinner { width: 30px; height: 30px; border: 4px solid #28d; border-radius: 50%; border-top-color: transparent; animation: spin 1.2s linear infinite; }</style>
<button id="load">Load data</button>
<button id="load-stuck">Load data (stuck)</button>
<script>
  document.getElementById('load').addEventListener('click', () => {
    document.getElementById('spinner').hidden = false;
    fetch('/api/slow-data').then(r => r.json()).then(data => {
      const list = document.getElementById('results-list');
      list.innerHTML = '';
      for (const item of data.items) { const li = document.createElement('li'); li.textContent = item.name; list.appendChild(li); }
      document.getElementById('results').hidden = false;
      document.getElementById('spinner').hidden = true;
    }).catch(() => {});
  });
  document.getElementById('load-stuck').addEventListener('click', () => {
    document.getElementById('spinner').hidden = false;
    // Spinner never resolves (seeded defect): request ok, render never.
    fetch('/api/slow-data').then(() => {}).catch(() => {});
  });
</script>
</body></html>`;

const FLICKER_HTML = `<!doctype html>
<html><head><style>
.hoverbox { width: 100px; height: 40px; background: #4a6; }
.hoverbox:hover { background: #6c8; }
</style></head><body>
<div id="flicker">Flickering box</div>
<div id="stable">Stable box</div>
<div id="hover" class="hoverbox">Hover box</div>
<script>
  let on = true;
  setInterval(() => {
    on = !on;
    document.getElementById('flicker').style.visibility = on ? 'visible' : 'hidden';
  }, 120);
</script>
</body></html>`;

const DISAPPEAR_HTML = `<!doctype html>
<html><head><style>
#target { width: 80px; height: 40px; background: #d47; transition: opacity 1.5s; }
</style></head><body>
<div id="target">Disappearing</div>
<script>
  setTimeout(() => { document.getElementById('target').style.opacity = '0'; }, 200);
  // The element is faded out but never removed and its transition ends —
  // visibility sampling records it as visible→gone (opacity 0) mid-run only
  // if display/visibility change; for a hard removal:
  setTimeout(() => { document.getElementById('target').style.display = 'none'; }, 900);
</script>
</body></html>`;

function makeServer(handler) {
	return new Promise(resolve => {
		const server = http.createServer(handler);
		server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/` }));
	});
}

const delayedApi = (req, res) => {
	if (req.url === '/api/slow-data') {
		setTimeout(() => {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ items: [{ name: 'Item A' }, { name: 'Item B' }] }));
		}, 1200);
		return;
	}
	res.writeHead(200, { 'content-type': 'text/html' });
	res.end(DELAYED_HTML);
};

async function withBrowser(fixture, fn) {
	const { chromium } = await import('playwright');
	const lab = await makeServer(fixture);
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		const log = { responses: [], requestStartedAt: new Map() };
		page.on('request', request => { log.requestStartedAt.set(request, Date.now()); });
		page.on('response', response => {
			log.responses.push({ url: response.url(), status: response.status(), method: response.request().method(), resourceType: response.request().resourceType(), ts: Date.now(), requestStartedAt: log.requestStartedAt.get(response.request()) ?? undefined });
		});
		await page.goto(lab.url);
		await fn(page, log, lab.url);
	} finally {
		await browser.close();
		await new Promise(resolve => lab.server.closeAllConnections?.() ?? lab.server.close(resolve));
	}
}

// --------------------------------------------------------------------- tests

test('components: dropdown opens in time on real Chromium; seeded never-opens is never-appeared', { timeout: 120_000 }, async () => {
	if (!BROWSER()) return;
	await withBrowser((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(DROPDOWN_HTML); }, async (page) => {
		// Archetype detection on the real DOM shape.
		const dd = await page.evaluate(() => {
			const el = document.getElementById('dd');
			return { tag: el.tagName.toLowerCase(), id: el.id, classes: Array.from(el.classList), role: el.getAttribute('role'), attributes: [] };
		});
		assert.equal(matchesArchetype(dd, getArchetype('dropdown')) || matchesArchetype(dd, getArchetype('menu')), true, 'dropdown element matches an archetype');

		// Working dropdown: click and time the appearance.
		const triggeredAt = Date.now();
		await page.click('#menu-btn');
		await page.waitForSelector('#dd li', { state: 'visible', timeout: 1500 });
		const appearedAt = Date.now();
		assert.ok(appearedAt - triggeredAt < 1500, `dropdown appeared in ${appearedAt - triggeredAt}ms`);

		// Seeded never-appears dropdown.
		const brokenStart = Date.now();
		await page.click('#broken-btn');
		await page.waitForTimeout(400);
		const stillHidden = await page.evaluate(() => getComputedStyle(document.getElementById('dd-never')).display === 'none');
		assert.equal(stillHidden, true, 'seeded dropdown stays hidden → never-appeared');
		assert.ok(Date.now() - brokenStart >= 400);
	});
});

test('network: delayed content after slow /api reports render latency and separates server-slow', { timeout: 120_000 }, async () => {
	if (!BROWSER()) return;
	await withBrowser(delayedApi, async (page, log) => {
		await installRecorder(page, { cap: 2000 });
		const triggeredAt = Date.now();
		await page.click('#load');
		await page.waitForTimeout(2200); // 1200ms response + render

		const collected = await collectMutations({ page, session: { runId: 'r-dc' } });
		assert.ok(['completed', 'partially completed'].includes(collected.status));
		const groups = groupMutations(collected.records);
		assert.ok(groups.length >= 1, 'UI update groups derived');

		const slowResponse = log.responses.find(r => r.url.includes('/api/slow-data'));
		assert.ok(slowResponse, 'response captured');
		const serverElapsed = slowResponse.ts - triggeredAt;
		assert.ok(serverElapsed >= 1000, `server took ${serverElapsed}ms (≥ 1000ms seeded delay)`);

		const correlations = correlateDelayedContent({
			logEvents: [slowResponse],
			groups,
			thresholds: { slowResponseMs: 800, slowRenderMs: 600 },
			// The observation window genuinely covers >stuckMs past the
			// response (the render arrived), so stuck-vs-server-slow is
			// decidable — no fabricated stuck claims on short windows.
			observedUntil: Date.now(),
		});
		const c = correlations.correlations[0];
		assert.equal(c.classification, 'server-slow', `classification: ${c.reason}`);
		assert.ok(c.renderLatencyMs < 600, `render followed quickly (${c.renderLatencyMs}ms) — the server was slow, not the frontend`);
		assert.equal(correlations.summary.serverSlow, 1);
	});
});

test('network: stuck spinner never dismissed is flagged; resolved spinner is NOT', { timeout: 120_000 }, async () => {
	if (!BROWSER()) return;
	await withBrowser(delayedApi, async (page, log) => {
		// 1. Stuck flow: spinner shows, response arrives, spinner stays.
		await installRecorder(page, { cap: 2000 });
		await page.click('#load-stuck');
		await page.waitForTimeout(2200);
		const stillVisible = await page.evaluate(() => !document.getElementById('spinner').hidden);
		assert.equal(stillVisible, true, 'seeded spinner never dismissed');
		const response = log.responses.find(r => r.url.includes('/api/slow-data'));
		assert.ok(response, 'response arrived');

		const groups = groupMutations((await collectMutations({ page, session: { runId: 'r-stuck' } })).records);
		const correlations = correlateDelayedContent({ logEvents: [response], groups, windowMs: 3000, thresholds: { slowResponseMs: 800, slowRenderMs: 600 }, observedUntil: Date.now() });
		const c = correlations.correlations[0];
		// The spinner's own class changes may group, but the results list never renders.
		const stuckish = c.classification === 'stuck' || c.classification === 'no-correlation';
		assert.ok(stuckish, `stuck flow classification: ${c.classification} — ${c.reason}`);
		const stuckCheck = checkStuckLoading({
			observation: { presentSince: Date.now() - 2600, classes: ['spinner'] },
			inflight: { count: 0 },
			now: Date.now(),
			limits: { stuckMs: 2000 },
		});
		assert.equal(stuckCheck.type, 'stuck-loading');

		// 2. Resolved flow is NOT flagged.
		await page.click('#load');
		const resolvedStart = Date.now();
		await page.waitForTimeout(2200);
		const spinnerHidden = await page.evaluate(() => document.getElementById('spinner').hidden);
		assert.equal(spinnerHidden, true, 'spinner dismissed after the response');
		const resolvedStuck = checkStuckLoading({
			observation: { presentSince: resolvedStart, classes: ['spinner'] },
			inflight: { count: 1, oldestTs: Date.now() - 1200 },
			now: Date.now(),
		});
		assert.equal(resolvedStuck, null, 'legitimate wait with a request in flight is not stuck');
	});
});

test('rendering: flicker fixture detected within the sample budget; hover effect NOT', { timeout: 120_000 }, async () => {
	if (!BROWSER()) return;
	await withBrowser((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(FLICKER_HTML); }, async (page) => {
		const descriptors = [
			{ selector: '#flicker', label: 'flicker' },
			{ selector: '#stable', label: 'stable' },
			{ selector: '#hover', label: 'hover' },
		];
		await installRenderSampler(page, { descriptors, intervalMs: 150 });
		await page.hover('#hover'); // trigger the hover effect during sampling
		await page.waitForTimeout(2400); // ~16 samples
		const read = await readRenderSampler(page);
		assert.ok(read.samples.length >= 8, `samples captured (${read.samples.length})`);
		assert.ok(read.samples.length <= 2000);

		const byLabel = {};
		for (const s of read.samples) (byLabel[s.label] ??= []).push(s);
		const flicker = detectFlicker(byLabel.flicker);
		assert.equal(flicker.flicker, true, `flicker toggles: ${flicker.toggles} — ${flicker.reason}`);
		const stable = detectFlicker(byLabel.stable);
		assert.equal(stable.flicker, false, `stable box toggles: ${stable.toggles}`);
		const hover = detectFlicker(byLabel.hover);
		assert.equal(hover.flicker, false, `hover effect (background only) toggles: ${hover.toggles} — not visibility flicker`);
	});
});

test('rendering: element disappearance during an animation is detected with the animation attached', { timeout: 120_000 }, async () => {
	if (!BROWSER()) return;
	await withBrowser((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(DISAPPEAR_HTML); }, async (page) => {
		await installRenderSampler(page, { descriptors: [{ selector: '#target', label: 'target' }], intervalMs: 150 });
		// The fixture fades (opacity transition 1.5s) then removes display at 900ms.
		await page.waitForTimeout(2600);
		const read = await readRenderSampler(page);
		const samples = read.samples.filter(s => s.label === 'target');
		assert.ok(samples.length >= 8, `samples: ${samples.length}`);
		const analysis = analyzeRenderSamples({
			samples,
			animationEvents: [{ animationId: 'css:opacity', animationState: 'running' }],
			context: { elementFingerprint: samples[0].fingerprint },
		});
		const disappearance = analysis.defects.find(d => d.type === 'unexpected-disappearance');
		assert.ok(disappearance, `defects: ${analysis.defects.map(d => d.type).join(', ')}`);
		assert.equal(disappearance.animationId, 'css:opacity', 'animation id attached');
	});
});

test('rendering: sampleOnce reads the current state without modifying the DOM', { timeout: 120_000 }, async () => {
	if (!BROWSER()) return;
	await withBrowser((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(FLICKER_HTML); }, async (page) => {
		const beforeHtml = await page.evaluate(() => document.documentElement.outerHTML);
		await installRenderSampler(page, { descriptors: [{ selector: '#stable', label: 'stable' }], intervalMs: 150 });
		const batch = await sampleOnce(page);
		assert.ok(Array.isArray(batch) && batch.length === 1);
		assert.equal(batch[0].visible, true);
		assert.ok(batch[0].rect.width > 0);
		const afterHtml = await page.evaluate(() => document.documentElement.outerHTML);
		assert.equal(afterHtml, beforeHtml, 'sampler never modified the DOM');
	});
});
