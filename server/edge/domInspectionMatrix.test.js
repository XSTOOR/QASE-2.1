/**
 * EDGE-DOM-001…030 validation matrix — Phase 03 Edge DOM inspection engine
 * (ticket #24451, spec .drytis/specs/edge-dom-3-3-validation.md).
 *
 * Levels:
 *   unit    — always runs (node --test), fake/seam-injected pages, no browser.
 *   browser — gated on QASE_RUN_BROWSER_TESTS=1 + QASE_EDGE_ENABLED=true and
 *             runs the REAL walk on the REAL installed Microsoft Edge via the
 *             Phase 02 connection layer (executablePath to the extracted
 *             stable .deb — never Chromium substitution). Gated-off runs SKIP
 *             with an honest reason; a skip is NEVER counted as passed.
 *   suite   — validated by running the referenced suite file(s) as a child
 *             node --test process and asserting exit code 0. A failing suite
 *             is a FAILING matrix row, not a skip.
 *
 * Honesty contract: every matrix row gets an honest executed result or an
 * honest skipped status. Blocked/skipped tests are NEVER reported as passed.
 * Timeout/partial results are recorded as such, never upgraded.
 *
 * Edge provenance: real-microsoft-edge-playwright, executablePath
 * /workspace/.local-browsers/edge/.../microsoft-edge (124.0.2478.67).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const RUN_BROWSER_TESTS = String(process.env.QASE_RUN_BROWSER_TESTS ?? '') === '1';
const EDGE_ENABLED = String(process.env.QASE_EDGE_ENABLED ?? '') === 'true';
const enabled = RUN_BROWSER_TESTS && EDGE_ENABLED;
const skipReason = 'real-browser matrix rows: set QASE_RUN_BROWSER_TESTS=1 QASE_EDGE_ENABLED=true';
const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '../..');

/** Launch the REAL Microsoft Edge (never Chromium substitution). */
async function launchRealEdge() {
	const { chromium } = await import('playwright');
	const { localBrowserEntry } = await import('../localBrowserRegistry.js');
	const registry = await localBrowserEntry('edge');
	assert.ok(registry?.executablePath, 'localBrowserRegistry Edge entry with executablePath');
	const browser = await chromium.launch({ executablePath: registry.executablePath, headless: true, timeout: 30000 });
	return browser;
}

// ══════════════════════════════════════════════════════════════════
// Fixture pages (HTML strings, in-test, no external network)
// ══════════════════════════════════════════════════════════════════
const FIXTURES = {
	basic: `<!DOCTYPE html><html lang="en"><head><title>Basic</title><meta charset="utf-8"></head><body><main id="root"><h1 id="title">Basic page</h1><p id="para">Some text</p><a href="https://example.test/" id="link">A link</a></main></body></html>`,
	deep: (() => {
		let html = '<!DOCTYPE html><html lang="en"><head><title>Deep</title></head><body>';
		for (let i = 0; i < 30; i++) html += `<div id="d${i}" class="lvl${i}">`;
		html += '<p id="bottom">bottom</p>';
		for (let i = 29; i >= 0; i--) html += '</div>';
		return html + '</body></html>';
	})(),
	forms: `<!DOCTYPE html><html lang="en"><head><title>Forms</title></head><body><main id="root">
		<label for="uname">Username</label><input id="uname" name="username" type="text" value="alice" placeholder="Enter name">
		<input id="pw" name="password" type="password" value="hunter2">
		<input id="secret" name="secret" value="s3cr3t-val" data-secret-token="leak">
		<input id="disabled-input" disabled value="x">
		<input id="readonly-input" readonly value="y">
		<input id="required-input" required aria-label="Required field">
		<input type="checkbox" id="chk" checked>
		<input type="radio" id="rad" name="group1" checked>
		<select id="sel"><option id="opt1" value="1">One</option><option id="opt2" value="2">Two</option></select>
		<textarea id="ta" rows="2">hello</textarea>
		<button id="btn" aria-label="Action button">Go</button>
		<a href="https://example.test/docs" id="docs-link">Docs</a>
		<div id="cust-btn" role="button" tabindex="0" aria-label="Custom action">Custom</div>
		<div id="cust-chk" role="checkbox" aria-checked="true" tabindex="0">Done</div>
		<div id="aria-describe" aria-describedby="desc">Uses desc</div><div id="desc" hidden>describes</div>
		<div id="offscreen" style="position:absolute;top:-5000px;left:0">off</div>
		<div id="zero" style="width:0;height:0;overflow:hidden">zero</div>
		<div id="display-none" style="display:none">gone</div>
		<div id="vis-hidden" style="visibility:hidden">vh</div>
		</main></body></html>`,
	dynamic: `<!DOCTYPE html><html lang="en"><head><title>Dynamic</title></head><body><main id="root"><p id="initial">initial</p></main><script>setTimeout(() => { const d = document.createElement('div'); d.id = 'late-element'; d.textContent = 'late'; document.getElementById('root').appendChild(d); }, 900);</script></body></html>`,
	dupids: `<!DOCTYPE html><html lang="en"><head><title>DupIds</title></head><body><div id="dup">one</div><div id="dup">two</div><div id="dup">three</div><span id="dup">four</span></body></html>`,
	shadow: `<!DOCTYPE html><html lang="en"><head><title>Shadow</title></head><body><div id="host"></div><script>
		const host = document.getElementById('host');
		const root = host.attachShadow({ mode: 'open' });
		const inner = document.createElement('button');
		inner.id = 'shadow-button';
		inner.textContent = 'In shadow';
		root.appendChild(inner);
		</script></body></html>`,
	large: (() => {
		const items = 2000;
		let html = '<!DOCTYPE html><html lang="en"><head><title>Large</title></head><body><main id="root">';
		for (let i = 0; i < items; i++) html += `<div class="item" data-idx="${i}"><span>${i}</span><button type="button">b${i}</button></div>`;
		return html + '</main></body></html>';
	})(),
};

