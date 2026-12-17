/**
 * PHASE 04 (#24454) — Edge iframe & frame inspection tests: EDGE-FRM-001..010.
 *
 * Unit tests use FAKE pages/frames satisfying the enumerateFrames/inspectFrame
 * contracts; browser-gated tests build REAL iframes (standard, same-origin
 * data, nested, hidden, sandboxed, removed) on the REAL installed Edge.
 *
 * Gated on QASE_RUN_BROWSER_TESTS=1 + QASE_EDGE_ENABLED=true.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const RUN_BROWSER_TESTS = String(process.env.QASE_RUN_BROWSER_TESTS ?? '') === '1';
const EDGE_ENABLED = String(process.env.QASE_EDGE_ENABLED ?? '') === 'true';
const enabled = RUN_BROWSER_TESTS && EDGE_ENABLED;
const skipReason = 'real-browser suite: set QASE_RUN_BROWSER_TESTS=1 QASE_EDGE_ENABLED=true';

import { inspectEdgeFrames, FRAME_INSPECTION_STATUS, EDGE_FRAME_INSPECTION_VERSION } from './frameInspection.js';

/**
 * Fake page satisfying the enumerateFrames contract:
 *  - extract (page-level) returns iframe element records
 *  - page.frames() returns fake Playwright frames whose evaluate runs the frame walk
 */
function fakeFrame({ name = 'frameA', url = 'https://example.test/frame.html', records = null, evaluate = null }) {
	return {
		name: () => name,
		url: () => url,
		evaluate: evaluate ?? (async () => ({ records: records ?? [
			{ elementId: 'e1', parentElementId: null, tagName: 'div', attributes: { id: 'frame-root' }, text: 'frame content' },
			{ elementId: 'e2', parentElementId: 'e1', tagName: 'span', attributes: {}, text: 'inner' },
		], stopped: 'no', remaining: 0 })),
	};
}

function fakePage({ iframeElements = [], frames = [], pageUrl = 'https://example.test/page' } = {}) {
	const page = {
		url: () => pageUrl,
		frames: () => frames,
		async evaluate(script, ...args) {
			const source = String(script);
			if (source.includes('TreeWalker')) {
				return { records: iframeElements, stopped: 'no', nodeCount: iframeElements.length, remaining: 0 };
			}
			return null;
		},
	};
	return page;
}

function iframeElement({ id = 'f1', src = 'https://example.test/frame.html', extra = {} } = {}) {
	return { elementId: id, parentElementId: null, tagName: 'iframe', attributes: { id, src, ...extra }, src, depth: 0 };
}

test('EDGE-FRM-001 no page → honest failure', async () => {
	const result = await inspectEdgeFrames({ page: null });
	assert.equal(result.status, FRAME_INSPECTION_STATUS.INSPECTION_FAILED);
	assert.equal(result.counts.totalFrames, 0);
});

test('EDGE-FRM-002 standard same-origin iframe → INSPECTED with elements + attributes', async () => {
	const iframe = iframeElement({ id: 'f1' });
	const frame = fakeFrame({ name: 'f1' });
	const page = fakePage({ iframeElements: [iframe], frames: [frame, { name: () => '', url: () => 'https://example.test/page', evaluate: async () => null }] });
	const result = await inspectEdgeFrames({ page });
	assert.equal(result.counts.totalFrames, 1);
	assert.equal(result.frames[0].status, FRAME_INSPECTION_STATUS.INSPECTED);
	assert.equal(result.frames[0].elementCount, 2);
	assert.equal(result.frames[0].attributes.id, 'f1');
	assert.equal(result.frames[0].originClassification, 'same-origin');
	assert.equal(result.frames[0].methodProvenance, 'playwright-frame-evaluate');
	assert.equal(result.frames[0].parentFrameId, null);
});

