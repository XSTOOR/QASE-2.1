/**
 * Edge Phase 06 orchestrator unit tests (#24483).
 *
 * The SHARED layout engine runs against a fake Playwright page that
 * implements evaluate/setViewportSize/screenshot/url with fixture DOM —
 * proving the orchestrator's seams (viewport merge, CDP alias, CLS math,
 * responsive shim, honest failures) without a browser.
 *
 * Real-Edge coverage lives in phase6Inspection.edge.test.js (gated).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
	EDGE_PHASE6_INSPECTION_VERSION,
	resolveEdgeViewports,
	edgeCdpSendCommandAdapter,
	clsSessionWindows,
	runEdgePhase6LayoutInspection,
} from './phase6Inspection.js';

describe('resolveEdgeViewports (#24483)', () => {

	test('customer nine profiles resolve (engine names take priority)', () => {
		const { viewports, skipped } = resolveEdgeViewports(['small-mobile', 'standard-mobile', 'large-mobile', 'tablet-portrait', 'tablet-landscape', 'small-desktop', 'standard-desktop', 'large-desktop']);
		assert.equal(skipped.length, 0);
		assert.equal(viewports.length, 8);
		assert.equal(viewports[0].width, 320);
		assert.equal(viewports[0].height, 568);
		assert.equal(viewports[6].width, 1366);
		assert.equal(viewports[7].width, 1920);
	});

	test('engine NAMED_PROFILES names still resolve (desktop/mobile)', () => {
		const { viewports, skipped } = resolveEdgeViewports(['desktop', 'mobile']);
		assert.equal(skipped.length, 0);
		assert.equal(viewports.length, 2);
		assert.equal(viewports[0].width, 1280); // engine desktop 1280x800
	});

	test('custom {width,height} entries validate; invalid dims are honestly skipped', () => {
		const { viewports, skipped } = resolveEdgeViewports([{ width: 900, height: 700 }, { width: 10, height: 700 }, 'nonsense-profile']);
		assert.equal(viewports.length, 1);
		assert.equal(viewports[0].width, 900);
		assert.equal(skipped.length, 2, `skipped notes: ${skipped.join(' | ')}`);
		assert.match(skipped[1], /unknown viewport profile 'nonsense-profile'/);
	});

	test('empty and non-array requests → empty viewports, no crash', () => {
		assert.deepEqual(resolveEdgeViewports([]), { viewports: [], skipped: [] });
		assert.deepEqual(resolveEdgeViewports(null).viewports, []);
	});
});

describe('edgeCdpSendCommandAdapter (#24483)', () => {

	test('maps {ok:true,result} → result for the engine seam', async () => {
		const service = { send: async (method, params) => (method === 'DOMSnapshot.captureSnapshot' ? { ok: true, result: { strings: ['a'], documents: [{}] } } : { ok: false, reason: 'nope' }) };
		const adapter = edgeCdpSendCommandAdapter(service);
		const out = await adapter.sendCommand(null, 'DOMSnapshot.captureSnapshot', { computedStyles: [] });
		assert.equal(out.strings.length, 1);
	});

	test('non-ok and thrown outcomes → coded non-ok object (engine records honestly)', async () => {
		const service = { send: async () => ({ ok: false, reason: 'CDP layer is disconnected' }) };
		const adapter = edgeCdpSendCommandAdapter(service);
		const failed = await adapter.sendCommand(null, 'DOMSnapshot.captureSnapshot', {});
		assert.equal(failed.ok, false);
		assert.match(failed.reason, /disconnected/);

		const throwing = { send: async () => { throw new Error('wire died'); } };
		const adapter2 = edgeCdpSendCommandAdapter(throwing);
		const thrown = await adapter2.sendCommand(null, 'DOMSnapshot.captureSnapshot', {});
		assert.equal(thrown.ok, false);
		assert.match(thrown.reason, /wire died/);
	});

	test('null service → null adapter (no CDP, honest)', () => {
		assert.equal(edgeCdpSendCommandAdapter(null), null);
		assert.equal(edgeCdpSendCommandAdapter({}), null);
	});
});

describe('clsSessionWindows (#24483 — Chrome CLS rules)', () => {

	test('contiguous shifts (≤1s gaps) merge into one window; CLS = max window (Chrome rule)', () => {
		const report = clsSessionWindows([
			{ startTime: 100, value: 0.1 },
			{ startTime: 800, value: 0.15 }, // 700ms gap → same window (raw 0.25)
			{ startTime: 2500, value: 0.05 }, // >1s gap → NEW window (0.05)
		]);
		assert.equal(report.supported, true);
		assert.equal(report.windows.length, 2);
		assert.equal(report.cls, 0.25, 'cls = max session-window score');
		assert.equal(report.clsSum, 0.3, 'clsSum reported for policy flexibility');
		assert.equal(report.shiftCount, 3);
	});

	test('hadRecentInput shifts never count (user-triggered, not defects)', () => {
		const report = clsSessionWindows([
			{ startTime: 100, value: 0.2, hadRecentInput: true },
			{ startTime: 300, value: 0.05 },
		]);
		assert.equal(report.shiftCount, 1);
		assert.equal(report.cls, 0.05);
	});

	test('window duration limit: shifts >5s from window start open a NEW window', () => {
		const report = clsSessionWindows([
			{ startTime: 100, value: 0.1 },
			{ startTime: 600, value: 0.1 },
			{ startTime: 5300, value: 0.02 }, // >5s from window start → new window despite <1s gaps chain
		]);
		assert.equal(report.windows.length, 2);
		assert.equal(report.cls, 0.2);
	});

	test('empty entries → supported with zero cls; null-safe', () => {
		assert.equal(clsSessionWindows([]).cls, 0);
		assert.equal(clsSessionWindows(null).cls, 0);
	});
});

/** Minimal fake Playwright page with a fixture DOM backing evaluate(). */
function fakePage(fixtureHtml = FIXTURE_HTML) {
	const calls = { evaluate: 0, setViewportSize: [], screenshots: 0 };
	return {
		calls,
		url: () => 'https://example.test/fixture',
		title: async () => 'Fixture Page',
		isClosed: () => false,
		async setViewportSize(size) { calls.setViewportSize.push(size); },
		async screenshot(opts) { calls.screenshots += 1; return Buffer.from([0x89, 0x50, 0x4e, 0x47]); },
		async evaluate(fn, arg) {
			calls.evaluate += 1;
			const src = String(fn);
			// layout-shift watch probes
			if (src.includes('__qaseLayoutShiftWatch')) {
				if (src.includes('start')) return { started: true, supported: true };
				if (src.includes('read')) return { supported: true, entries: [{ startTime: 50, value: 0.01 }] };
				if (src.includes('disconnect')) return true;
				return { installed: true, already: false };
			}
			// resize-observer watch probes
			if (src.includes('__qaseResizeWatch')) {
				if (src.includes('start')) return { started: true, supported: true, observed: 3 };
				if (src.includes('read')) return { supported: true, entries: [{ target: 'div#a', width: 100, height: 20, at: 1 }], observed: 3 };
				if (src.includes('disconnect')) return { disconnected: true, remainingEntries: 0 };
				return { installed: true, already: false };
			}
			// The shared engine's in-page harvest runs real DOM code — emulate
			// a minimal harvest surface instead (engine under test separately
			// by the layout suites; here we prove the ORCHESTRATOR seams).
			return emulateInPageScript(src, arg, fixtureHtml);
		},
		async waitForTimeout() { return null; },
	};
}