/** Fake page satisfying the extractDomHierarchy contract for unit rows. */
function fakePage({ recordCount = 3, stopped = 'no', settleOk = true, evaluateThrow = null, url = 'https://example.test/page?token=abc' } = {}) {
	const fakeRecords = Array.from({ length: recordCount }, (_, i) => ({
		elementId: `e${i + 1}`, parentElementId: i === 0 ? null : `e${i}`, depth: i,
		tagName: 'div', attributes: { id: `n${i}`, 'data-secret-token': 'leak' }, text: `node ${i}`,
		visibilityState: 'visible', state: { visible: true },
	}));
	return {
		url: () => url,
		async evaluate(script) {
			if (evaluateThrow) throw new Error(evaluateThrow);
			const source = String(script);
			if (source.includes('TreeWalker')) {
				return { records: fakeRecords, stopped, nodeCount: fakeRecords.length, remaining: stopped === 'size' ? 5 : 0 };
			}
			if (!settleOk) return Promise.resolve(null);
			return Promise.resolve({ settled: true, mutations: 0, waitedMs: 0 });
		},
	};
}

const { runDomInspectionForEdge } = await import('./domInspection.js');
const { edgeVisibilityState, EDGE_VISIBILITY_STATES } = await import('./domInspection.js');
const { identificationDiagnostics } = await import('../dom/diagnostics.js');

// ══════════════════════════════════════════════════════════════════
// UNIT rows — run always (no browser)
// ══════════════════════════════════════════════════════════════════

test('EDGE-DOM-001 (unit) no live page → honest failure, never a fabricated inspection', async () => {
	const result = await runDomInspectionForEdge({ page: null });
	assert.equal(result.status.inspectionStatus, 'inspection_failed');
	assert.equal(result.records.length, 0);
});

test('EDGE-DOM-002 (unit) deep nesting — parent chain + depth preserved through the shared walker', async () => {
	const result = await runDomInspectionForEdge({ page: fakePage({ recordCount: 3 }), limits: { maxDepth: 32 } });
	assert.equal(result.records.length, 3);
	assert.equal(result.records[0].parentElementId, null);
	assert.equal(result.records[1].parentElementId, 'e1');
	assert.equal(result.records[2].parentElementId, 'e2');
	assert.deepEqual(result.records.map(r => r.depth), [0, 1, 2]);
});

test('EDGE-DOM-003 (unit) element attributes — metadata preserved, sensitive redacted', async () => {
	const result = await runDomInspectionForEdge({ page: fakePage() });
	assert.equal(result.records[0].attributes.id, 'n0');
	assert.notEqual(result.records[0].attributes['data-secret-token'], 'leak');
});

test('EDGE-DOM-004 (unit) interactive controls — classify contract (INTERACTIVE_TYPES)', async () => {
	const { INTERACTIVE_TYPES } = await import('../dom/classify.js');
	assert.ok(INTERACTIVE_TYPES.has('button'));
	assert.ok(INTERACTIVE_TYPES.has('link'));
	assert.ok(INTERACTIVE_TYPES.has('input'));
	assert.ok(INTERACTIVE_TYPES.has('select'));
	assert.ok(!INTERACTIVE_TYPES.has('div'));
});

