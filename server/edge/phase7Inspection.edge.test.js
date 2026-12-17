/**
 * Edge Phase 07 · real-Microsoft-Edge gated tests.
 * Run: QASE_RUN_BROWSER_TESTS=1 QASE_EDGE_ENABLED=true node --test server/edge/phase7Inspection.edge.test.js
 * Skips honestly when Edge or the browser-test gate is unavailable.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { localBrowserEntry } from '../localBrowserRegistry.js';
import { runEdgePhase7A11yInspection } from './phase7Inspection.js';

const GATED = process.env.QASE_RUN_BROWSER_TESTS === '1' && process.env.QASE_EDGE_ENABLED === 'true';
const FIXTURE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Edge Phase 07 a11y fixture</title>
<style>
  .low-contrast { color: #767676; background: #888888; }
</style>
</head>
<body>
  <main>
    <h1>Edge Phase 07 fixture</h1>
    <img src="data:image/gif;base64,R0lGODlhAQABAAAAADs=" alt="">
    <img src="data:image/gif;base64,R0lGODlhAQABAAAAADs=">
    <h3>Skipped heading level</h3>
    <form>
      <input type="text" id="unlabeled" name="unlabeled" placeholder="Placeholder only">
      <input type="email" id="unlabeled-email" name="unlabeled-email" placeholder="Email address">
      <button type="submit" class="low-contrast">Submit</button>
      <button type="button" aria-hidden="true">Hidden from a11y tree but focusable</button>
    </form>
    <div role="switch" tabindex="0" aria-checked="true">Toggle switch without aria-label</div>
    <p>Placeholder content to make the page renderable.</p>
    <p class="low-contrast">Low contrast body text</p>
  </main>
</body>
</html>`;

async function withEdgeSession(fn) {
	const { chromium } = await import('playwright');
	const entry = await localBrowserEntry('edge');
	const executablePath = entry?.executablePath;
	if (!executablePath) throw new Error('no local edge executable found');
	const browser = await chromium.launch({ executablePath, headless: true, timeout: 30000 });
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		await page.goto('data:text/html,' + encodeURIComponent(FIXTURE));
		await page.waitForLoadState('load');
		return await fn(page, context);
	} finally {
		await browser.close();
	}
}

test('real Edge: full scan on a11y fixture produces real findings (axe + static)', { skip: !GATED }, async () => {
	const result = await withEdgeSession(async (page) => {
		return runEdgePhase7A11yInspection({ page, interactive: true, screenshotBudget: 0 });
	});
	assert.ok(result, 'inspection returned a result');
	assert.equal(result.status, 'completed', `status = ${JSON.stringify(result.status)}`);
	const findings = result.phase7?.findings;
	assert.ok(Array.isArray(findings), 'phase7.findings is an array');
	assert.ok(findings.length > 0, `expected real findings, got ${findings.length}`);
	const ruleIds = new Set(findings.map(f => f.rule));
	// The fixture has: missing alt text, skipped heading level, unlabeled inputs,
	// low contrast text, aria-hidden on a focusable button, placeholder-only labeling.
	const has = (prefixes) => [...ruleIds].some(r => prefixes.some(p => r.startsWith(p)));
	assert.ok(has(['image', 'axe.image-alt']), `missing-alt finding present (rules: ${[...ruleIds].join(',')})`);
	assert.ok(has(['heading', 'axe.heading']), `heading finding present (rules: ${[...ruleIds].join(',')})`);
	assert.ok(has(['label', 'axe.label', 'axe.form', 'aria', 'axe.aria-hidden-focus', 'contrast.placeholder']), `form/label/name finding present (rules: ${[...ruleIds].join(',')})`);
	assert.ok(result.edge, 'edge provenance present');
	assert.match(String(result.edge.provenance), /real-microsoft-edge-playwright/);
});

test('real Edge: keyboard-only scan executes real keyboard presses and records evidence', { skip: !GATED }, async () => {
	const result = await withEdgeSession(async (page) => {
		return runEdgePhase7A11yInspection({ page, categories: ['keyboard', 'focus'], interactive: true });
	});
	assert.ok(result, 'inspection returned a result');
	const findings = result.phase7?.findings ?? [];
	assert.ok(Array.isArray(findings), 'findings is an array');
	const kb = result.phase7?.checks?.['keyboard'];
	assert.ok(kb, 'keyboard check entry present');
	assert.ok(kb.status !== 'not-run', `keyboard check executed (status ${kb.status})`);
	const evidence = result.phase7?.keyboardEvidence;
	assert.ok(evidence, 'keyboardEvidence present');
	assert.match(String(evidence.source), /playwright/i);
	// The known Escape limitation is recorded honestly, never hidden.
	const report = JSON.stringify(result);
	assert.match(report, /[Ee]scape/);
});

test('real Edge: contrast-only scan finds the low-contrast elements in the fixture', { skip: !GATED }, async () => {
	const result = await withEdgeSession(async (page) => (runEdgePhase7A11yInspection({ page, categories: ['contrast'] })));
	assert.ok(result, 'inspection returned a result');
	const findings = result.phase7?.findings ?? [];
	assert.ok(Array.isArray(findings), 'findings is an array');
	// The fixture deliberately has low-contrast text (#767676 on #888888, ratio ≈ 1.9:1) —
	// the Safari-derived pure contrast analyzer must flag it.
	const contrast = findings.filter(f => (f.rule ?? '').startsWith('contrast.'));
	assert.ok(contrast.length > 0, `expected at least one contrast finding (rules: ${findings.map(f => f.rule).join(',')})`);
	const sample = contrast[0];
	assert.ok(sample.data ?? sample.details, 'contrast finding carries data');
	assert.ok(sample.classification, 'classification present');
	assert.ok(sample.severity, 'severity present');
});

test('real Edge: single check rerun of "images" produces a small, focused result', { skip: !GATED }, async () => {
	const result = await withEdgeSession(async (page) => (runEdgePhase7A11yInspection({ page, check: 'images' })));
	assert.ok(result, 'inspection returned a result');
	assert.equal(result.status, 'completed', `images check status (got ${result.status})`);
	assert.equal(result.phase7?.mode, 'check-rerun', 'mode is check-rerun');
	assert.deepEqual(result.phase7?.phase7 ?? result.phase7?.categories ?? ['images'], ['images']);
	const findings = result.phase7?.findings ?? [];
	assert.ok(Array.isArray(findings), 'findings is an array');
	for (const f of findings) {
		// every finding comes from the images check family
		assert.ok((f.rule ?? '').startsWith('image') || (f.rule ?? '').includes('alt'), `finding from images family (rule ${f.rule})`);
	}
});

test('real Edge: cdp false skips CDP tree inspection honestly', { skip: !GATED }, async () => {
	const result = await withEdgeSession(async (page) => (runEdgePhase7A11yInspection({ page, cdp: false, interactive: false })));
	assert.ok(result, 'inspection returned a result');
	const cap = result.phase7?.treeCapability;
	assert.ok(cap, 'treeCapability present');
	// cdp=false: the CDP AX tree is honestly NOT requested — the tree check
	// still completes via Playwright ariaSnapshot (Source 2, all engines).
	assert.equal(cap.cdpAxTree, 'not-requested', `cdpAxTree not-requested (got ${cap.cdpAxTree})`);
	assert.ok(['completed', 'completed-empty'].includes(cap.ariaSnapshot), `ariaSnapshot ran (got ${cap.ariaSnapshot})`);
});

test('real Edge: screenshots captured when artifact store and budget provided', { skip: !GATED }, async () => {
	const saved = [];
	const artifactStore = { save: async (owner, meta) => { saved.push({ owner, meta }); return { artifactId: `ART-TEST${saved.length}` }; } };
	const result = await withEdgeSession(async (page) => (runEdgePhase7A11yInspection({
		page, interactive: false, screenshotBudget: 1, artifactStore,
	})));
	assert.ok(result, 'inspection returned a result');
	// Screenshot capture is best-effort: either a real artifact id landed on
	// findings or the evidence line records the capture failure/absence. Never
	// fabricated placeholders.
	const shots = result.phase7?.screenshots;
	assert.ok(shots, 'screenshots evidence block present');
	assert.equal(shots.captured, saved.length, `captured count matches artifact saves (${shots.captured} vs ${saved.length})`);
	assert.ok(saved.length <= 1, `screenshot budget respected (saved ${saved.length})`);
	for (const s of saved) {
		assert.ok(Buffer.isBuffer(s.meta?.bytes) && s.meta.bytes.length > 0, 'artifact bytes are real');
	}
	const withIds = (result.phase7?.findings ?? []).filter(f => f.screenshotArtifactId ?? f.screenshot?.artifactId);
	for (const f of withIds) {
		const id = f.screenshotArtifactId ?? f.screenshot?.artifactId;
		assert.ok(String(id).startsWith('ART-'), `real artifact id on finding (got ${id})`);
	}
});

test('real Edge: navigation failure downgrades to honest failure, never fabricated results', { skip: !GATED }, async () => {
	// Use a page whose context has been closed — no live page to scan.
	const { chromium } = await import('playwright');
	const entry = await localBrowserEntry('edge');
	const browser = await chromium.launch({ executablePath: entry.executablePath, headless: true });
	let result;
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		await context.close();
		result = await runEdgePhase7A11yInspection({ page });
	} finally {
		await browser.close();
	}
	assert.ok(result, 'inspection returned a result');
	assert.notEqual(result.status, 'completed', `status should not be completed for a dead page (got ${result.status})`);
	assert.ok(result.status === 'failed' || result.status === 'partially-completed', `status is failed/partially-completed (got ${result.status})`);
	const findings = result.phase7?.findings;
	assert.ok(!Array.isArray(findings) || findings.length === 0, 'no fabricated findings for a dead page');
});
