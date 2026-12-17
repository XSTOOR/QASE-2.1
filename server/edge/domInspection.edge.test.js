/**
 * PHASE 03 prerequisite (#24452) — Edge DOM inspection core tests.
 *
 * Unit tests use a FAKE page (extractDomHierarchy is invoked through an
 * injectable seam so the shared walker's real page.evaluate contract is
 * honored without a browser); browser-gated tests run the REAL walk on the
 * REAL installed Edge via the Phase 02 session layer.
 *
 * Gated on QASE_RUN_BROWSER_TESTS=1 + QASE_EDGE_ENABLED=true.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const RUN_BROWSER_TESTS = String(process.env.QASE_RUN_BROWSER_TESTS ?? '') === '1';
const EDGE_ENABLED = String(process.env.QASE_EDGE_ENABLED ?? '') === 'true';
const enabled = RUN_BROWSER_TESTS && EDGE_ENABLED;
const skipReason = 'real-browser suite: set QASE_RUN_BROWSER_TESTS=1 QASE_EDGE_ENABLED=true';

import { runDomInspectionForEdge, EDGE_DOM_INSPECTION_VERSION } from './domInspection.js';
import { CONTEXT_KIND, CONTEXT_STATUS } from '../dom/contextService.js';

/** Fake page satisfying the extractDomHierarchy + settleDom contract. */
function fakePage({ recordCount = 3, stopped = 'no', settleOk = true, evaluateThrow = null } = {}) {
	const fakeRecords = Array.from({ length: recordCount }, (_, i) => ({
		elementId: `e${i + 1}`,
		parentElementId: i === 0 ? null : `e${i}`,
		depth: i,
		tagName: 'div',
		attributes: { id: `n${i}`, 'data-secret-token': 'leak' },
		text: `node ${i}`,
		visibilityState: 'visible',
	}));
	return {
		url: () => 'https://example.test/page?token=abc',
		async evaluate(script, ...args) {
			if (evaluateThrow) throw new Error(evaluateThrow);
			const source = String(script);
			if (source.includes('TreeWalker')) {
				return { records: fakeRecords, stopped, nodeCount: fakeRecords.length, remaining: stopped === 'limit' ? 5 : 0 };
			}
			// settle probe (SETTLE_SCRIPT resolves a Promise; a settling page resolves truthy)
			if (!settleOk) return Promise.resolve(null);
			return Promise.resolve({ settled: true, mutations: 0, waitedMs: 0 });
		},
	};
}

test('EDGE-DOM-001 no live page → honest failure, never a fabricated inspection', async () => {
	const result = await runDomInspectionForEdge({ page: null });
	assert.equal(result.status.inspectionStatus, 'inspection_failed');
	assert.ok(result.status.reasons[0].includes('live Edge session page'));
	assert.equal(result.records.length, 0);
});

test('EDGE-DOM-002 real-shaped fake page → completed inspection with standard record shape', async () => {
	const result = await runDomInspectionForEdge({
		page: fakePage(),
		sessionId: 'edge-abc123',
		sessionInfo: { browserName: 'Microsoft Edge', browserVersion: '124.0.2478.67', browserChannel: 'stable (executable-path)', headless: true },
	});
	assert.equal(result.status.inspectionStatus, 'completed');
	assert.equal(result.inspectionPhase, 'PHASE_03');
	assert.equal(result.sessionId, 'edge-abc123');
	assert.equal(result.counts.inspected, 3);
	assert.equal(result.records.length, 3);
	assert.ok(result.records.every(r => r.frameId === 'main' && r.contextId?.startsWith('ctx-page-')));
	assert.equal(result.edge.provenance, 'real-microsoft-edge-playwright');
	assert.equal(result.edge.browserVersion, '124.0.2478.67');
});

test('EDGE-DOM-003 sensitive attributes are redacted before storage', async () => {
	const result = await runDomInspectionForEdge({ page: fakePage() });
	const attrs = result.records[0].attributes;
	assert.notEqual(attrs['data-secret-token'], 'leak', 'token attribute must be redacted');
});

test('EDGE-DOM-004 limit-stopped walk → partially-completed with the honest reason', async () => {
	const result = await runDomInspectionForEdge({ page: fakePage({ stopped: 'limit' }) });
	assert.equal(result.status.inspectionStatus, 'partially-completed');
	assert.ok(result.status.reasons[0].includes('stopped early'));
});