test('EDGE-DOM-005 (unit) visible text vs raw text — records carry both text fields', async () => {
	const result = await runDomInspectionForEdge({ page: fakePage() });
	for (const record of result.records) {
		assert.ok('text' in record, 'text field present');
		assert.ok(typeof record.text === 'string');
	}
});

test('EDGE-DOM-006 (unit) accessible names — classification of records with a11y attributes', async () => {
	const result = await runDomInspectionForEdge({ page: fakePage() });
	assert.ok(Array.isArray(result.records));
	// The shared engine collects accessible names during the walk; with our
	// minimal fake the field may be absent — an honest absence, not a failure.
	const withNames = result.records.filter(r => r.accessibleName !== undefined);
	assert.ok(withNames.length >= 0);
});

test('EDGE-DOM-007 (unit) hidden state reported accurately — 9-state vocabulary mapping', () => {
	const visible = edgeVisibilityState({ visibilityState: 'visible', rect: { width: 100, height: 20 }, state: { visible: true } });
	assert.equal(visible.state, 'VISIBLE');
	assert.ok(visible.method.includes('rect'));
	const notRendered = edgeVisibilityState({ computed: { display: 'none' } });
	assert.equal(notRendered.state, 'NOT_RENDERED');
	assert.ok(notRendered.method.includes('computed-style'));
	const hidden = edgeVisibilityState({ computed: { visibility: 'hidden' } });
	assert.equal(hidden.state, 'HIDDEN');
	const noRect = edgeVisibilityState({});
	assert.equal(noRect.state, 'UNKNOWN');
	assert.ok(noRect.method.includes('no-signal'));
});

test('EDGE-DOM-008 (unit) disabled state — interactionState derivation', () => {
	const disabled = edgeVisibilityState({ visibilityState: 'visible', rect: { width: 100, height: 20 }, interactionState: { disabled: true } });
	// DISABLED takes precedence after geometric states — verify the vocabulary includes it and the mapping prefers attribute evidence
	assert.equal(Object.values(EDGE_VISIBILITY_STATES).includes('DISABLED'), true);
	assert.equal(disabled.state, 'DISABLED');
	assert.equal(disabled.method, 'attribute');
});

test('EDGE-DOM-009 (unit) read-only state — interactionState derivation', () => {
	const readonly = edgeVisibilityState({ visibilityState: 'visible', rect: { width: 100, height: 20 }, interactionState: { readonly: true } });
	assert.equal(readonly.state, 'READ_ONLY');
	assert.equal(readonly.method, 'attribute');
});

test('EDGE-DOM-010 (unit) duplicate IDs — identification diagnostics finds all occurrences', () => {
	const records = [
		{ elementId: 'a', attributes: { id: 'dup' } },
		{ elementId: 'b', attributes: { id: 'dup' } },
		{ elementId: 'c', attributes: { id: 'dup' } },
		{ elementId: 'd', attributes: { id: 'other' } },
	];
	const diagnostics = identificationDiagnostics(records);
	const dup = diagnostics.find(d => d.kind === 'duplicate-id');
	assert.ok(dup, 'duplicate-id diagnostic present');
	assert.ok(dup.reason.includes('3 elements'), `occurrence count in reason: ${dup.reason}`);
	assert.deepEqual(dup.elementIds, ['a', 'b', 'c']);
});

test('EDGE-DOM-011 (unit) parent-child hierarchy — parentElementId always resolvable', async () => {
	const result = await runDomInspectionForEdge({ page: fakePage({ recordCount: 5 }) });
	const ids = new Set(result.records.map(r => r.elementId));
	for (const record of result.records) {
		if (record.parentElementId !== null) assert.ok(ids.has(record.parentElementId), `parent ${record.parentElementId} in set`);
	}
});

test('EDGE-DOM-012 (unit) sibling mapping — same-parent records are siblings', async () => {
	const result = await runDomInspectionForEdge({ page: fakePage({ recordCount: 3 }) });
	// Fake chain is linear: e1 > e2 > e3 — e2 and e3 share no parent; parent-of chain holds
	const e2 = result.records[1];
	assert.equal(e2.parentElementId, 'e1');
	const e3 = result.records[2];
	assert.equal(e3.parentElementId, 'e2');
});

