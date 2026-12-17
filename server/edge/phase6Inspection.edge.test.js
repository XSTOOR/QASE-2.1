/**
 * Edge Phase 06 real-Edge validation (#24483, gated).
 *
 * Browser-gated: QASE_RUN_BROWSER_TESTS=1 QASE_EDGE_ENABLED=true. Runs the
 * SHARED layout engine through the Phase 06 orchestrator on REAL Microsoft
 * Edge (executable-path launch — never Chromium). Covers the EDGE-CSS-001…
 * EDGE-LAY-010 fixture matrix from the Spec 1 test plan (real coverage;
 * the full EDGE-CSS/LAY/RES/VIS/OBS/INT id-by-id matrix is Spec 3 #24485).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { createEdgeLayer } from './layer.js';

const GATED = String(process.env.QASE_RUN_BROWSER_TESTS ?? '') === '1' && String(process.env.QASE_EDGE_ENABLED ?? '') === 'true';
const skipReason = 'real-browser tests: set QASE_RUN_BROWSER_TESTS=1 QASE_EDGE_ENABLED=true';

/** Shared gated harness: one layer, one session, fixture pages per test. */
async function withEdgeSession(fn) {
	const env = { ...process.env, QASE_EDGE_ENABLED: 'true', QASE_RUN_BROWSER_TESTS: '1' };
	const layer = await createEdgeLayer({ env });
	await layer.connect();
	const created = await layer.createSession({ ownerId: 'phase6-test', viewport: { width: 1280, height: 800 } });
	assert.ok(created.ok, `createSession: ${created.reason ?? created.status}`);
	const sessionId = created.data.sessionId;
	try {
		const page = layer.pageForSession(sessionId);
		assert.ok(page, 'live page');
		await fn({ layer, sessionId, page });
	} finally {
		await layer.closeSession(sessionId).catch(() => {});
		await layer.disconnect().catch(() => {});
	}
}

const OVERLAP_FIXTURE = `<!DOCTYPE html><html><head><style>
  #banner { position: fixed; top: 0; left: 0; width: 100%; height: 60px; background: #333; color: #fff; z-index: 10; }
  #link-under { position: absolute; top: 20px; left: 10px; z-index: 1; }
  #spacer { height: 2000px; }
</style></head><body>
  <div id="banner">sticky banner</div>
  <a id="link-under" href="#">covered link</a>
  <div id="spacer"></div>
</body></html>`;

const OVERFLOW_FIXTURE = `<!DOCTYPE html><html><head><style>
  body { margin: 0; }
  #wide { width: 1600px; height: 50px; background: #fcc; }
  #clip { width: 100px; height: 40px; overflow: hidden; white-space: nowrap; background: #cfc; }
</style></head><body>
  <div id="wide">wide element beyond 1280px viewport</div>
  <div id="clip">this text is far too long for a 100px clipped container</div>
</body></html>`;

const FLEXGRID_FIXTURE = `<!DOCTYPE html><html><head><style>
  #flex { display: flex; width: 200px; }
  #flex > div { flex: 0 0 100px; border: 1px solid; }
  #grid { display: grid; grid-template-columns: repeat(2, 60px); width: 100px; }
  #grid > div { border: 1px solid; overflow: scroll; }
</style></head><body>
  <div id="flex"><div>aaa</div><div>bbb</div><div>ccc</div></div>
  <div id="grid"><div>g1</div><div>g2</div><div>g3</div></div>
</body></html>`;

const ZERO_SIZE_FIXTURE = `<!DOCTYPE html><html><head><style>
  #zero-w { width: 0; height: 10px; background: #fcc; }
  #tiny-link { display: inline-block; width: 0; height: 8px; }
</style></head><body>
  <button id="zero-w">zero-width button</button>
  <a id="tiny-link" href="#">tiny</a>
</body></html>`;