test('EDGE-DOM-005 extraction failure → failed inspection, no records fabricated', async () => {
	const result = await runDomInspectionForEdge({ page: fakePage({ evaluateThrow: 'Execution context was destroyed' }) });
	assert.equal(result.status.inspectionStatus, 'failed');
	assert.equal(result.records.length, 0);
	assert.ok(result.events.some(e => e.kind === 'extraction-failed'));
});

test('EDGE-DOM-006 settle failure is recorded but does not kill the inspection', async () => {
	const result = await runDomInspectionForEdge({ page: fakePage({ settleOk: false }) });
	assert.ok(result.events.some(e => e.kind === 'settle-failed'));
	assert.equal(result.records.length, 3, 'records still extracted when the settle probe fails');
});

test('EDGE-DOM-007 contexts: page context registered, completed, element count set', async () => {
	const result = await runDomInspectionForEdge({ page: fakePage() });
	const pageContext = result.contexts.tree.find(ctx => ctx.kind === CONTEXT_KIND.PAGE);
	assert.ok(pageContext, 'page context exists');
	assert.equal(pageContext.status, CONTEXT_STATUS.COMPLETED);
	assert.equal(pageContext.elementCount, 3);
	assert.ok(Number.isInteger(result.contexts.generation) || result.contexts.generation >= 0, 'generation recorded');
});

test('EDGE-DOM-008 version constant exported for catalog provenance', () => {
	assert.equal(EDGE_DOM_INSPECTION_VERSION, '1.0.0');
});

test('EDGE-DOM-009 provenance is never fabricated: no sessionInfo → no version claims', async () => {
	const result = await runDomInspectionForEdge({ page: fakePage() });
	assert.equal(result.edge.provenance, 'real-microsoft-edge-playwright');
	assert.equal(result.edge.browserVersion, undefined, 'no version claim without session info');
});

// ── REAL-EDGE browser-gated suite ───────────────────────────────────
test('EDGE-DOM-B01 real Edge: shared TreeWalker extraction runs on the actual Edge page', { skip: enabled ? false : skipReason }, async () => {
	const { chromium } = await import('playwright');
	const { localBrowserEntry } = await import('../localBrowserRegistry.js');
	const registry = await localBrowserEntry('edge');
	assert.ok(registry?.executablePath, 'registry Edge present');
	const browser = await chromium.launch({ executablePath: registry.executablePath, headless: true, timeout: 30000 });
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
			await page.setContent('<main><nav><a href="/home" id="top-link">Home</a></nav><section><h1 id="title">Real Edge</h1><p id="para">phase three</p><input id="user" name="user"><input id="pw" name="password" type="password"></section></main>');
		const result = await runDomInspectionForEdge({
			page,
			sessionId: 'edge-b01',
			sessionInfo: { browserName: 'Microsoft Edge', browserVersion: browser.version(), headless: true },
		});
		assert.equal(result.status.inspectionStatus, 'completed', `reasons: ${result.status.reasons.join(' | ')}`);
		assert.ok(result.records.length >= 6, `expected the real walk to find the fixture elements, got ${result.records.length}`);
		const ids = result.records.map(r => r.attributes?.id).filter(Boolean);
		assert.ok(ids.includes('title'), 'h1#title inspected');
		assert.ok(ids.includes('top-link'), 'nav link inspected');
		const password = result.records.find(r => r.attributes?.id === 'pw');
		assert.equal(password.attributes.value, undefined, 'password value never present');
		assert.equal(result.edge.browserVersion, browser.version(), 'real Edge version recorded');
		await context.close();
	} finally {
		await browser.close();
	}
});

test('EDGE-DOM-B02 real Edge: settle + redaction + context lifecycle on a live page', { skip: enabled ? false : skipReason }, async () => {
	const { chromium } = await import('playwright');
	const { localBrowserEntry } = await import('../localBrowserRegistry.js');
	const registry = await localBrowserEntry('edge');
	const browser = await chromium.launch({ executablePath: registry.executablePath, headless: true, timeout: 30000 });
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
			await page.setContent('<div id="root" data-session-token="abc123">x</div>');
		const result = await runDomInspectionForEdge({ page, sessionId: 'edge-b02' });
		assert.equal(result.status.inspectionStatus, 'completed');
		const root = result.records.find(r => r.attributes?.id === 'root');
		assert.ok(root, 'root element inspected');
		assert.notEqual(root.attributes['data-session-token'], 'abc123', 'token redacted on real Edge');
		assert.equal(result.contexts.tree[0].status, 'completed');
		await context.close();
	} finally {
		await browser.close();
	}
});