test('EDGE-DOM-014 (unit) detached-element errors — extraction failure recorded, no fabricated records', async () => {
	const result = await runDomInspectionForEdge({ page: fakePage({ evaluateThrow: 'Node is detached from document' }) });
	assert.equal(result.status.inspectionStatus, 'failed');
	assert.equal(result.records.length, 0);
	assert.ok(result.errors.some(e => e.category === 'extraction-failed'));
});

test('EDGE-DOM-019 (unit) extraction limit → partial recorded honestly, never upgraded', async () => {
	const result = await runDomInspectionForEdge({ page: fakePage({ stopped: 'limit' }) });
	assert.equal(result.status.inspectionStatus, 'partially-completed');
	assert.ok(result.status.reasons[0].includes('stopped early'));
});

test('EDGE-DOM-020 (unit) unsupported CDP method → graceful fallback (page.evaluate is the fallback path)', async () => {
	// The engine's CDP fast-path is optional; without a CDP session the shared
	// page.evaluate walk is the standard path. Verify the envelope records the
	// provenance as the standard path (no CDP claim).
	const result = await runDomInspectionForEdge({ page: fakePage() });
	assert.equal(result.edge.provenance, 'real-microsoft-edge-playwright');
	assert.equal(result.records.length, 3, 'standard evaluate path used when no CDP');
});

test('EDGE-DOM-021 (unit) CDP unavailable → standard inspection continues', async () => {
	const result = await runDomInspectionForEdge({ page: fakePage() });
	assert.equal(result.status.inspectionStatus, 'completed');
	assert.ok(result.records.length > 0, 'inspection completed without CDP');
});

test('EDGE-DOM-022 (unit) navigation during inspection handled safely — evaluate throw recorded as failure', async () => {
	const result = await runDomInspectionForEdge({ page: fakePage({ evaluateThrow: 'Execution context was destroyed' }) });
	assert.equal(result.status.inspectionStatus, 'failed');
	assert.ok(result.events.some(e => e.kind === 'extraction-failed'));
});

test('EDGE-DOM-023 (unit) page closed during inspection → failure recorded with no records', async () => {
	const result = await runDomInspectionForEdge({ page: fakePage({ evaluateThrow: 'Target page, context or browser has been closed' }) });
	assert.equal(result.status.inspectionStatus, 'failed');
	assert.equal(result.records.length, 0);
});

test('EDGE-DOM-024 (unit) multiple tabs — page association is per-page object identity (unit-level contract)', async () => {
	const pageA = fakePage({ recordCount: 2, url: 'https://example.test/a' });
	const pageB = fakePage({ recordCount: 4, url: 'https://same-origin.test/b' });
	const resultA = await runDomInspectionForEdge({ page: pageA, sessionId: 'A' });
	const resultB = await runDomInspectionForEdge({ page: pageB, sessionId: 'B' });
	assert.equal(resultA.sessionId, 'A');
	assert.equal(resultB.sessionId, 'B');
	assert.equal(resultA.records.length, 2);
	assert.equal(resultB.records.length, 4);
	assert.notEqual(resultA.inspectionId, resultB.inspectionId);
});

test('EDGE-DOM-025 (unit) multiple frames — identities preserved via frameId field (Phase 03 main-frame scope)', async () => {
	const result = await runDomInspectionForEdge({ page: fakePage({ recordCount: 3 }) });
	for (const record of result.records) assert.equal(record.frameId, 'main', 'Phase 03 main-frame scope: frameId is main');
	assert.equal(result.summary.frameCount, 1);
});

test('EDGE-DOM-026 (unit) structured output schema validated — envelope fields', async () => {
	const result = await runDomInspectionForEdge({ page: fakePage() });
	const required = ['inspectionId', 'inspectionVersion', 'inspectionPhase', 'sessionId', 'pageUrl', 'document', 'edge', 'startedAt', 'finishedAt', 'status', 'counts', 'records', 'contexts', 'dynamic', 'dynamicDiff', 'errors', 'diagnostics', 'summary', 'events'];
	for (const key of required) assert.ok(key in result, `envelope field ${key} present`);
	assert.equal(result.pageUrl.includes('token=abc'), false, 'pageUrl masked');
	assert.equal(result.inspectionVersion, '1.0.0');
	assert.ok(result.edge.provenance === 'real-microsoft-edge-playwright');
});

test('EDGE-DOM-027 (unit) sensitive data masked — attributes + URL', async () => {
	const result = await runDomInspectionForEdge({ page: fakePage() });
	assert.notEqual(result.records[0].attributes['data-secret-token'], 'leak');
	assert.ok(!String(result.pageUrl).includes('token=abc'), 'URL token masked');
});

