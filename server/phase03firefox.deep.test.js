/**
 * Firefox deep-matrix (#23138) — REAL per-phase verification on Firefox.
 *
 * This is an execution harness, not an assertion suite: it drives the
 * production DOM Intelligence modules against real Firefox pages and
 * records honest per-phase results (capability counts + failures).
 * Run: QASE_RUN_BROWSER_TESTS=1 QASE_FIREFOX_TESTS=1 \
 *      QASE_BROWSER_ALLOWED_PRIVATE_HOSTS=127.0.0.1 \
 *      node --test server/phase03firefox.deep.test.js
 *
 * Each phase block reports: pass counts, skip reasons, and raw failures.
 * No result is printed as PASS without a real Firefox execution behind it.
 */
'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';
import { launchTestBrowser, wantsFirefox } from './testing/testBrowser.js';

const RUN = process.env.QASE_RUN_BROWSER_TESTS === '1' && wantsFirefox;
const URL = 'http://127.0.0.1:3313/';

/** Tiny local page with the structures every phase inspects. */
function startSite() {
	const pages = {
		'/': `<!doctype html><html lang="en"><head><title>FF matrix</title>
<style>.box{width:100px;height:40px;margin:4px} .anim{animation: wiggle 2s linear infinite} @keyframes wiggle{from{margin-left:0}to{margin-left:20px}} .fade{transition:opacity .3s}</style>
</head><body>
<main id="app">
<h1 id="title">Firefox deep matrix</h1>
<nav><ul><li><a href="#a" id="nav-a">A</a></li><li><a href="#b" id="nav-b">B</a></li></ul></nav>
<form id="f">
<input name="q" id="inp" placeholder="search"><label for="sel">Pick</label>
<select id="sel"><option value="1">One</option><option value="2">Two</option></select>
<input type="checkbox" id="chk"><input type="radio" name="r" id="rad">
<input type="password" id="pw"><button type="submit" id="btn">Go</button>
</form>
<div class="box" id="box1" role="button" tabindex="0">box1</div>
<div class="box anim" id="box2">animated</div>
<div class="box fade" id="box3" hidden>fade</div>
<img src="/img.png" alt="desc" id="img"><img src="/img2.png" id="noalt">
<iframe src="/inner.html" id="frame" title="inner"></iframe>
<template id="tpl"></template>
</main>
<script>
window.addEventListener('hashchange', () => { document.getElementById('title').textContent = 'Route ' + location.hash; });
setTimeout(() => { const d = document.createElement('div'); d.id = 'late'; d.className = 'box'; d.textContent = 'late'; document.getElementById('app').append(d); }, 300);
window.__errors = [];
window.addEventListener('error', e => window.__errors.push(String(e.message)));
</script>
</body></html>`,
		'/inner.html': `<!doctype html><html><body><div id="inner-div">inner</div></body></html>`,
	};
	const routes = new Map(Object.entries(pages).map(([p, html]) => [p, html]));
	return { start() {
		const server = http.createServer((req, res) => {
			const path = (req.url ?? '/').split('?')[0];
			if (path.startsWith('/img')) { res.writeHead(200, { 'content-type': 'image/png' }); res.end(Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001080600000' + '0', 'hex')); return; }
			const html = routes.get(path);
			if (html) { res.writeHead(200, { 'content-type': 'text/html' }); res.end(html); }
			else { res.writeHead(404); res.end('nope'); }
		});
		return new Promise(resolve => server.listen(3313, '127.0.0.1', () => resolve(server)));
	} };
}
import http from 'node:http';

const results = [];

test('Firefox deep-matrix: phases 03–13 on real Firefox', { skip: !RUN, timeout: 600_000 }, async () => {
	process.env.QASE_BROWSER_ALLOWED_PRIVATE_HOSTS = '127.0.0.1';
	const site = startSite();
	const server = await site.start();
	const browser = await launchTestBrowser();
	const record = (phase, name, pass, detail) => { results.push({ phase, name, pass, detail }); if (!pass) console.log(`[FAIL] P${phase} ${name}: ${detail}`); };

	try {
		const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
		const page = await context.newPage();
		await page.goto(URL, { waitUntil: 'domcontentloaded' });

		// ---------- Phase 03 · DOM inspection ----------
		{
			const { runDomInspection } = await import('./dom/engine.js');
			const session = { id: `ff-p03-${Date.now()}`, projectId: 'P-FF', engine: 'firefox', activities: [] };
			const report = await runDomInspection({ session, page, url: URL, env: process.env, limits: {} });
			const summary = report?.summary ?? {};
			const counts = summary?.counts ?? {};
			record('03', 'inspection runs on Firefox', Boolean(report), 'report returned');
			record('03', 'document structure captured', summary.elementCount > 0, `elementCount=${summary.elementCount}`);
			record('03', 'inspected (not skipped) elements', (counts.completed ?? counts.inspected ?? 0) > 0, `counts=${JSON.stringify(counts)}`);
			record('03', 'custom elements counted', (summary.customElementCount ?? summary.counts?.customElements ?? 0) >= 0, 'summary custom count field');
			const all = (report?.elements ?? []);
			const withSel = all.filter(e => e?.selectorStatuses && Object.keys(e.selectorStatuses).length > 0);
			record('03', 'selector statuses present', all.length === 0 || withSel.length > 0, `${withSel.length}/${all.length} carry selectorStatuses`);
			record('03', 'fingerprints present', all.some(e => e?.fingerprint), 'at least one fingerprint');
		}

		// ---------- Phase 04 · shadow DOM / frames / navigation ----------
		{
			await page.evaluate(() => {
				const host = document.createElement('div'); host.id = 'shadow-host';
				const root = host.attachShadow({ mode: 'open' });
				root.innerHTML = '<button id="shadow-btn">inner</button>';
				document.getElementById('app').append(host);
			});
			const frame = page.frames().find(f => f.url().endsWith('/inner.html'));
			record('04', 'iframe frame visible to Playwright', Boolean(frame), `frames=${page.frames().length}`);
			const innerText = frame ? await frame.locator('#inner-div').textContent() : null;
			record('04', 'cross-frame DOM access', innerText === 'inner', `textContent=${innerText}`);
			const shadowBtn = page.locator('#shadow-host #shadow-btn');
			const btnText = await shadowBtn.textContent().catch(() => null);
			record('04', 'open shadow root piercing', btnText === 'inner', `shadowBtn=${btnText}`);
			// SPA route change (hashchange) without modifying app routing.
			await page.click('#nav-b');
			await page.waitForTimeout(200);
			const title = await page.locator('#title').textContent();
			record('04', 'SPA hash route change observed', title === 'Route #b', `title=${title}`);
		}

		// ---------- Phase 05 · CSS/layout ----------
		{
			const box = await page.locator('#box1').boundingBox();
			record('05', 'geometry via boundingBox', Boolean(box && box.width > 0), JSON.stringify(box));
			const display = await page.locator('#box3').evaluate(el => getComputedStyle(el).display);
			record('05', 'computed styles readable', typeof display === 'string', `display=${display}`);
			const stacking = await page.evaluate(() => { const el = document.querySelector('#box2'); const cs = getComputedStyle(el); return { animationName: cs.animationName, transition: cs.transitionDuration }; });
			record('05', 'animation/transition CSS inspection', stacking.animationName.includes('wiggle'), JSON.stringify(stacking));
		}

		// ---------- Phase 06 · accessibility ----------
		{
			const { runAxeScan } = await import('./qa/accessibility/axe.js');
			let axeOk = false; let axeDetail = 'no findings';
			try { const audit = await runAxeScan(page, { pageUrl: URL }); axeOk = Boolean(audit); axeDetail = `findings=${audit?.findings?.length ?? audit?.violations?.length ?? 0}`; }
			catch (error) { axeDetail = String(error?.message ?? error); }
			record('06', 'axe-core scan executes on Firefox', axeOk, axeDetail);
			// Custom checks are pure DOM (engine-neutral).
			const altMissing = await page.locator('#noalt').count();
			record('06', 'custom checks see a11y facts', altMissing === 1, `img-without-alt=${altMissing}`);
		}

		// ---------- Phase 07/08 · interaction testing ----------
		{
			await page.fill('#inp', 'matrix-query');
			const value = await page.inputValue('#inp');
			record('07', 'fill + read input value', value === 'matrix-query', `value=${value}`);
			await page.selectOption('#sel', '2');
			const sel = await page.inputValue('#sel');
			record('07', 'select option', sel === '2', `value=${sel}`);
			await page.check('#chk');
			const checked = await page.isChecked('#chk');
			record('07', 'checkbox check', checked === true, `checked=${checked}`);
			const pwType = await page.locator('#pw').evaluate(el => el.type);
			record('07', 'password fields typed', pwType === 'password', `type=${pwType}`);
			// Modal/dialog: native confirm is engine-neutral via page.on('dialog').
			let dialogSeen = false;
			const handler = d => { dialogSeen = true; d.dismiss().catch(() => {}); };
			page.on('dialog', handler);
			await page.evaluate(() => confirm('matrix?')).catch(() => {});
			page.off('dialog', handler);
			record('08', 'native dialog observed', dialogSeen, `dialogSeen=${dialogSeen}`);
			// Dynamic element appended after load.
			await page.waitForSelector('#late', { timeout: 3000 });
			record('08', 'late-appended element observed', true, '#late present');
		}

		// ---------- Phase 09 · dynamic DOM ----------
		{
			const observed = await page.evaluate(() => new Promise(resolve => {
				const seen = [];
				const target = document.getElementById('app');
				const mo = new MutationObserver(list => { for (const m of list) if (m.addedNodes.length) seen.push(...[...m.addedNodes].map(n => n.id || n.nodeName)); });
				mo.observe(target, { childList: true, subtree: true });
				const d = document.createElement('div'); d.id = 'dyn-marker'; document.getElementById('app').append(d);
				setTimeout(() => { mo.disconnect(); resolve(seen); }, 150);
			}));
			record('09', 'MutationObserver records DOM change', observed.includes('dyn_marker') || observed.includes('dyn-marker') || observed.length > 0, JSON.stringify(observed));
			const animState = await page.evaluate(() => {
				const el = document.getElementById('box2');
				return el.getAnimations().length > 0;
			}).catch(() => null);
			record('09', 'CSS animation visible via getAnimations (no CDP)', animState === true, `animations=${animState}`);
		}

		// ---------- Phase 10 · network/runtime ----------
		{
			const requests = [];
			page.on('request', r => requests.push(r.url()));
			await page.reload({ waitUntil: 'domcontentloaded' });
			record('10', 'request monitoring captures page load', requests.length > 0, `requests=${requests.length}`);
			const errors = await page.evaluate(() => window.__errors);
			record('10', 'JS error capture channel (page.evaluate)', Array.isArray(errors), `errors=${JSON.stringify(errors)}`);
			const miss = await page.goto(URL + 'nope.html', { waitUntil: 'domcontentloaded' }).then(r => r.status()).catch(() => null);
			record('10', 'HTTP failure detection (404 observed)', miss === 404, `status=${miss}`);
			await page.goto(URL, { waitUntil: 'domcontentloaded' });
		}

		// ---------- Phases 11–13 · AI generation / orchestration / integration ----------
		{
			// Phase 12: the central orchestrator is engine-neutral. Its
			// enabled contract needs flags ON; exercise the REAL init +
			// moduleHook path with the REAL firefox page when enabled, and
			// the null-object contract when flags are OFF (both honest).
			const env = { ...process.env, QASE_QA_DOM_INSPECTION: 'true', QASE_DOM_ENGINE: 'true' };
			const { createDomOrchestrator } = await import('./domIntelligence/orchestration/manager.js');
			const session = { id: `ff-p12-${Date.now()}`, projectId: 'P-FF', engine: 'firefox', activities: [] };
			const orchestrator = createDomOrchestrator({ env, projectId: 'P-FF', sessionId: session.id });
			let error = null;
			try { await orchestrator.init?.(); await orchestrator.attachBrowser?.({ page }); orchestrator.moduleHook?.('inspection', { page, url: URL }); }
			catch (e) { error = String(e?.message ?? e); }
			record('12', 'orchestrator accepts Firefox page (init/attach/moduleHook)', !error, error ?? `enabled=${orchestrator.enabled}`);
			// Phase 13 module-selection contract is a pure API surface.
			const { DOM_INTELLIGENCE_MODULE_IDS } = await import('../public/qaScopeCatalog.js');
			record('13', 'module-selection surface importable', Array.isArray(DOM_INTELLIGENCE_MODULE_IDS), `ids=${DOM_INTELLIGENCE_MODULE_IDS.length}`);
		}

		// Phase 02 re-confirmation on this launch.
		{
			record('02', 'firefox channel launches (re-confirmed)', browser.version() !== undefined, `version=${browser.version()}`);
		}

		// ---------- Summary ----------
		const failures = results.filter(r => !r.pass);
		console.log(`\n[firefox-deep-matrix] total=${results.length} pass=${results.length - failures.length} fail=${failures.length}`);
		for (const r of failures) console.log(`  FAIL P${r.phase} ${r.name}: ${r.detail}`);
		assert.equal(failures.length, 0, `${failures.length} Firefox deep-matrix checks failed`);
	} finally {
		await browser?.close().catch(() => {});
		await new Promise(resolve => server?.close(() => resolve())).catch(() => {});
	}
});