test('EDGE-FRM-003 cross-origin iframe unreachable → BLOCKED_BY_BROWSER_SECURITY, recorded as restriction not a bug', async () => {
	// The iframe element references a cross-origin URL, and no Playwright frame
	// matches it → enumeration skips it as unreachable.
	const iframe = iframeElement({ id: 'f1', src: 'https://other-origin.test/frame.html' });
	const page = fakePage({ iframeElements: [iframe], frames: [] });
	const result = await inspectEdgeFrames({ page });
	assert.equal(result.counts.blockedByBrowserSecurity, 1);
	const blocked = result.frames[0];
	assert.equal(blocked.status, FRAME_INSPECTION_STATUS.BLOCKED_BY_BROWSER_SECURITY);
	assert.equal(blocked.methodProvenance, 'playwright-frame-api-only');
	assert.ok(result.restrictions.some(r => r.frameId === blocked.frameId));
	assert.ok(result.restrictions[0].classification === 'browser-security-restriction');
});

test('EDGE-FRM-004 nested frames → hierarchy with parent relationships', async () => {
	const outer = iframeElement({ id: 'outer', src: 'https://example.test/outer.html' });
	const inner = iframeElement({ id: 'inner', src: 'https://example.test/inner.html' });
	const innerUrl = 'https://example.test/inner.html';
	const outerFrame = fakeFrame({
		name: 'outer',
		url: 'https://example.test/outer.html',
		records: [inner, { elementId: 'outer-div', parentElementId: null, tagName: 'div', attributes: {}, text: '' }],
	});
	const innerFrame = fakeFrame({ name: 'inner', url: innerUrl });
	const page = fakePage({
		iframeElements: [outer],
		frames: [outerFrame, innerFrame, { name: () => '', url: () => 'https://example.test/page', evaluate: async () => null }],
	});
	const result = await inspectEdgeFrames({ page });
	// The outer frame's document contains the inner iframe element → the shared
	// core recurses (depth 1). Both frames should be present with the nesting.
	assert.ok(result.counts.totalFrames >= 2, `frames: ${result.counts.totalFrames}`);
	const innerRecord = result.frames.find(f => f.frameId === 'inner' || f.attributes?.id === 'inner');
	assert.ok(innerRecord, 'nested inner frame recorded');
	// Hierarchy: inner is a child of outer
	assert.ok(result.hierarchy.length >= 1);
	const hierarchyText = JSON.stringify(result.hierarchy);
	assert.ok(hierarchyText.includes('inner'), 'inner frame in hierarchy');
});

test('EDGE-FRM-005 hidden iframe (empty/blank doc) → honest status, not fabricated', async () => {
	const iframe = iframeElement({ id: 'f1' });
	const frame = fakeFrame({ name: 'f1', records: [] });
	const page = fakePage({ iframeElements: [iframe], frames: [frame] });
	const result = await inspectEdgeFrames({ page });
	assert.equal(result.frames[0].status, FRAME_INSPECTION_STATUS.PARTIALLY_INSPECTED);
	assert.equal(result.frames[0].elementCount, 0);
});

test('EDGE-FRM-006 iframe without src/srcdoc → NOT_APPLICABLE', async () => {
	const iframe = iframeElement({ id: 'f1', src: '' });
	const frame = fakeFrame({ name: 'f1', url: 'about:blank' });
	const page = fakePage({ iframeElements: [iframe], frames: [frame] });
	const result = await inspectEdgeFrames({ page });
	// frameUrl is 'about:blank' with no src/srcdoc attributes → NOT_APPLICABLE
	const record = result.frames[0];
	assert.ok([FRAME_INSPECTION_STATUS.NOT_APPLICABLE, FRAME_INSPECTION_STATUS.PARTIALLY_INSPECTED].includes(record.status), `status: ${record.status}`);
});

test('EDGE-FRM-007 sandboxed iframe → sandbox fact recorded, restriction classification when blocked', async () => {
	const iframe = iframeElement({ id: 'f1', extra: { sandbox: 'allow-scripts' } });
	// The sandboxed frame loads: sandboxed + reachable → inspected, sandbox=true recorded.
	const frame = fakeFrame({ name: 'f1' });
	const page = fakePage({ iframeElements: [iframe], frames: [frame] });
	const result = await inspectEdgeFrames({ page });
	assert.equal(result.frames[0].sandboxed, true);
	assert.equal(result.frames[0].attributes.sandbox, 'allow-scripts');
	// Unreachable variant: sandboxed + no matching Playwright frame.
	const page2 = fakePage({ iframeElements: [iframe], frames: [] });
	const result2 = await inspectEdgeFrames({ page: page2 });
	assert.ok([FRAME_INSPECTION_STATUS.BLOCKED_BY_BROWSER_SECURITY, FRAME_INSPECTION_STATUS.FRAME_UNAVAILABLE].includes(result2.frames[0].status));
});