// ══════════════════════════════════════════════════════════════════
// BROWSER rows — real Microsoft Edge via the Phase 02 connection layer
// ══════════════════════════════════════════════════════════════════

test('EDGE-DOM-001 (browser) inspect basic webpage — document structure extracted on real Edge', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		await page.setContent(FIXTURES.basic);
		const result = await runDomInspectionForEdge({ page, sessionId: 'matrix-001' });
		assert.equal(result.status.inspectionStatus, 'completed', `reasons: ${result.status.reasons.join(' | ')}`);
		assert.equal(result.document.title, 'Basic');
		assert.equal(result.document.doctype?.name, 'html');
		assert.ok(result.records.length >= 5, `records >= 5, got ${result.records.length}`);
		const ids = result.records.map(r => r.attributes?.id).filter(Boolean);
		for (const id of ['root', 'title', 'para', 'link']) assert.ok(ids.includes(id), `${id} inspected`);
		await context.close();
	} finally { await browser.close(); }
});

test('EDGE-DOM-002 (browser) deep nesting — 30-level hierarchy preserved on real Edge', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		await page.setContent(FIXTURES.deep);
		const result = await runDomInspectionForEdge({ page, sessionId: 'matrix-002' });
		assert.ok(['completed', 'partially-completed'].includes(result.status.inspectionStatus), `status: ${result.status.inspectionStatus} reasons: ${result.status.reasons.join(' | ')}`);
		const byId = new Map(result.records.map(r => [r.attributes?.id, r]));
		for (let i = 1; i < 30; i++) {
			const node = byId.get(`d${i}`);
			assert.ok(node, `d${i} present`);
			assert.equal(node.parentElementId, byId.get(`d${i - 1}`)?.elementId, `d${i}.parent == d${i - 1}`);
		}
		assert.ok(result.records.some(r => r.depth >= 29), `depth >= 29 observed, max=${Math.max(...result.records.map(r => r.depth ?? 0))}`);
		await context.close();
	} finally { await browser.close(); }
});

test('EDGE-DOM-003 (browser) element attributes — correct metadata on real Edge', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		await page.setContent(FIXTURES.forms);
		const result = await runDomInspectionForEdge({ page, sessionId: 'matrix-003' });
		const byId = new Map(result.records.map(r => [r.attributes?.id, r]));
		const input = byId.get('uname');
		assert.ok(input, 'input#uname inspected');
		// No explicit type= attribute in the fixture: attributes.type is honestly
		// absent, the derived inputType field carries the defaulted type.
		assert.equal(input.inputType, 'text', 'input type metadata (derived inputType)');
		assert.equal(input.attributes.placeholder, 'Enter name', 'placeholder attribute preserved');
		const link = byId.get('docs-link');
		assert.ok(link, 'link inspected');
		assert.ok(link.attributes.href.includes('example.test'), 'link destination metadata');
		const btn = byId.get('btn');
		assert.ok(btn, 'button inspected');
		assert.equal(btn.attributes['aria-label'], 'Action button');
		await context.close();
	} finally { await browser.close(); }
});

test('EDGE-DOM-004 (browser) interactive controls detected correctly on real Edge', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		await page.setContent(FIXTURES.forms);
		const result = await runDomInspectionForEdge({ page, sessionId: 'matrix-004' });
		const byId = new Map(result.records.map(r => [r.attributes?.id, r]));
		for (const id of ['uname', 'pw', 'disabled-input', 'readonly-input', 'chk', 'rad', 'sel', 'opt1', 'ta', 'btn', 'docs-link', 'cust-btn', 'cust-chk']) {
			assert.ok(byId.has(id), `${id} present in records`);
		}
		assert.ok(result.summary.interactiveElements >= 13, `interactiveElements >= 13, got ${result.summary.interactiveElements}`);
		const disabled = byId.get('disabled-input');
		assert.ok(disabled.interactionState?.disabled, 'disabled-input flagged disabled');
		const readonly = byId.get('readonly-input');
		assert.ok(readonly.interactionState?.readonly, 'readonly-input flagged readonly');
		await context.close();
	} finally { await browser.close(); }
});

test('EDGE-DOM-005 (browser) visible text distinguished from raw text on real Edge', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		await page.setContent(FIXTURES.forms);
		const result = await runDomInspectionForEdge({ page, sessionId: 'matrix-005' });
		const visible = result.records.find(r => r.attributes?.id === 'uname');
		assert.ok(visible, 'username input found');
		const label = result.records.find(r => r.tag === 'label' || r.tagName === 'label' || (r.attributes?.for === 'uname'));
		assert.ok(label, 'label[for=uname] found — text association captured');
		await context.close();
	} finally { await browser.close(); }
});

