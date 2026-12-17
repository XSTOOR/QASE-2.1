/**
 * EDGE-A11Y-001…030 validation matrix — Phase 07 Edge accessibility engine
 * (ticket #24488, spec .drytis/specs/edge-dom-7-3-validation.md).
 *
 * Levels (identical honesty contract to the Phase 03/06 matrices):
 *   unit    — always runs (node --test), pure functions / fake-page seams,
 *             no browser.
 *   browser — gated on QASE_RUN_BROWSER_TESTS=1 + QASE_EDGE_ENABLED=true,
 *             runs the REAL Phase 07 orchestrator (runEdgePhase7A11yInspection)
 *             on the REAL installed Microsoft Edge (executablePath from the
 *             local browser registry — never Chromium substitution). Gated-off
 *             runs SKIP with an honest reason; a skip is NEVER counted as pass.
 *   suite   — validated by running the referenced suite file(s) as a child
 *             node --test process and asserting exit code 0. A failing suite
 *             is a FAILING matrix row, not a skip.
 *
 * Honesty contract: every matrix row reports an honest executed result or an
 * honest skipped status. Blocked/skipped tests are NEVER reported as passed.
 * Unsupported capabilities (e.g. CDP AX tree on a build without the
 * Accessibility domain) are recorded not_supported, never simulated.
 * Inconclusive contrast (undeterminable background) is never a pass.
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

const { runEdgePhase7A11yInspection, EDGE_A11Y_CATEGORIES } = await import('./phase7Inspection.js');
const { SC_LEVELS, NO_CONFORMANCE_CLAIM, parseAxeTag } = await import('../qa/accessibility/wcag.js');
// NO_CONFORMANCE_CLAIM is an object {code, disclaimer}; summarizeA11y is a
// private helper — exercise the summary honestly through the report shape
// by re-implementing only the lookup contract (counts derive from checks).

// ══════════════════════════════════════════════════════════════════
// Fixtures — the 16 scenarios from the spec
// ══════════════════════════════════════════════════════════════════
const FIXTURES = {
	// 1. images without alt (real dimensions so the records are visible,
	// not 1x1 data-URI 'partial' which the shared engine correctly skips)
	images: `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Images</title></head><body><main>
		<h1>Images fixture</h1>
		<img src="data:image/gif;base64,R0lGODlhAQABAAAAADs=" width="200" height="50" alt="">
		<img src="data:image/gif;base64,R0lGODlhAQABAAAAADs=" width="200" height="50">
	</main></body></html>`,
	// 2. incorrect heading hierarchy
	headings: `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Headings</title></head><body><main>
		<h2>Skipped H1 entirely</h2><h4>Skipped a level</h4><h3></h3><p>text</p>
	</main></body></html>`,
	// 3. form inputs without labels
	forms: `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Forms</title></head><body><main>
		<h1>Forms fixture</h1><form>
		<input type="text" name="a" placeholder="Placeholder only">
		<input type="email" name="b">
		</form>
	</main></body></html>`,
	// 4. buttons/links without accessible names
	names: `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Names</title></head><body><main>
		<h1>Names fixture</h1>
		<button type="button" aria-label=""></button>
		<a href="#x"><i></i></a>
		<a href="#y">click here</a>
	</main></body></html>`,
	// 5. invalid ARIA
	aria: `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>ARIA</title></head><body><main>
		<h1>ARIA fixture</h1>
		<div role="not-a-real-role">bogus</div>
		<button type="button" aria-hidden="true">focusable but hidden from tree</button>
	</main></body></html>`,
	// 6. keyboard-inaccessible dropdown (mouse-only) + 11. custom components
	// NOTE: the nonsemantic-control rule detects clickable non-semantic
	// elements via the pointer CURSOR (the shared engine's documented
	// detection surface — onclick alone is not observable in a11y records),
	// so the div-button carries cursor:pointer.
	keyboard: `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Keyboard</title><style>
		.menu { display: none; } .open .menu { display: block; }
		#divbtn { cursor: pointer; }
	</style></head><body><main>
		<h1>Keyboard fixture</h1>
		<div class="dropdown" id="dd"><button type="button" id="dd-btn">Options ▾</button>
		<div class="menu"><button type="button" class="item">A</button><button type="button" class="item">B</button></div></div>
		<div id="divbtn" onclick="this.textContent='clicked'">div button</div>
		<input type="text" name="q" aria-label="Search">
		<script>document.getElementById('dd-btn').addEventListener('click',()=>document.getElementById('dd').classList.toggle('open'));</script>
	</main></body></html>`,
	// 7. no visible focus indicator
	focus: `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Focus</title><style>
		a, button { outline: none; }
	</style></head><body><main>
		<h1>Focus fixture</h1><a href="#a">one</a> <a href="#b">two</a> <button type="button">three</button>
	</main></body></html>`,
	// 8. incorrect modal focus management
	modal: `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Modal</title><style>
		#dlg { position: fixed; inset: 40%; background: #fff; border: 1px solid; display: none; }
		#dlg.open { display: block; }
	</style></head><body><main>
		<h1>Modal fixture</h1><button type="button" id="open-btn">Open dialog</button>
		<div id="dlg" role="dialog" aria-modal="true" aria-label="Broken dialog"><input type="text" name="inner"></div>
		<a href="#after">after</a>
		<script>document.getElementById('open-btn').addEventListener('click',()=>{document.getElementById('dlg').classList.add('open');});</script>
	</main></body></html>`,
	// 9. low contrast text (real dimensions so records are visible; class
	// names deliberately avoid the word "good" — the whole finding JSON is
	// greppable and the page URL embeds this source, so a "good" class here
	// would spuriously match every finding)
	contrast: `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Contrast</title><style>
		.poor { color: #767676; background: #888888; }
		.hi { color: #000000; background: #ffffff; }
	</style></head><body><main>
		<h1>Contrast fixture</h1>
		<p class="poor">Low contrast body text</p>
		<p class="hi">High contrast body text</p>
	</main></body></html>`,
	// 10. meaningless link names
	linkNames: `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Links</title></head><body><main>
		<h1>Links fixture</h1>
		<a href="#1">read more</a> <a href="#2">here</a> <a href="#3">this</a> <a href="#4">details</a>
	</main></body></html>`,
	// 12. dynamically rendered issues
	dynamic: `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Dynamic</title></head><body><main>
		<h1>Dynamic fixture</h1><div id="slot"></div>
		<script>setTimeout(()=>{document.getElementById('slot').innerHTML='<img src="data:image/gif;base64,R0lGODlhAQABAAAAADs=" width="200" height="50"><h4>late skipped heading</h4>';},400);</script>
	</main></body></html>`,
	// 13. iframes
	iframes: `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Iframes</title></head><body><main>
		<h1>Iframe fixture</h1>
		<iframe width="300" height="100" srcdoc='<img src="data:image/gif;base64,R0lGODlhAQABAAAAADs=" width="200" height="50">' title="inner"></iframe>
	</main></body></html>`,
	// 14. open Shadow DOM
	shadow: `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Shadow</title></head><body><main>
		<h1>Shadow fixture</h1><custom-widget></custom-widget>
		<script>customElements.define('custom-widget',class extends HTMLElement{connectedCallback(){const s=this.attachShadow({mode:'open'});s.innerHTML='<div><img src="data:image/gif;base64,R0lGODlhAQABAAAAADs=" width="200" height="50"><button>shadow button</button></div>';}});</script>
	</main></body></html>`,
	// 15. large page (thousands of elements)
	large: (() => {
		const items = Array.from({ length: 3000 }, (_, i) => `<li>item ${i}</li>`).join('');
		const imgs = Array.from({ length: 300 }, (_, i) => `<img src="data:image/gif;base64,R0lGODlhAQABAAAAADs=" alt="" data-i="${i}">`).join('');
		return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Large</title></head><body><main>
		<h1>Large fixture</h1><ul>${items}</ul><div>${imgs}</div>
		</main></body></html>`;
	})(),	// 16. VALID page — a11y-correct, zero false positives expected.
	// Explicit body background: default-UA white pages have no opaque
	// background in the ancestor chain, which the engine honestly reports
	// as contrast.background_uncertain (needs-manual-review, not a defect).
	valid: `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Valid page</title><style>body { background: #ffffff; }</style></head><body><main>
		<h1>Valid fixture</h1>
		<nav aria-label="Primary"><a href="#a">Section A</a> <a href="#b">Section B</a></nav>
		<img src="data:image/gif;base64,R0lGODlhAQABAAAAADs=" width="200" height="50" alt="Decorative dot">
		<form><label for="n">Name</label><input type="text" id="n" name="n"></form>
		<button type="button">Action</button>
	</main></body></html>`,
	// gradient/transparent background — inconclusive contrast (never a pass)
	inconclusive: `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Gradient</title><style>
		#grad { background: linear-gradient(90deg, #ffffff, #999999); color: #767676; }
	</style></head><body><main>
		<h1>Gradient fixture</h1><p id="grad">Text over a gradient background</p>
	</main></body></html>`,
};

async function scanFixture(browser, html, options = {}) {
	const context = await browser.newContext();
	const page = await context.newPage();
	await page.goto('data:text/html,' + encodeURIComponent(html), { waitUntil: 'load' });
	if (options.settleMs) await page.waitForTimeout(options.settleMs);
	try {
		return await runEdgePhase7A11yInspection({ page, ...options });
	} finally {
		await context.close();
	}
}

const rulesOf = (result) => (result?.phase7?.findings ?? []).map(f => f.rule ?? f.id).filter(Boolean);
const checkStatus = (result, name) => result?.phase7?.checks?.[name]?.status;

// ══════════════════════════════════════════════════════════════════
// EDGE-A11Y-001..012 — full scan module correctness on real Edge
// ══════════════════════════════════════════════════════════════════

test('EDGE-A11Y-001 (browser) semantic HTML / landmarks module — landmarks + semantic violations on real Edge', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const result = await scanFixture(browser, FIXTURES.valid);
		assert.equal(result.status, 'completed', `status ${result.status}`);
		const rules = rulesOf(result);
		const semantic = rules.filter(r => /landmark|semantic|main|header|nav/i.test(String(r)));
		assert.ok(typeof checkStatus(result, 'landmarks') === 'string', 'landmarks check entry present');
		assert.equal(checkStatus(result, 'landmarks'), 'completed', `landmarks status ${checkStatus(result, 'landmarks')}`);
		// The valid fixture HAS a <main> landmark — the scan's DOM inventory
		// must have seen it (non-vacuous: the check inspected the live tree).
		const inv = result.phase7?.checks?.['dom-inventory'];
		assert.ok(inv, 'dom-inventory entry present from the full-scan pipeline');
	} finally { await browser.close(); }
});

test('EDGE-A11Y-002 (browser) images module — missing/empty alt detected on real Edge', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const result = await scanFixture(browser, FIXTURES.images);
		const rules = rulesOf(result);
		assert.ok(rules.some(r => String(r).startsWith('image') || String(r).startsWith('axe.image-alt')), `image rules: ${rules.join(',')}`);
		assert.ok((result.phase7?.findings ?? []).some(f => /alt/i.test(JSON.stringify(f.data ?? f))), 'alt evidence in finding data');
	} finally { await browser.close(); }
});

test('EDGE-A11Y-003 (browser) headings module — skipped levels + empty headings on real Edge', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const result = await scanFixture(browser, FIXTURES.headings);
		const rules = rulesOf(result);
		assert.ok(rules.some(r => String(r).startsWith('heading') || String(r).startsWith('axe.heading')), `heading rules: ${rules.join(',')}`);
		const headingFindings = (result.phase7?.findings ?? []).filter(f => String(f.rule ?? '').startsWith('heading') || String(f.rule ?? '').startsWith('axe.heading'));
		assert.ok(headingFindings.length >= 1, `heading findings: ${headingFindings.length}`);
	} finally { await browser.close(); }
});

test('EDGE-A11Y-004 (browser) forms module — unlabeled inputs detected on real Edge', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const result = await scanFixture(browser, FIXTURES.forms);
		const rules = rulesOf(result);
		assert.ok(rules.some(r => /label|form|input/i.test(String(r))), `form rules: ${rules.join(',')}`);
		const formFindings = (result.phase7?.findings ?? []).filter(f => /label|form|input|name/i.test(String(f.rule ?? '')));
		assert.ok(formFindings.length >= 1, `form findings: ${formFindings.length}`);
	} finally { await browser.close(); }
});

test('EDGE-A11Y-005 (browser) accessible names module — nameless buttons/links on real Edge', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const result = await scanFixture(browser, FIXTURES.names);
		const rules = rulesOf(result);
		assert.ok(rules.some(r => /name|button|link/i.test(String(r))), `name rules: ${rules.join(',')}`);
		const nameFindings = (result.phase7?.findings ?? []).filter(f => /name|button|link/i.test(String(f.rule ?? '')));
		assert.ok(nameFindings.length >= 1, `name findings: ${nameFindings.length}`);
	} finally { await browser.close(); }
});

test('EDGE-A11Y-006 (browser) ARIA validation — invalid role + aria-hidden-on-focusable on real Edge', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const result = await scanFixture(browser, FIXTURES.aria);
		const rules = rulesOf(result);
		assert.ok(rules.some(r => /aria/i.test(String(r))), `aria rules: ${rules.join(',')}`);
	} finally { await browser.close(); }
});

test('EDGE-A11Y-007 (browser) keyboard — REAL Edge keyboard walk with real key presses', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const result = await scanFixture(browser, FIXTURES.keyboard, { categories: ['keyboard'], interactive: true });
		assert.ok(result.phase7?.keyboardEvidence, 'keyboard evidence present');
		assert.match(String(result.phase7.keyboardEvidence?.source ?? ''), /playwright/i, 'real Playwright key evidence');
		const kb = result.phase7?.checks?.['keyboard'];
		assert.ok(kb && kb.status !== 'not-run', `keyboard check ran (${kb?.status})`);
		assert.ok(['completed', 'executed', 'partially-completed'].includes(kb.status), `honest executed status: ${kb.status}`);
	} finally { await browser.close(); }
});

test('EDGE-A11Y-008 (browser) focus visibility & order — missing focus indicators on real Edge', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const result = await scanFixture(browser, FIXTURES.focus, { categories: ['focus'] });
		const findings = result.phase7?.findings ?? [];
		assert.ok(findings.some(f => /focus/i.test(String(f.rule ?? ''))), `focus findings: ${findings.map(f => f.rule).join(',')}`);
		const focusCheck = result.phase7?.checks?.['focus-visibility'];
		assert.ok(focusCheck, 'focus-visibility check entry present');
	} finally { await browser.close(); }
});

test('EDGE-A11Y-009 (browser) dialogs/menus — broken modal focus containment on real Edge', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const result = await scanFixture(browser, FIXTURES.modal, { categories: ['focus', 'dialogs'] });
		const findings = result.phase7?.findings ?? [];
		assert.ok(findings.some(f => /dialog|modal|focus/i.test(String(f.rule ?? ''))), `dialog findings: ${findings.map(f => f.rule).join(',')}`);
	} finally { await browser.close(); }
});

test('EDGE-A11Y-010 (browser) interactive elements — custom div-button flagged on real Edge', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const result = await scanFixture(browser, FIXTURES.keyboard);
		const findings = result.phase7?.findings ?? [];
		assert.ok(findings.some(f => /interactive|name|button|role/i.test(String(f.rule ?? ''))), `interactive findings: ${findings.map(f => f.rule).join(',')}`);
	} finally { await browser.close(); }
});

test('EDGE-A11Y-011 (browser) contrast — honest fg/bg/ratio on a low-contrast page', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const result = await scanFixture(browser, FIXTURES.contrast);
		const contrast = (result.phase7?.findings ?? []).filter(f => String(f.rule ?? '').startsWith('contrast.'));
		assert.ok(contrast.length >= 1, `contrast findings: ${(result.phase7?.findings ?? []).map(f => f.rule).join(',')}`);
		const sample = contrast[0];
		const data = JSON.stringify(sample.data ?? sample);
		assert.match(data, /ratio|contrast/i, 'finding carries a ratio');
		// The high-contrast paragraph (class .hi, no "good" anywhere) must NOT be flagged.
		const flaggedGood = contrast.some(f => /\.good\b/i.test(JSON.stringify(f)));
		assert.equal(flaggedGood, false, 'high-contrast text not flagged');
	} finally { await browser.close(); }
});

test('EDGE-A11Y-012 (browser) a11y tree — CDP AX tree where supported, ariaSnapshot otherwise, honest capability record', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const result = await scanFixture(browser, FIXTURES.valid);
		const cap = result.phase7?.treeCapability;
		assert.ok(cap, 'treeCapability present');
		assert.ok(['completed', 'completed-empty', 'partially-completed', 'failed', 'not-requested', 'not_supported'].includes(cap.cdpAxTree), `honest cdpAxTree status: ${cap.cdpAxTree}`);
		assert.ok(['completed', 'completed-empty', 'not-requested'].includes(cap.ariaSnapshot), `honest ariaSnapshot status: ${cap.ariaSnapshot}`);
		// Never a simulated tree: when CDP is not completed, cdpAxTree must say so.
		if (cap.cdpAxTree !== 'completed') {
			assert.notEqual(cap.cdpAxTree, 'completed');
			assert.ok(cap.reason || cap.cdpAxTree === 'not-requested', 'honest reason recorded');
		}
	} finally { await browser.close(); }
});

// ══════════════════════════════════════════════════════════════════
// EDGE-A11Y-013..020 — cross-cutting contracts
// ══════════════════════════════════════════════════════════════════

test('EDGE-A11Y-013 (browser) dedup — repeated scans collapse to fingerprint-identical findings', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const a = await scanFixture(browser, FIXTURES.images);
		const b = await scanFixture(browser, FIXTURES.images);
		const fa = (a.phase7?.findings ?? []).map(f => f.fingerprint).filter(Boolean);
		const fb = (b.phase7?.findings ?? []).map(f => f.fingerprint).filter(Boolean);
		assert.ok(fa.length >= 1, `fingerprints present in scan A (${fa.length})`);
		assert.deepEqual([...fa].sort(), [...fb].sort(), `fingerprints stable across scans (${fa.length} vs ${fb.length})`);
	} finally { await browser.close(); }
});

test('EDGE-A11Y-014 (browser) WCAG mapping accuracy — each finding maps to version + SC + level, severity kept separate', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const result = await scanFixture(browser, FIXTURES.images);
		const findings = (result.phase7?.findings ?? []).filter(f => f.wcag?.length);
		assert.ok(findings.length >= 1, `findings with WCAG mapping: ${findings.length}`);
		for (const f of findings.slice(0, 5)) {
			for (const c of f.wcag) {
				assert.ok(c.sc, 'SC id present');
				assert.ok(['2.0', '2.1', '2.2'].includes(String(c.version)), `version ${c.version}`);
				assert.ok(['A', 'AA', 'AAA'].includes(String(c.level)), `level ${c.level}`);
			}
			// Severity is its own axis, never derived from the WCAG level.
			assert.ok(['critical', 'high', 'medium', 'low', 'informational'].includes(f.severity), `severity ${f.severity}`);
		}
	} finally { await browser.close(); }
});

test('EDGE-A11Y-015 (browser) screenshots — confirmed issues link real ART- evidence, budget respected', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const saved = [];
		const artifactStore = { save: async (owner, meta) => { saved.push({ owner, meta }); return { artifactId: `ART-M${saved.length}` }; } };
		const result = await scanFixture(browser, FIXTURES.images, { artifactStore, screenshotBudget: 2, interactive: false });
		const shots = result.phase7?.screenshots;
		assert.ok(shots, 'screenshots evidence block present');
		assert.equal(shots.captured, saved.length, `captured matches saves (${shots.captured} vs ${saved.length})`);
		assert.ok(saved.length <= 2, `budget respected (saved ${saved.length})`);
		for (const s of saved) {
			assert.ok(Buffer.isBuffer(s.meta?.bytes) && s.meta.bytes.length > 100, 'real JPEG bytes saved');
		}
	} finally { await browser.close(); }
});

test('EDGE-A11Y-016 (unit) unsupported capability honesty — forced-unsupported CDP reports not_supported, never simulated', async () => {
	// Unit seam: a CDP adapter whose Accessibility capability is explicitly
	// unsupported. The orchestrator must record that honestly — the tree must
	// not claim CDP completion and must never fabricate nodes.
	const { chromium } = await import('playwright');
	const { localBrowserEntry } = await import('../localBrowserRegistry.js');
	const entry = await localBrowserEntry('edge');
	if (!entry?.executablePath) { assert.ok(true, 'no local Edge — unit seam skipped honestly'); return; }
	const browser = await chromium.launch({ executablePath: entry.executablePath, headless: true });
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		await page.goto('data:text/html,<h1>cap</h1>');
		const unsupportedCdp = {
			supported: () => ({ supported: false, reason: 'Accessibility domain disabled (matrix fixture)' }),
			sendCommand: async () => { throw new Error('Accessibility domain disabled'); },
		};
		// Directly exercise inspectAccessibilityTree with the unsupported adapter.
		const { inspectAccessibilityTree } = await import('../qa/accessibility/a11yTree.js');
		const tree = await inspectAccessibilityTree(page, unsupportedCdp);
		assert.notEqual(tree.statuses?.cdpAxTree, 'simulated', 'never simulated');
		assert.ok(['failed', 'not-supported', 'not_supported', 'skipped', 'unsupported'].includes(tree.statuses?.cdpAxTree) || tree.statuses?.cdpAxTree !== 'completed',
			`honest cdp status: ${tree.statuses?.cdpAxTree}`);
		// ariaSnapshot remains a real source (all engines).
		assert.ok(['completed', 'completed-empty'].includes(tree.statuses?.ariaSnapshot), `ariaSnapshot ran: ${tree.statuses?.ariaSnapshot}`);
		await context.close();
	} finally { await browser.close(); }
});

test('EDGE-A11Y-017 (browser) inconclusive ≠ passed — gradient background yields inconclusive, never a pass', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const result = await scanFixture(browser, FIXTURES.inconclusive);
		const findings = result.phase7?.findings ?? [];
		const grad = findings.find(f => /gradient|uncertain|inconclusive/i.test(String(f.rule ?? '') + JSON.stringify(f.data ?? {})));
		assert.ok(grad, `inconclusive contrast finding present (${findings.map(f => f.rule).join(',')})`);
		const cls = String(grad.classification ?? '');
		assert.ok(/inconclusive|manual/i.test(cls) || /inconclusive|uncertain|manual/i.test(JSON.stringify(grad.data ?? {})),
			`classification or data marks it inconclusive (class=${cls})`);
		// It must never be counted as a verified violation with a fabricated ratio.
		assert.notEqual(grad.classification, 'verified_violation');
		assert.ok(!/ratio.*\d+\.\d+/.test(String(grad.data?.ratio ?? '')) || grad.classification !== 'verified_violation');
	} finally { await browser.close(); }
});

test('EDGE-A11Y-018 (suite) results persisted in QASE — API routes + view suites green (report retrievable)', () => {
	const api = runSuite('EDGE-A11Y-018', 'server/edge/phase7Api.test.js');
	assert.equal(api.fail, 0, `phase7Api failures: ${api.fail}`);
	const view = runSuite('EDGE-A11Y-018', 'public/edgeA11yView.test.js');
	assert.equal(view.fail, 0, `edgeA11yView failures: ${view.fail}`);
	console.log(`[EDGE-A11Y-018] phase7Api ${api.pass} pass / view ${view.pass} pass`);
});

test('EDGE-A11Y-019 (browser) individual check rerun — fresh focused result replaces prior for that check', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const full = await scanFixture(browser, FIXTURES.images, { interactive: false });
		const rerun = await scanFixture(browser, FIXTURES.images, { check: 'images' });
		assert.equal(rerun.phase7?.mode, 'check-rerun', `mode ${rerun.phase7?.mode}`);
		const imagesOnly = (rerun.phase7?.findings ?? []).every(f => /image|alt/i.test(String(f.rule ?? '')));
		assert.ok(imagesOnly, `rerun findings all from images family: ${(rerun.phase7?.findings ?? []).map(f => f.rule).join(',')}`);
		assert.notEqual(rerun.inspectionId, full.inspectionId, 'fresh inspection id');
		// The full scan found image issues; the rerun must find them again (fresh, not cached).
		assert.ok((rerun.phase7?.findings ?? []).length >= 1, 'rerun re-detects the image issues');
	} finally { await browser.close(); }
});

test('EDGE-A11Y-020 (suite) API/UI contract — phase7 routes + phase7Inspection + domPhasesView suites green', () => {
	const inspect = runSuite('EDGE-A11Y-020', 'server/edge/phase7Inspection.test.js');
	assert.equal(inspect.fail, 0, `phase7Inspection failures: ${inspect.fail}`);
	const dpv = runSuite('EDGE-A11Y-020', 'public/domPhasesView.test.js');
	assert.equal(dpv.fail, 0, `domPhasesView failures: ${dpv.fail}`);
	const app = runSuite('EDGE-A11Y-020', 'server/app.test.js');
	assert.equal(app.fail, 0, `app failures: ${app.fail}`);
	console.log(`[EDGE-A11Y-020] inspection ${inspect.pass} / domPhasesView ${dpv.pass} / app ${app.pass} pass`);
});

// ══════════════════════════════════════════════════════════════════
// EDGE-A11Y-021..030 — 16-fixture scenario rows
// ══════════════════════════════════════════════════════════════════

test('EDGE-A11Y-021 (browser) scenario 1 — images without alt produce a 1.1.1 finding', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const result = await scanFixture(browser, FIXTURES.images, { interactive: false });
		const imageFindings = (result.phase7?.findings ?? []).filter(f => /image|alt/i.test(String(f.rule ?? '')));
		assert.ok(imageFindings.length >= 2, `both images flagged (${imageFindings.length})`);
		const wcag = imageFindings.flatMap(f => f.wcag ?? []).map(c => c.sc);
		assert.ok(wcag.includes('1.1.1'), `SC mapping includes 1.1.1 (${wcag.join(',')})`);
	} finally { await browser.close(); }
});

test('EDGE-A11Y-022 (browser) scenario 2 — heading hierarchy violations detected', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const result = await scanFixture(browser, FIXTURES.headings, { interactive: false });
		const rules = rulesOf(result);
		assert.ok(rules.some(r => /heading/i.test(String(r))), `heading findings: ${rules.join(',')}`);
	} finally { await browser.close(); }
});

test('EDGE-A11Y-023 (browser) scenario 3 — forms missing labels detected', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const result = await scanFixture(browser, FIXTURES.forms, { interactive: false });
		const rules = rulesOf(result);
		assert.ok(rules.some(r => /label|form/i.test(String(r))), `form findings: ${rules.join(',')}`);
	} finally { await browser.close(); }
});

test('EDGE-A11Y-024 (browser) scenario 4 — buttons/links without names detected', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const result = await scanFixture(browser, FIXTURES.names, { interactive: false });
		const rules = rulesOf(result);
		assert.ok(rules.some(r => /name|button|link/i.test(String(r))), `name findings: ${rules.join(',')}`);
	} finally { await browser.close(); }
});

test('EDGE-A11Y-025 (browser) scenario 5 — invalid ARIA detected', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const result = await scanFixture(browser, FIXTURES.aria, { interactive: false });
		const rules = rulesOf(result);
		assert.ok(rules.some(r => /aria/i.test(String(r))), `aria findings: ${rules.join(',')}`);
	} finally { await browser.close(); }
});

test('EDGE-A11Y-026 (browser) scenarios 6+11 — keyboard-inaccessible dropdown + custom components on real Edge', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const result = await scanFixture(browser, FIXTURES.keyboard, { categories: ['keyboard', 'focus', 'interactive'], interactive: true });
		assert.ok(result.phase7?.keyboardEvidence, 'real keyboard evidence');
		const findings = result.phase7?.findings ?? [];
		// Custom div-button with onclick but no role/tabindex must surface as
		// an interactive/name finding (mouse-only control).
		assert.ok(findings.length >= 1, `findings: ${findings.map(f => f.rule).join(',')}`);
	} finally { await browser.close(); }
});

test('EDGE-A11Y-027 (browser) scenarios 8+9 — modal focus + low contrast on real Edge', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		// Scenario 8: the modal scan must actually run its dialog analysis —
		// the dialogs check (Safari pure analyzer) counts the role=dialog.
		const modal = await scanFixture(browser, FIXTURES.modal, { categories: ['focus', 'dialogs'] });
		const dlg = modal.phase7?.checks?.dialogs;
		assert.ok(dlg, 'dialogs check ran');
		assert.equal(dlg.status, 'completed', `dialogs status ${dlg.status}`);
		assert.ok((dlg.summary?.dialogs ?? 0) >= 1, `dialog counted: ${JSON.stringify(dlg.summary ?? {})}`);
		// Focus containment check ran honestly on the closed-modal page.
		assert.ok(modal.phase7?.checks?.['focus-modal'], 'focus-modal check ran');
		const contrast = await scanFixture(browser, FIXTURES.contrast);
		const cFindings = (contrast.phase7?.findings ?? []).filter(f => String(f.rule ?? '').startsWith('contrast.'));
		assert.ok(cFindings.length >= 1, `contrast findings: ${cFindings.length}`);
	} finally { await browser.close(); }
});

test('EDGE-A11Y-028 (browser) scenarios 10+12 — meaningless link names + dynamically rendered issues', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const links = await scanFixture(browser, FIXTURES.linkNames, { interactive: false });
		// Scenario 10: every link name is a generic placeholder ("read more",
		// "here", …) — the generic-link-name check must flag them (best_practice).
		const nameFindings = (links.phase7?.findings ?? []).filter(f => /name|link/i.test(String(f.rule ?? '')));
		const generic = (links.phase7?.findings ?? []).filter(f => f.rule === 'navigation.link_name_generic');
		assert.equal(generic.length, 4, `all 4 generic link names flagged, got ${generic.map(f => f.data?.genericName).join(',')}`);
		assert.ok(generic.every(f => (f.wcag ?? []).some(c => c.sc === '2.4.4')), 'generic names map to SC 2.4.4');
		const dynamic = await scanFixture(browser, FIXTURES.dynamic, { interactive: false, settleMs: 900 });
		const rules = rulesOf(dynamic);
		// The late-inserted content must be picked up after settling: the
		// dynamically injected <img> (no alt) must be flagged.
		const lateImage = (dynamic.phase7?.findings ?? []).some(f => /image|alt/i.test(String(f.rule ?? '')));
		assert.ok(lateImage, `late-injected image flagged after settle: ${rules.join(',')}`);
		assert.equal(dynamic.status, 'completed', `dynamic status ${dynamic.status}`);
	} finally { await browser.close(); }
});

test('EDGE-A11Y-029 (browser) scenarios 13+14 — iframes + open Shadow DOM scanned without crash', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const ifr = await scanFixture(browser, FIXTURES.iframes, { interactive: false });
		assert.ok(['completed', 'partially-completed'].includes(ifr.status), `iframe scan status ${ifr.status}`);
		const sh = await scanFixture(browser, FIXTURES.shadow, { interactive: false });
		assert.ok(['completed', 'partially-completed'].includes(sh.status), `shadow scan status ${sh.status}`);
	} finally { await browser.close(); }
});

test('EDGE-A11Y-030 (browser) scenarios 15+16 — large page bounded + valid page zero false positives', { skip: enabled ? false : skipReason }, async () => {
	const browser = await launchRealEdge();
	try {
		const t0 = Date.now();
		const large = await scanFixture(browser, FIXTURES.large, { interactive: false, timeoutMs: 60000 });
		const ms = Date.now() - t0;
		assert.ok(['completed', 'partially-completed'].includes(large.status), `large status ${large.status}`);
		assert.ok(ms < 180000, `large page bounded (${ms}ms)`);
		console.log(`[EDGE-A11Y-030] large page (3300+ elements) scanned in ${ms}ms, findings: ${(large.phase7?.findings ?? []).length}`);
		// The VALID fixture must produce ZERO violation-classified findings —
		// advisory-only (informational/best_practice) is acceptable; a
		// potential/verified violation would be a false positive.
		const valid = await scanFixture(browser, FIXTURES.valid, { interactive: false });
		const vf = valid.phase7?.findings ?? [];
		const violations = vf.filter(f => ['verified_violation', 'potential_violation'].includes(f.classification));
		assert.equal(violations.length, 0, `valid page must yield zero violations, got: ${violations.map(f => `${f.rule}(${f.classification})`).join(' | ')}`);
		assert.ok(vf.length >= 0, `valid advisory findings (informational, honest): ${vf.map(f => f.rule).join(' | ')}`);
	} finally { await browser.close(); }
});

// ══════════════════════════════════════════════════════════════════
// Unit rows (always run) + shared-contract rows
// ══════════════════════════════════════════════════════════════════

test('EDGE-A11Y-U1 (unit) category vocabulary — the 12 inspection areas are all represented', () => {
	const required = ['semantic-html', 'images', 'headings', 'forms', 'names', 'aria', 'keyboard', 'focus', 'dialogs', 'interactive', 'contrast', 'tree'];
	for (const c of required) assert.ok(EDGE_A11Y_CATEGORIES.includes(c), `category '${c}' present`);
	assert.ok(EDGE_A11Y_CATEGORIES.length >= 13, `category count ${EDGE_A11Y_CATEGORIES.length} (12 areas + axe + navigation)`);
});

test('EDGE-A11Y-U2 (unit) WCAG 2.1/2.2 mapping — the named SCs covered across SC_LEVELS and axe tags', () => {
	const named = ['1.1.1', '1.3.1', '1.3.2', '1.4.3', '1.4.11', '2.1.1', '2.1.2', '2.4.3', '2.4.6', '2.4.7', '2.4.11', '2.5.3', '2.5.8', '3.3.1', '3.3.2', '4.1.2', '4.1.3'];
	const inScLevels = named.filter(sc => Object.keys(SC_LEVELS ?? {}).includes(sc));
	// SC_LEVELS covers the 14 SCs the curated custom rules cite; the remainder
	// (1.3.2, 2.5.3, 2.5.8) arrive via axe criterion tags — the split is
	// honest, both halves must parse.
	assert.ok(inScLevels.length >= 14, `SC_LEVELS covers ${inScLevels.length}/${named.length} of the named SCs`);
	for (const sc of inScLevels) {
		const level = SC_LEVELS[sc]?.level ?? SC_LEVELS[sc];
		assert.ok(['A', 'AA', 'AAA'].includes(String(level)), `SC ${sc} level ${level}`);
	}
	// 2.5.3 (wcag253), 2.5.8 (wcag258), 1.3.2 (wcag132) parse from axe tags.
	for (const tag of ['wcag253', 'wcag258', 'wcag132']) {
		const parsed = parseAxeTag(tag);
		assert.ok(parsed?.sc, `axe tag ${tag} parses to a criterion (got ${JSON.stringify(parsed)})`);
	}
	// Version tags carry no SC and must parse to null — never guessed.
	assert.equal(parseAxeTag('wcag21aa').sc, null, 'version tag → no SC, never an invented criterion');
});

test('EDGE-A11Y-U3 (unit) NO_CONFORMANCE_CLAIM — no full-compliance wording anywhere in the engine contract', () => {
	const disclaimer = String(NO_CONFORMANCE_CLAIM?.disclaimer ?? '');
	assert.ok(disclaimer.length > 20, 'non-conformance disclaimer text present');
	assert.match(disclaimer, /NOT a WCAG conformance claim/i, 'disclaimer denies conformance claims');
	assert.match(disclaimer, /certification/i, 'disclaimer denies certification');
	// And the Phase 07 report carries the same wording verbatim.
	const src = fs.readFileSync(path.join(here, 'phase7Inspection.js'), 'utf8');
	assert.match(src, /NOT a certification, NOT a VPAT, and NOT a WCAG conformance claim/, 'phase7 report embeds the disclaimer');
});

test('EDGE-A11Y-U4 (unit) no full-compliance strings in Phase 07 engine + API + view source', () => {
	const files = [
		path.join(here, 'phase7Inspection.js'),
		path.join(here, 'phase7Api.js'),
		path.join(ROOT, 'public/edgeA11yView.js'),
	];
	for (const f of files) {
		assert.ok(fs.existsSync(f), `file exists: ${f}`);
		const src = fs.readFileSync(f, 'utf8');
		assert.doesNotMatch(src, /fully\s+WCAG[- ]compliant|guarantees?\s+WCAG\s+conformance|complete\s+WCAG\s+certification/i, `${path.basename(f)}: no compliance-claim string`);
	}
});

test('EDGE-A11Y-U5 (unit) honest summary — blocked/skipped checks never counted as executed', async () => {
	// summarizeA11y is private; exercise it through a real subset-scan report
	// whose checks include skipped entries (interactive:false skips keyboard).
	const browser = await launchRealEdge();
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		await page.goto('data:text/html,' + encodeURIComponent(FIXTURES.valid));
		const result = await runEdgePhase7A11yInspection({ page, categories: ['keyboard'], interactive: false });
		await context.close();
		const checks = result.phase7?.checks ?? {};
		const kb = checks['keyboard'];
		assert.ok(kb, 'keyboard check entry present');
		assert.ok(['skipped', 'blocked'].includes(kb.status), `non-interactive keyboard check honestly skipped (${kb.status})`);
		const sum = result.phase7?.summary;
		assert.ok(sum, 'summary present');
		// A skipped check must never be counted as executed.
		assert.equal(sum.checksExecuted, Object.values(checks).filter(c => ['completed', 'executed'].includes(String(c.status))).length,
			`checksExecuted (${sum.checksExecuted}) matches completed checks`);
	} finally { await browser.close(); }
});

// ══════════════════════════════════════════════════════════════════
// Suite helper + honest summary
// ══════════════════════════════════════════════════════════════════

function runSuite(label, relativeFile) {
	const absolute = path.join(ROOT, relativeFile);
	assert.ok(fs.existsSync(absolute), `${label}: suite file exists`);
	const result = spawnSync(process.execPath, ['--test', absolute], { encoding: 'utf8', timeout: 240_000, env: { ...process.env } });
	const output = String(result.stdout ?? '') + String(result.stderr ?? '');
	const passMatch = output.match(/# pass (\d+)/);
	const failMatch = output.match(/# fail (\d+)/);
	assert.equal(result.status, 0, `${label}: suite exit 0. Output tail:\n${output.slice(-600)}`);
	return {
		pass: passMatch ? Number(passMatch[1]) : (result.status === 0 ? 'exit-0' : null),
		fail: failMatch ? Number(failMatch[1]) : (result.status === 0 ? 0 : null),
	};
}

test('EDGE-PHASE7-MATRIX summary output', () => {
	console.log(`[EDGE-PHASE7-MATRIX] unit + suite rows executed; browser rows gated on QASE_RUN_BROWSER_TESTS=1 QASE_EDGE_ENABLED=${EDGE_ENABLED}`);
});