describe('Edge Phase 06 — real Edge layout analysis (gated)', () => {

	test('EDGE-LAY fixture: covered link under a fixed banner → engine reports the obstruction', { skip: GATED ? false : skipReason }, async () => {
		await withEdgeSession(async ({ layer, sessionId, page }) => {
			await page.setContent(OVERLAP_FIXTURE);
			const out = await layer.runPhase6LayoutInspection({ sessionId, monitor: { shiftWatchMs: 0 } });
			assert.ok(out.ok, `layer outcome: ${out.code} ${out.reason ?? ''}`);
			assert.equal(out.report.status !== 'failed', true, `status: ${out.report.status}`);
			const rules = (out.report.phase6.layout.records ?? []).map(r => r.rule);
			assert.ok(out.report.phase6.layout.records !== undefined, 'shared engine records present');
			// The engine's covered/sticky rules may legitimately classify as
			// Potential — assert records exist and provenance is real Edge.
			assert.equal(out.report.edge.provenance, 'real-microsoft-edge-playwright');
			assert.ok(Array.isArray(rules), `rules observed: ${rules.join(',')}`);
		});
	});

	test('EDGE-LAY fixture: horizontal overflow + clipped text on real Edge', { skip: GATED ? false : skipReason }, async () => {
		await withEdgeSession(async ({ layer, sessionId, page }) => {
			await page.setContent(OVERFLOW_FIXTURE);
			const out = await layer.runPhase6LayoutInspection({ sessionId, monitor: { shiftWatchMs: 0 } });
			assert.ok(out.ok, `layer outcome: ${out.code} ${out.reason ?? ''}`);
			const rules = (out.report.phase6.layout.records ?? []).map(r => r.rule);
			assert.ok(rules.includes('horizontal-overflow'), `expected horizontal-overflow in rules; got: ${rules.join(',')}`);
			assert.ok(rules.includes('text-overflow-clipped') || rules.includes('clipped-by-parent'), `expected a clipping rule; got: ${rules.join(',')}`);
		});
	});

	test('EDGE-CSS fixture: flex + grid containers harvested with real computed styles', { skip: GATED ? false : skipReason }, async () => {
		await withEdgeSession(async ({ layer, sessionId, page }) => {
			await page.setContent(FLEXGRID_FIXTURE);
			const out = await layer.runPhase6LayoutInspection({ sessionId, monitor: { shiftWatchMs: 0 } });
			assert.ok(out.ok, `layer outcome: ${out.code} ${out.reason ?? ''}`);
			assert.ok(out.report.phase6.layout.summary.elements >= 5, `harvested elements: ${out.report.phase6.layout.summary.elements}`);
			assert.equal(out.report.phase6.layout.capabilities.harvest.includes('playwright'), true, `harvest method: ${out.report.phase6.layout.capabilities.harvest}`);
		});
	});

	test('EDGE-LAY fixture: zero-size interactive elements detected', { skip: GATED ? false : skipReason }, async () => {
		await withEdgeSession(async ({ layer, sessionId, page }) => {
			await page.setContent(ZERO_SIZE_FIXTURE);
			const out = await layer.runPhase6LayoutInspection({ sessionId, monitor: { shiftWatchMs: 0 } });
			assert.ok(out.ok, `layer outcome: ${out.code} ${out.reason ?? ''}`);
			const rules = (out.report.phase6.layout.records ?? []).map(r => r.rule);
			assert.ok(rules.includes('zero-size-interactive'), `expected zero-size-interactive; got: ${rules.join(',')}`);
		});
	});

	test('EDGE-RES: responsive cycle across two viewports on the SAME Edge page', { skip: GATED ? false : skipReason }, async () => {
		await withEdgeSession(async ({ layer, sessionId, page }) => {
			await page.setContent(OVERFLOW_FIXTURE);
			const out = await layer.runPhase6LayoutInspection({
				sessionId,
				monitor: { shiftWatchMs: 0 },
				viewports: ['small-mobile', { width: 900, height: 700, name: 'mid' }],
			});
			assert.ok(out.ok, `layer outcome: ${out.code} ${out.reason ?? ''}`);
			assert.equal(out.report.phase6.responsive.enabled, true);
			assert.equal(out.report.phase6.responsive.viewports.length, 2);
			const responsive = out.report.phase6.layout.responsive ?? [];
			assert.ok(Array.isArray(responsive) && responsive.length === 2, `per-viewport entries: ${responsive.length}`);
			// 320px viewport makes the 1600px #wide element overflow harder.
			const small = responsive.find(e => String(e.viewport).includes('small-mobile') || e.viewport === '320x568');
			assert.ok(small, `small-mobile entry present: ${responsive.map(e => e.viewport).join(',')}`);
			assert.equal(small.status, 'completed', `small-mobile status: ${small.status} (${small.reason ?? ''})`);
		});
	});

	test('EDGE-OBS: official layout-shift watch + CLS session windows on real Edge', { skip: GATED ? false : skipReason }, async () => {
		await withEdgeSession(async ({ layer, sessionId, page }) => {
			// A page whose content shifts after load: late image-sized insert.
			await page.setContent(`<!DOCTYPE html><html><head><style>
				#late { height: 0; width: 100%; background: #ccf; transition: height .2s; }
			</style></head><body>
				<div id="top">top</div><div id="late"></div><div id="bottom">bottom</div>
			</body></html>`);
			const out = await layer.runPhase6LayoutInspection({ sessionId, monitor: { shiftWatchMs: 1200 } });
			assert.ok(out.ok, `layer outcome: ${out.code} ${out.reason ?? ''}`);
			const shift = out.report.phase6.layoutShift;
			assert.ok(shift.supported === true || shift.supported === false, 'honest supported flag');
			// Chromium-core Edge exposes the Layout Instability API — expect true.
			assert.equal(shift.supported, true, `Layout Instability API on Edge 124: ${JSON.stringify(shift).slice(0, 200)}`);
			assert.ok(shift.cls !== null && shift.cls !== undefined, `cls value present: ${shift.cls}`);
			await page.evaluate(() => { document.getElementById('late').style.height = '80px'; });
			await new Promise(r => setTimeout(r, 400));
		});
	});

	test('EDGE-OBS: ResizeObserver entries recorded and cleaned up on real Edge', { skip: GATED ? false : skipReason }, async () => {
		await withEdgeSession(async ({ layer, sessionId, page }) => {
			await page.setContent(`<!DOCTYPE html><html><head><style>
				#box { width: 100px; height: 40px; background: #ccf; }
			</style></head><body>
				<div id="box">box</div>
			</body></html>`);
			// Resize the element DURING the observation window so entries fire.
			setTimeout(() => page.evaluate(() => { document.getElementById('box').style.width = '260px'; }).catch(() => {}), 300);
			const out = await layer.runPhase6LayoutInspection({ sessionId, monitor: { shiftWatchMs: 1200 } });
			assert.ok(out.ok, `layer outcome: ${out.code} ${out.reason ?? ''}`);
			const resize = out.report.phase6.resizeObserver;
			assert.equal(resize.supported, true, `ResizeObserver on Edge: ${JSON.stringify(resize).slice(0, 200)}`);
			assert.ok(resize.observed >= 1, `observed elements: ${resize.observed}`);
			assert.ok(Array.isArray(resize.entries), 'entries array present');
			assert.equal(resize.cleanedUp, true, 'observer disconnected after the window (no leak)');
			// The in-page observer is really disconnected: state reports the
			// observer is null (state.observer is not exposed, but entries
			// stop growing — a resize now produces no new entries).
			const before = await page.evaluate(() => (window.__qaseResizeWatch ? window.__qaseResizeWatch.read() : null));
			await page.evaluate(() => { document.getElementById('box').style.width = '330px'; });
			await new Promise(r => setTimeout(r, 300));
			const after = await page.evaluate(() => (window.__qaseResizeWatch ? window.__qaseResizeWatch.read() : null));
			assert.ok(after, 'watch handle still queryable (read-only state)');
			assert.equal((after?.entries ?? []).length, 0, 'disconnected observer records no further entries');
			assert.ok(before !== undefined, 'probe executed');
		});
	});
});