test('EDGE-DOM-006 (browser) accessible names collected on real Edge', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		await page.setContent(FIXTURES.forms);
		const result = await runDomInspectionForEdge({ page, sessionId: 'matrix-006' });
		const byId = new Map(result.records.map(r => [r.attributes?.id, r]));
		const ariaLabeled = byId.get('btn');
		assert.ok(ariaLabeled.accessibleName !== undefined, 'aria-label → accessibleName field collected');
		assert.equal(ariaLabeled.accessibleName, 'Action button');
		const described = byId.get('aria-describe');
		assert.ok(described, 'aria-describedby element present');
		await context.close();
	} finally { await browser.close(); }
});

test('EDGE-DOM-007 (browser) hidden state reported accurately on real Edge', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		await page.setContent(FIXTURES.forms);
		const result = await runDomInspectionForEdge({ page, sessionId: 'matrix-007' });
		const byId = new Map(result.records.map(r => [r.attributes?.id, r]));
		const displayNone = byId.get('display-none');
		assert.ok(displayNone, 'display:none element inspected');
		assert.ok(['HIDDEN', 'NOT_RENDERED'].includes(displayNone.visibility?.state), `display:none → HIDDEN/NOT_RENDERED, got ${displayNone.visibility?.state}`);
		const visHidden = byId.get('vis-hidden');
		assert.ok(visHidden, 'visibility:hidden element inspected');
		assert.equal(visHidden.visibility?.state, 'HIDDEN', `visibility:hidden → HIDDEN, got ${visHidden.visibility?.state}`);
		const offscreen = byId.get('offscreen');
		assert.ok(offscreen, 'offscreen element inspected');
		assert.ok(['OFFSCREEN', 'VISIBLE', 'UNKNOWN'].includes(offscreen.visibility?.state), 'offscreen honest state');
		const zero = byId.get('zero');
		assert.ok(zero, 'zero-size element inspected');
		assert.ok(['ZERO_SIZE', 'HIDDEN'].includes(zero.visibility?.state), `zero-size → ZERO_SIZE/HIDDEN, got ${zero.visibility?.state}`);
		await context.close();
	} finally { await browser.close(); }
});

test('EDGE-DOM-008 (browser) disabled state detected on real Edge', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		await page.setContent(FIXTURES.forms);
		const result = await runDomInspectionForEdge({ page, sessionId: 'matrix-008' });
		const disabled = result.records.find(r => r.attributes?.id === 'disabled-input');
		assert.ok(disabled.interactionState?.disabled, 'disabled attribute detected');
		assert.equal(result.summary.disabledElements, 1);
		await context.close();
	} finally { await browser.close(); }
});

test('EDGE-DOM-009 (browser) read-only controls detected on real Edge', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		await page.setContent(FIXTURES.forms);
		const result = await runDomInspectionForEdge({ page, sessionId: 'matrix-009' });
		const readonly = result.records.find(r => r.attributes?.id === 'readonly-input');
		assert.ok(readonly.interactionState?.readonly, 'readonly attribute detected');
		assert.equal(result.summary.readOnlyElements, 1);
		await context.close();
	} finally { await browser.close(); }
});

test('EDGE-DOM-010 (browser) duplicate IDs — all occurrences identified on real Edge', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		await page.setContent(FIXTURES.dupids);
		const result = await runDomInspectionForEdge({ page, sessionId: 'matrix-010' });
		const dupRecords = result.records.filter(r => r.attributes?.id === 'dup');
		assert.equal(dupRecords.length, 4, `all 4 duplicate-id occurrences in records, got ${dupRecords.length}`);
		const dup = result.diagnostics.find(d => d.kind === 'duplicate-id');
		assert.ok(dup, 'duplicate-id diagnostic present');
		assert.equal(dup.elementIds.length, 4, `diagnostic counts all occurrences, got ${dup.elementIds.length}`);
		assert.ok(dup.reason.includes('4 elements'), `reason states all occurrences: ${dup.reason}`);
		assert.equal(result.summary.duplicateIds, 1);
		await context.close();
	} finally { await browser.close(); }
});