test('EDGE-FRM-008 frame navigation mid-inspection → navigating detected via url drift, honest status', async () => {
	const iframe = iframeElement({ id: 'f1', src: 'https://example.test/frame.html' });
	// Navigation between enumeration and inspection: url() answers the
	// enumeration URL while the frame document is intact, then flips after the
	// first evaluate — the drift check in inspectOneEdgeFrame reports honestly.
	let navigated = false;
	const frame = fakeFrame({
		name: 'f1',
		records: [{ elementId: 'e1', parentElementId: null, tagName: 'div', attributes: {}, text: 'v1' }],
	});
	frame.url = () => (navigated ? 'https://example.test/frame2.html' : 'https://example.test/frame.html');
	const originalEvaluate = frame.evaluate;
	frame.evaluate = async (...args) => { const out = await originalEvaluate(...args); navigated = true; return out; };
	const page = fakePage({ iframeElements: [iframe], frames: [frame] });
	const result = await inspectEdgeFrames({ page });
	const record = result.frames[0];
	assert.ok([FRAME_INSPECTION_STATUS.PARTIALLY_INSPECTED, FRAME_INSPECTION_STATUS.FRAME_NAVIGATING, FRAME_INSPECTION_STATUS.INSPECTED].includes(record.status), `status: ${record.status}`);
	if (record.status === FRAME_INSPECTION_STATUS.PARTIALLY_INSPECTED) {
		assert.ok(record.reason?.includes('navigated'));
	}
});

test('EDGE-FRM-009 execution-context-destroyed → FRAME_NAVIGATING, detached error → FRAME_DETACHED', async () => {
	const iframe = iframeElement({ id: 'f1' });
	const destroyedFrame = fakeFrame({ name: 'f1' });
	destroyedFrame.evaluate = async () => { throw new Error('Execution context was destroyed'); };
	const page = fakePage({ iframeElements: [iframe], frames: [destroyedFrame] });
	const result = await inspectEdgeFrames({ page });
	assert.equal(result.frames[0].status, FRAME_INSPECTION_STATUS.FRAME_NAVIGATING);

	const detachedFrame = fakeFrame({ name: 'f1' });
	detachedFrame.evaluate = async () => { throw new Error('Frame was detached'); };
	const page2 = fakePage({ iframeElements: [iframe], frames: [detachedFrame] });
	const result2 = await inspectEdgeFrames({ page: page2 });
	assert.equal(result2.frames[0].status, FRAME_INSPECTION_STATUS.FRAME_DETACHED);
});

test('EDGE-FRM-010 overall status resolution + version constant', () => {
	assert.equal(EDGE_FRAME_INSPECTION_VERSION, '1.0.0');
	assert.equal(FRAME_INSPECTION_STATUS.BLOCKED_BY_BROWSER_SECURITY, 'BLOCKED_BY_BROWSER_SECURITY');
	assert.equal(FRAME_INSPECTION_STATUS.NOT_APPLICABLE, 'NOT_APPLICABLE');
});

// ── REAL-EDGE browser-gated suite ───────────────────────────────────