const FIXTURE_HTML = '<div id="a">x</div><span class="b">y</span>';

/** Tiny in-page emulator: recognises the engine's script families by marker. */
function emulateInPageScript(src, arg, fixtureHtml) {
	if (src.includes('getComputedStyle')) return { elements: [], hiddenElements: [], ok: true };
	if (src.includes('elementFromPoint') || src.includes('__qaseStack')) return { contexts: [], elements: [], capped: false, ok: true };
	return null;
}

describe('runEdgePhase6LayoutInspection (fake-page unit seams)', () => {

	test('no page → honest failure, never fabricated', async () => {
		const out = await runEdgePhase6LayoutInspection({ edgeLayer: null, sessionId: 's1' });
		assert.equal(out.executed, false);
		assert.equal(out.status, 'failed');
		assert.match(out.reason, /live Edge session page/);
	});

	test('page without evaluate → honest failure', async () => {
		const out = await runEdgePhase6LayoutInspection({ page: { url: () => 'x' }, sessionId: 's1' });
		assert.equal(out.status, 'failed');
	});

	test('orchestrator runs and reports the shared engine result + monitoring', async () => {
		const page = fakePage();
		const runStore = { commits: [], async commit(session, type, payload) { this.commits.push({ type, status: payload.status }); } };
		const out = await runEdgePhase6LayoutInspection({
			edgeLayer: null,
			page,
			sessionId: 's1',
			runStore,
			session: { id: 's1', mode: 'edge' },
			monitor: { shiftWatchMs: 0 },
		});
		assert.equal(out.executed, true, `reason: ${out.reason}`);
		assert.equal(out.sessionId, 's1');
		assert.equal(out.edge.provenance, 'real-microsoft-edge-playwright');
		assert.equal(out.phase6.reportVersion, EDGE_PHASE6_INSPECTION_VERSION);
		assert.ok(out.phase6.layout, 'shared engine report embedded');
			assert.ok(out.phase6.layoutShift, 'layout-shift section present');
			assert.equal(out.phase6.layoutShift.supported, true);
			assert.ok(out.phase6.resizeObserver, 'resize-observer section present');
			assert.equal(out.phase6.resizeObserver.supported, true);
			assert.equal(out.phase6.resizeObserver.observed, 3);
			assert.equal(out.phase6.resizeObserver.entryCount, 1);
			assert.equal(out.phase6.resizeObserver.cleanedUp, true);
		assert.equal(out.phase6.responsive.enabled, false, 'no viewports requested → responsive honestly off');
		assert.match(out.phase6.responsive.reason, /No valid responsive viewports/);
		assert.ok(out.phase6.cdp, 'cdp section present (honest null-adapter reason)');
	});

	test('responsive path: viewports resolved → shim resizes the SAME page', async () => {
		const page = fakePage();
		const out = await runEdgePhase6LayoutInspection({
			edgeLayer: null,
			page,
			sessionId: 's1',
			runStore: null,
			monitor: { shiftWatchMs: 0 },
			viewports: ['small-mobile', { width: 900, height: 700 }],
		});
		assert.equal(out.phase6.responsive.enabled, true);
		assert.equal(out.phase6.responsive.viewports.length, 2);
		assert.match(out.phase6.responsive.method, /same-page setViewportSize/);
		assert.match(out.phase6.responsive.limitation, /deviceScaleFactor stays fixed/);
		assert.ok(page.calls.setViewportSize.length >= 2, `shim resized per viewport: ${page.calls.setViewportSize.length}`);
	});

	test('unknown viewport names are honestly skipped in the report', async () => {
		const page = fakePage();
		const out = await runEdgePhase6LayoutInspection({
			edgeLayer: null,
			page,
			sessionId: 's1',
			monitor: { shiftWatchMs: 0 },
			viewports: ['fake-profile', { width: 900, height: 700 }],
		});
		assert.ok(out.viewportSkips.length >= 1, JSON.stringify(out.viewportSkips));
		assert.match(out.viewportSkips[0], /unknown viewport profile 'fake-profile'/);
		assert.equal(out.phase6.responsive.viewports.length, 1);
	});

	test('page without setViewportSize → responsive honestly disabled', async () => {
		const page = fakePage();
		delete page.setViewportSize;
		const out = await runEdgePhase6LayoutInspection({
			edgeLayer: null,
			page,
			sessionId: 's1',
			monitor: { shiftWatchMs: 0 },
			viewports: ['mobile'],
		});
		assert.equal(out.phase6.responsive.enabled, false);
		assert.match(out.phase6.responsive.reason, /cannot resize/);
	});

	test('edgeLayer.attachCdp is used when present (CDP alias wired)', async () => {
		const page = fakePage();
		const attachCalls = [];
		const edgeLayer = {
			session: async () => ({ sessionId: 's1', ownerUserId: 'u1', status: 'ACTIVE', browserName: 'Microsoft Edge', browserVersion: '124', viewport: { width: 1280, height: 800 } }),
			pageForSession: async () => page,
			attachCdp: async (id) => { attachCalls.push(id); return { ok: true, service: { send: async () => ({ ok: true, result: { strings: ['x'], documents: [{}] } }) } }; },
		};
		const out = await runEdgePhase6LayoutInspection({
			edgeLayer,
			sessionId: 's1',
			monitor: { shiftWatchMs: 0 },
		});
		assert.equal(attachCalls.length, 1, 'attachCdp invoked');
		assert.equal(out.phase6.cdp.adapter, 'edge-cdp-sendCommand-alias');
	});

	test('cdp:false skips CDP attach entirely', async () => {
		const page = fakePage();
		const edgeLayer = {
			session: async () => ({ sessionId: 's1', status: 'ACTIVE' }),
			pageForSession: async () => page,
			attachCdp: async () => { throw new Error('should not be called'); },
		};
		const out = await runEdgePhase6LayoutInspection({
			edgeLayer,
			sessionId: 's1',
			monitor: { shiftWatchMs: 0 },
			cdp: false,
		});
		assert.equal(out.phase6.cdp.adapter, null);
	});
});