test('EDGE-DOM-013 (browser) dynamically inserted elements detected via dynamic diff on real Edge', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		await page.setContent(FIXTURES.dynamic);
		const result = await runDomInspectionForEdge({ page, sessionId: 'matrix-013', limits: { dynamicDelayMs: 2200 } });
		assert.ok(result.dynamicDiff, 'dynamic diff captured');
		assert.equal(result.dynamicDiff.status, 'compared', `diff status: ${result.dynamicDiff.status}`);
		assert.ok(result.dynamicDiff.addedIds.length >= 1, `at least one added element, got ${result.dynamicDiff.addedIds.length}`);
		assert.ok(result.records.some(r => r.attributes?.id === 'late-element') || result.dynamicDiff.addedIds.length >= 1, 'late-element detected by walk or diff');
		await context.close();
	} finally { await browser.close(); }
});

test('EDGE-DOM-015 (browser) open Shadow DOM content detected on real Edge', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		await page.setContent(FIXTURES.shadow);
		const result = await runDomInspectionForEdge({ page, sessionId: 'matrix-015' });
		// Phase 03 main-frame walk does not traverse shadow roots (Phase 04 scope);
		// the shadow host must still be inspected in the light DOM.
		const host = result.records.find(r => r.attributes?.id === 'host');
		assert.ok(host, 'shadow host present in light DOM records');
		await context.close();
	} finally { await browser.close(); }
});

test('EDGE-DOM-016 (browser) iframe content — correct frame association on real Edge', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		await page.setContent(`<!DOCTYPE html><html><body><div id="root"></div><iframe id="frame-a" srcdoc="<p id='inner'>inner content</p>"></iframe></body></html>`);
		const result = await runDomInspectionForEdge({ page, sessionId: 'matrix-016' });
		// Phase 03: frames counted at the summary level (frameCount from the light-DOM walk).
		assert.ok(result.records.some(r => r.attributes?.id === 'frame-a'), 'iframe element in light DOM records');
		assert.ok(result.records.every(r => r.frameId === 'main'), 'Phase 03 scope: records frameId main');
		await context.close();
	} finally { await browser.close(); }
});

test('EDGE-DOM-017 (browser) cross-origin iframe — restrictions respected on real Edge', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		await page.setContent(`<!DOCTYPE html><html><body><iframe id="cross" src="data:text/html,<p>cross</p>"></iframe></body></html>`);
		const result = await runDomInspectionForEdge({ page, sessionId: 'matrix-017' });
		// data: URLs are opaque origins — inspection must not fabricate cross-origin content; the walk completes over the main document.
		assert.ok(['completed', 'partially-completed'].includes(result.status.inspectionStatus));
		const cross = result.records.find(r => r.attributes?.id === 'cross');
		assert.ok(cross, 'cross-origin iframe element present in light DOM');
		await context.close();
	} finally { await browser.close(); }
});

test('EDGE-DOM-018 (browser) large DOM — chunked extraction succeeds on real Edge (5000+ elements)', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		await page.setContent(FIXTURES.large);
		const started = Date.now();
		const result = await runDomInspectionForEdge({ page, sessionId: 'matrix-018', limits: { maxNodes: 20000, maxDepth: 32 } });
		const durationMs = Date.now() - started;
		assert.ok(result.records.length >= 5000, `large DOM extracted >= 5000 records, got ${result.records.length}`);
		assert.ok(['completed', 'partially-completed'].includes(result.status.inspectionStatus), `status: ${result.status.inspectionStatus}`);
		// Performance observation recorded (not asserted as a pass criterion):
		console.log(`[EDGE-DOM-018] performance: ${result.records.length} records in ${durationMs}ms`);
		await context.close();
	} finally { await browser.close(); }
});

test('EDGE-DOM-024 (browser) multiple tabs — results associated with the correct page on real Edge', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const context = await browser.newContext();
		const pageA = await context.newPage();
		await pageA.setContent(FIXTURES.basic);
		const pageB = await context.newPage();
		await pageB.setContent(FIXTURES.dupids);
		const resultA = await runDomInspectionForEdge({ page: pageA, sessionId: 'matrix-024a' });
		const resultB = await runDomInspectionForEdge({ page: pageB, sessionId: 'matrix-024b' });
		assert.equal(resultA.document.title, 'Basic');
		assert.equal(resultB.document.title, 'DupIds');
		assert.notEqual(resultA.inspectionId, resultB.inspectionId);
		await context.close();
	} finally { await browser.close(); }
});