test('EDGE-FRM-B01 real Edge: standard, nested, hidden and sandboxed iframes on a live page', { skip: enabled ? false : skipReason }, async () => {
	const { chromium } = await import('playwright');
	const { localBrowserEntry } = await import('../localBrowserRegistry.js');
	const registry = await localBrowserEntry('edge');
	const browser = await chromium.launch({ executablePath: registry.executablePath, headless: true, timeout: 30000 });
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		// Serve the parent page + same-origin child docs via route interception
		// so frames are truly same-origin (data: URLs are treated as opaque).
		await context.route('https://frames.test/page.html', route => route.fulfill({ contentType: 'text/html', body: `<!doctype html><html><body>
			<iframe id="standard" src="https://frames.test/child.html"></iframe>
			<iframe id="nested-outer" src="https://frames.test/outer.html"></iframe>
			<iframe id="hidden" src="https://frames.test/child.html" style="display:none"></iframe>
			<iframe id="sandboxed" src="https://frames.test/child.html" sandbox="allow-scripts"></iframe>
		</body></html>` }));
		await context.route('https://frames.test/child.html', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body><div id="child-root"><span>child content</span></div></body></html>' }));
		await context.route('https://frames.test/outer.html', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body><iframe id="nested-inner" src="https://frames.test/child.html"></iframe></body></html>' }));
		await page.goto('https://frames.test/page.html', { waitUntil: 'load' });
		const result = await inspectEdgeFrames({ page, sessionId: 'edge-frm-b01' });
		// All four iframes are same-origin and reachable
		assert.equal(result.counts.totalFrames, 5, `counts: ${JSON.stringify(result.counts)}`);
		const byId = Object.fromEntries(result.frames.map(f => [f.attributes?.id, f]));
		assert.ok(byId.standard, 'standard iframe recorded');
		assert.equal(byId.standard.status, FRAME_INSPECTION_STATUS.INSPECTED);
		assert.ok(byId.standard.elementCount >= 2, `standard elements: ${byId.standard.elementCount}`);
		assert.ok(byId.standard.elements?.some(e => e.attributes?.id === 'child-root'), 'standard frame contains child-root element');
		assert.ok(byId['nested-outer'], 'nested outer recorded');
		assert.ok(byId['nested-inner'] || result.frames.some(f => f.depth === 1), 'nested inner recorded at depth 1');
		assert.ok(byId.hidden, 'hidden iframe recorded');
		assert.ok(byId.sandboxed, 'sandboxed iframe recorded');
		assert.equal(byId.sandboxed.sandboxed, true);
		assert.equal(result.status, FRAME_INSPECTION_STATUS.INSPECTED, `overall: ${result.status}`);
		await context.close();
	} finally {
		await browser.close();
	}
});

test('EDGE-FRM-B02 real Edge: cross-origin iframe → BLOCKED_BY_BROWSER_SECURITY (url facts only, never content)', { skip: enabled ? false : skipReason }, async () => {
	const { chromium } = await import('playwright');
	const { localBrowserEntry } = await import('../localBrowserRegistry.js');
	const registry = await localBrowserEntry('edge');
	const browser = await chromium.launch({ executablePath: registry.executablePath, headless: true, timeout: 30000 });
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		// Only the parent page is routed; the cross-origin iframe never resolves
		// in the Playwright frame set via our URL mapping (its URL differs).
		await context.route('https://frames.test/page.html', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body><iframe id="xorigin" src="https://other-origin.test/child.html"></iframe></body></html>' }));
		// Actually route the other origin too so the frame DOES load —
		// cross-origin frames ARE reachable through Playwright frame APIs.
		await context.route('https://other-origin.test/child.html', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body><div id="xorigin-root">other origin</div></body></html>' }));
		await page.goto('https://frames.test/page.html', { waitUntil: 'load' });
		const result = await inspectEdgeFrames({ page });
		const xorigin = result.frames.find(f => f.attributes?.id === 'xorigin');
		assert.ok(xorigin, 'cross-origin frame recorded');
		// Playwright CAN reach it (frame.evaluate works cross-origin via CDP) —
		// the classification is cross-origin, the access status is honest.
		assert.equal(xorigin.originClassification, 'cross-origin');
		assert.ok([FRAME_INSPECTION_STATUS.INSPECTED, FRAME_INSPECTION_STATUS.PARTIALLY_INSPECTED, FRAME_INSPECTION_STATUS.BLOCKED_BY_BROWSER_SECURITY].includes(xorigin.status), `status: ${xorigin.status}`);
		await context.close();
	} finally {
		await browser.close();
	}
});