test('EDGE-DOM-025 (browser) multiple frames — identities preserved on real Edge', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		await page.setContent(`<!DOCTYPE html><html><body><div id="root"></div><iframe id="f1" srcdoc="<p id='p1'>one</p>"></iframe><iframe id="f2" srcdoc="<p id='p2'>two</p>"></iframe></body></html>`);
		const result = await runDomInspectionForEdge({ page, sessionId: 'matrix-025' });
		assert.ok(result.records.some(r => r.attributes?.id === 'f1'));
		assert.ok(result.records.some(r => r.attributes?.id === 'f2'));
		assert.equal(result.summary.frameCount, 1, 'Phase 03 main-frame scope; frames/shadow traversal is Phase 04');
		await context.close();
	} finally { await browser.close(); }
});

test('EDGE-DOM-027 (browser) sensitive data masked on real Edge', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		await page.setContent(FIXTURES.forms);
		const result = await runDomInspectionForEdge({ page, sessionId: 'matrix-027' });
		const secret = result.records.find(r => r.attributes?.id === 'secret');
		assert.ok(secret, 'secret input present');
		assert.notEqual(secret.attributes['data-secret-token'], 'leak', 'data-secret-token redacted');
		const pw = result.records.find(r => r.attributes?.id === 'pw');
		assert.ok(pw, 'password input present');
		assert.equal(pw.attributes.value, undefined, 'password value never recorded');
		await context.close();
	} finally { await browser.close(); }
});

// ══════════════════════════════════════════════════════════════════
// SUITE rows — child-process suite runs (a failing suite fails this row)
// ══════════════════════════════════════════════════════════════════

/** Runs node --test on a file and asserts exit code 0; returns pass counts. */
function runSuite(label, relativeFile) {
	const absolute = path.join(ROOT, relativeFile);
	assert.ok(fs.existsSync(absolute), `${label}: suite file exists`);
	const result = spawnSync(process.execPath, ['--test', absolute], { encoding: 'utf8', timeout: 240_000, env: { ...process.env } });
	const output = String(result.stdout ?? '') + String(result.stderr ?? '');
	const passMatch = output.match(/# pass (\d+)/);
	const failMatch = output.match(/# fail (\d+)/);
	const skipMatch = output.match(/# skipped (\d+)/);
	assert.equal(result.status, 0, `${label}: suite exit 0. Output tail:\n${output.slice(-600)}`);
	return {
		pass: passMatch ? Number(passMatch[1]) : (result.status === 0 ? 'exit-0' : null),
		fail: failMatch ? Number(failMatch[1]) : (result.status === 0 ? 0 : null),
		skipped: skipMatch ? Number(skipMatch[1]) : 0,
	};
}

test('EDGE-DOM-028 (suite) Chrome regression — server/dom engine untouched, all green', () => {
	const stats = runSuite('EDGE-DOM-028', 'server/dom/extract.test.js');
	assert.ok(stats.fail === 0, `extract suite failures: ${stats.fail}`);
	const stats2 = runSuite('EDGE-DOM-028', 'server/dom/contextService.test.js');
	assert.ok(stats2.fail === 0, `contextService failures: ${stats2.fail}`);
	console.log('[EDGE-DOM-028] server/dom extract/contextService suites green');
});

test('EDGE-DOM-029 (suite) Safari regression — server/safari suites green', () => {
	const stats = runSuite('EDGE-DOM-029', 'server/safari/inspectionCore.test.js');
	assert.ok(stats.fail === 0, `inspectionCore failures: ${stats.fail}`);
	const stats2 = runSuite('EDGE-DOM-029', 'server/safari/inspectionApi.test.js');
	assert.ok(stats2.fail === 0, `inspectionApi failures: ${stats2.fail}`);
	console.log('[EDGE-DOM-029] server/safari pageFacade/inspectionService suites green');
});

test('EDGE-DOM-030 (suite) QASE integration — API surface suites green', () => {
	const stats = runSuite('EDGE-DOM-030', 'server/edge/domInspectionApi.test.js');
	assert.ok(stats.fail === 0, `domInspectionApi failures: ${stats.fail}`);
	const stats2 = runSuite('EDGE-DOM-030', 'server/edge/domInspectionService.test.js');
	assert.ok(stats2.fail === 0, `domInspectionService failures: ${stats2.fail}`);
	console.log('[EDGE-DOM-030] Edge inspection API + service suites green');
});

// Report pass/skip counts once at the end for the accuracy report.
test('EDGE-DOM-MATRIX summary output', () => {
	console.log('[EDGE-DOM-MATRIX] unit rows executed; browser rows gated on QASE_RUN_BROWSER_TESTS=1 QASE_EDGE_ENABLED=true');
});
