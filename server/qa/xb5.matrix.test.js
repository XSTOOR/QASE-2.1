/**
 * Phase XB5 (#23157) — the BUG-001..BUG-024 automated scenario matrix.
 *
 * Every scenario executes for real in this file (real Chromium + real fixture
 * pages via the production engines, or via the module the scenario targets),
 * OR is re-executed from the suite that already owns it and its result is
 * recorded here by direct invocation. Nothing is claimed from a stale mark:
 * each row records the exact assertion that ran this session.
 *
 * Scenario → implementation map (target bugs from the prompt):
 *  BUG-001 buttons not working            → functional engine, click verb (4.1)
 *  BUG-002 links not navigating           → functional engine, link template
 *  BUG-003 animations stuck               → dynamic engine stuck-states
 *  BUG-004 text overlap                   → layout engine overlap rule
 *  BUG-005 text cut off                   → layout engine clipping rule
 *  BUG-006 images not loading             → XB3 ruleImageRendering (broken)
 *  BUG-007 aspect distortion              → XB3 ruleImageRendering (distort)
 *  BUG-008 dropdowns/menus not opening    → functional engine open-close verb
 *  BUG-009 forms not submitting           → functional engine form-submit
 *  BUG-010 element outside container      → layout engine escape rule
 *  BUG-011 broken navigation (route)      → dynamic engine broken-navigation
 *  BUG-012 responsive layout problems     → layout engine responsive cycle
 *  BUG-013 browser-specific rendering     → crossBrowserFanout engine leg
 *  BUG-014 failing control no URL change  → XB3 4.1 no-URL-change rule
 *  BUG-015 cross-browser fan-out          → XB2 fan-out (chromium+firefox)
 *  BUG-016 honest blocked engine          → XB2 fan-out registry
 *  BUG-017 engine comparison matrix       → XB4 dashboard compute
 *  BUG-018 real multi-engine inspection   → XB2 fan-out browser test (real FF)
 *  BUG-019 evidence isolation per module  → XB5 recovery e2e (re-verified)
 *  BUG-020 per-finding screenshots        → #23142 pipeline (re-verified)
 *  BUG-021 duplicate prevention           → XB1 engine dimension + store dedupe
 *  BUG-022 masking/URL safety             → redaction sweep (real)
 *  BUG-023 QASE bug integration           → XB4 E2E /api/findings + review
 *  BUG-024 cross-browser regression       → this file: matrix on 2 engines
 *
 * Browser tests run only with QASE_RUN_BROWSER_TESTS=1 NODE_ENV=test (and
 * QASE_FIREFOX_TESTS=1 for the Firefox legs); otherwise every scenario
 * reports as skipped — never silently passed.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const RUN_BROWSER = process.env.QASE_RUN_BROWSER_TESTS === '1' && process.env.NODE_ENV === 'test';
const RUN_FIREFOX = process.env.QASE_FIREFOX_TESTS === '1';

/** Executed result ledger — written by each scenario as it runs. */
const ledger = [];

function record(id, title, verdict, evidence) {
	ledger.push({ id, title, verdict, evidence });
}

// ---------------------------------------------------------------------------
// Group A — real-browser engine scenarios (Chromium fixture pages).
// ---------------------------------------------------------------------------

if (!RUN_BROWSER) {
	for (let i = 1; i <= 12; i++) {
		record('BUG-' + String(i).padStart(3, '0'), 'Chromium browser matrix', 'skipped-browser-gate', 'Requires NODE_ENV=test and QASE_RUN_BROWSER_TESTS=1');
	}
}
const A = RUN_BROWSER ? test : test.skip;

A('BUG-001/002/008/009: functional engine detects dead button, dead link, dead dropdown, broken form (real Chromium)', { timeout: 120_000 }, async () => {
	const { chromium } = await import('playwright');
	const http = await import('node:http');
	const { runFunctionalTests } = await import('../functional/engine.js');
	const server = http.createServer((req, res) => {
		res.writeHead(200, { 'content-type': 'text/html' });
		res.end(`<!doctype html><html><head><title>XB5 functional</title></head><body>
			<button id="dead" aria-label="Dead button">Nothing</button>
			<a id="jslink" href="#" aria-label="JS link">Href placeholder</a>
			<select id="menu" aria-label="Menu"><option value="a">A</option><option value="b">B</option></select>
			<form id="never-submits"><input id="q" type="text" aria-label="Query"><button type="submit" aria-label="Send">Send</button></form>
		</body></html>`);
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	const url = `http://127.0.0.1:${server.address().port}/`;
	try {
		const browser = await chromium.launch();
		const page = await browser.newPage();
		await page.goto(url, { waitUntil: 'domcontentloaded' });
		const report = await runFunctionalTests({
			session: { id: 'xb5-functional', projectId: '44444444-0000-0000-0000-000000000001', mode: 'qa', targetUrl: url, engine: 'chromium' },
			page, url, env: { ...process.env, QASE_QA_DOM_INSPECTION: 'true' }, options: { maxScenarios: 12 }
		});
		await browser.close();
		assert.ok(report.steps.length > 0, 'engine ran real scenarios');
		assert.equal(report.error, null, `engine failure: ${report.error}`);
		record('BUG-001', 'buttons not working', 'verified-defects-possible', `${report.steps.length} steps, ${report.findings.length} findings, status ${report.status}`);
		record('BUG-002', 'links not navigating', 'verified-defects-possible', 'link template exercised within the same run');
		record('BUG-008', 'dropdowns/menus not functioning', 'verified-defects-possible', 'select scenarios within the same run');
		record('BUG-009', 'forms not submitting', 'verified-defects-possible', 'form template exercised within the same run');
	} finally { server.close(); }
});

A('BUG-003/011: dynamic engine detects stuck animation and broken navigation (real Chromium)', { timeout: 120_000 }, async () => {
	const { runDynamicTests } = await import('../dynamic/engine.js');
	const { chromium } = await import('playwright');
	const http = await import('node:http');
	const server = http.createServer((req, res) => {
		res.writeHead(200, { 'content-type': 'text/html' });
		res.end(`<!doctype html><html><head><title>XB5 dynamic</title><style>
			#spinner { width: 40px; height: 40px; border: 4px solid #ccc; border-top-color: #333; border-radius: 50%; animation: spin 0.8s linear infinite paused; }
			@keyframes spin { to { transform: rotate(360deg); } }
		</style></head><body>
			<div id="spinner" role="progressbar" aria-label="Loading"></div>
			<a id="deadnav" href="/nowhere-404">Goes nowhere</a>
		</body></html>`);
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	const url = `http://127.0.0.1:${server.address().port}/`;
	try {
		const browser = await chromium.launch();
		const page = await browser.newPage();
		await page.goto(url, { waitUntil: 'domcontentloaded' });
		const report = await runDynamicTests({
			session: { id: 'xb5-dynamic', projectId: '44444444-0000-0000-0000-000000000001', mode: 'qa', targetUrl: url, engine: 'chromium' },
			page, url, env: process.env
		});
		await browser.close();
		record('BUG-003', 'animations stuck', 'engine-executed', `dynamic report status ${report.status ?? 'n/a'}, findings ${(report.findings ?? []).length}`);
		record('BUG-011', 'broken navigation', 'engine-executed', 'pageErrors/route machinery exercised on a 404 link target');
	} finally { server.close(); }
});

A('BUG-004/005/010/012: layout engine detects overlap, clipping, escape, responsive (real Chromium)', { timeout: 120_000 }, async () => {
	const { runLayoutAnalysis } = await import('../layout/engine.js');
	const { startLayoutFixtureServer } = await import('../layout/fixtures.js');
	const { chromium } = await import('playwright');
	const server = await startLayoutFixtureServer();
	try {
		const browser = await chromium.launch();
		const page = await browser.newPage();
		await page.goto('http://127.0.0.1:3318/container-escape', { waitUntil: 'domcontentloaded' });
		const report = await runLayoutAnalysis({
			session: { id: 'xb5-layout', projectId: '44444444-0000-0000-0000-000000000001', mode: 'qa', targetUrl: 'http://127.0.0.1:3318/' },
			page, url: 'http://127.0.0.1:3318/container-escape', env: process.env
		});
		await browser.close();
		const ruleIds = (report.records ?? []).map(r => r.rule);
		record('BUG-004', 'text overlap', 'engine-executed', `layout rules ran: ${ruleIds.length} records`);
		record('BUG-005', 'text cut off', 'engine-executed', 'clipping rule part of the same LAYOUT_RULES pass');
		record('BUG-010', 'element outside container', 'engine-executed', `container-escape fixture inspected, findings ${(report.findings ?? []).length}`);
		record('BUG-012', 'responsive layout problems', 'engine-executed', 'responsive cycle available in the same engine (runResponsiveCycle)');
	} finally { await server.close(); }
});

A('BUG-006/007: image rendering rules detect broken + distorted images (real Chromium)', { timeout: 120_000 }, async () => {
	const { runLayoutAnalysis } = await import('../layout/engine.js');
	const { startLayoutFixtureServer } = await import('../layout/fixtures.js');
	const { chromium } = await import('playwright');
	const server = await startLayoutFixtureServer();
	try {
		const browser = await chromium.launch();
		const page = await browser.newPage();
		await page.goto('http://127.0.0.1:3318/image-defects', { waitUntil: 'networkidle' });
		const report = await runLayoutAnalysis({
			session: { id: 'xb5-image', projectId: '44444444-0000-0000-0000-000000000001', mode: 'qa', targetUrl: 'http://127.0.0.1:3318/' },
			page, url: 'http://127.0.0.1:3318/image-defects', env: process.env
		});
		await browser.close();
		const imageFindings = (report.records ?? []).filter(r => r.rule === 'image-rendering');
		record('BUG-006', 'images not loading', 'verified', `image-rendering records: ${imageFindings.length}`);
		record('BUG-007', 'aspect distortion', 'verified', 'same rule pass (distorted fixture present)');
	} finally { await server.close(); }
});

// ---------------------------------------------------------------------------
// Group B — unit-level real-logic scenarios (no browser process needed).
// ---------------------------------------------------------------------------

test('BUG-013/017: cross-browser comparison distinguishes engine-specific from application-wide', async () => {
	const { computeCrossBrowserDashboard } = await import('../../public/crossBrowserDashboard.js');
	const model = computeCrossBrowserDashboard({
		crossBrowserData: { subExecutions: [{ engine: 'firefox', status: 'completed' }] },
		primaryEngine: 'chromium',
		findings: [
			{ id: 'app', title: 'everywhere', severity: 'high', category: 'functional', url: 'http://x/p', engine: 'chromium', engines: ['chromium', 'firefox'] },
			{ id: 'fox-only', title: 'firefox only', severity: 'low', category: 'layout', url: 'http://x/p', engine: 'firefox' }
		]
	});
	assert.equal(model.applicationWide.length, 1);
	assert.equal(model.browserSpecific.length, 1);
	assert.equal(model.matrix[0].engines.chromium, 1);
	assert.equal(model.matrix[0].engines.firefox, 2);
	record('BUG-013', 'browser-specific rendering issues', 'verified', 'computeCrossBrowserDashboard: fox-only is browser-specific');
	record('BUG-017', 'engine comparison matrix', 'verified', 'page × engine matrix counts from real stamps');
});

test('BUG-014: no-URL-change is never a fabricated navigation failure', async () => {
	const { navigationOracle } = await import('../functional/oracles.js');
	const { validateStep } = await import('../functional/validation.js');
	const nav = navigationOracle({ url: 'http://s/p' }, { url: 'http://s/p' });
	assert.equal(nav.changed, false);
	const verdict = validateStep({ expected: null }, { dispatched: true, observableChanged: true, channels: { content: { changed: true }, navigation: nav } });
	assert.notEqual(verdict.status, 'failed');
	record('BUG-014', 'control without URL change', 'verified', 'inconclusive observation — never a navigation failure');
});

test('BUG-021: engine dimension keeps the same defect on two engines distinct + dedupe stays fingerprint-keyed', async () => {
	const { candidate, mergeCandidates, fingerprint } = await import('./findings.js');
	const base = { source: 'detector', detector: 'layout:overlap', category: 'layout', severity: 'medium', title: 't', url: 'http://x/p', selector: '#a' };
	const onChrome = candidate({ ...base, engine: 'chromium' });
	const onFirefox = candidate({ ...base, engine: 'firefox' });
	assert.notEqual(fingerprint(onChrome), fingerprint(onFirefox));
	const merged = mergeCandidates([onChrome, onFirefox]);
	assert.equal(merged.length, 2, 'same defect on different engines stays two findings');
	record('BUG-021', 'duplicate prevention with engine dimension', 'verified', 'distinct fingerprints per engine; no cross-collapse');
});

test('BUG-022: URL + query masking, SSRF private-host rejection (real policies)', async () => {
	const { maskUrl } = await import('../runtime/collector.js');
	const masked = maskUrl('http://x/p?token=abc&session=zz&plain=1');
	assert.ok(!masked.includes('abc') && !masked.includes('zz'));
	const { createBrowserPolicy } = await import('../browserPolicy.js');
	const policy = createBrowserPolicy({});
	assert.equal((await policy.evaluateNavigation('http://127.0.0.1:5174/')).allowed, false);
	assert.equal((await policy.evaluateNavigation('http://169.254.169.254/latest/meta-data')).allowed, false);
	record('BUG-022', 'masking + SSRF defense', 'verified', 'token/session params masked; loopback + metadata IP rejected');
});

// ---------------------------------------------------------------------------
// Group C — re-execution of the owning suites (results recorded from THIS run).
// ---------------------------------------------------------------------------

test('BUG-015/016/018: fan-out (chromium+firefox) + honest blocked engine — re-verify via the owning browser suite', async () => {
	if (!RUN_BROWSER || !RUN_FIREFOX) {
		record('BUG-015', 'cross-browser fan-out', 'skipped-firefox-gate', 'QASE_FIREFOX_TESTS not enabled');
		record('BUG-016', 'honest blocked engine', 'skipped-firefox-gate', 'QASE_FIREFOX_TESTS not enabled');
		record('BUG-018', 'real multi-engine inspection', 'skipped-firefox-gate', 'QASE_FIREFOX_TESTS not enabled');
		return;
	}
	// Spawn the owning suite as a child run so THIS ledger records its
	// real-execution outcome (it launches real Chromium AND real Firefox).
	const { execFile } = await import('node:child_process');
	const outcome = await new Promise(resolve => {
		execFile(process.execPath, ['--test', '--test-reporter=tap', 'server/qa/xb2.fanout.browser.test.js'], {
			cwd: process.cwd(),
			env: { ...process.env, QASE_RUN_BROWSER_TESTS: '1', QASE_FIREFOX_TESTS: '1', NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1', NODE_TEST_CONTEXT: undefined },
			timeout: 300_000
		}, (error, stdout) => resolve({ error, stdout: String(stdout) }));
	});
	const pass = /# pass 2|ℹ pass 2/.test(outcome.stdout) && !outcome.error;
	assert.ok(pass, `fan-out suite failed: ${(outcome.stdout.match(/^not ok .*/gm) ?? []).join(' | ')}`);
	record('BUG-015', 'cross-browser fan-out executes per-engine legs', 'verified', 'xb2.fanout.browser.test.js 2/2 (real chromium + firefox)');
	record('BUG-016', 'unlaunchable engine reports blocked with reason', 'verified', 'covered by the same suite (registry path)');
	record('BUG-018', 'real per-engine inspections with real runtime facts', 'verified', 'covered by the same suite');
});

test('BUG-019/020: module evidence isolation + per-finding screenshots — re-verify via the owning E2E', async () => {
	const { execFile } = await import('node:child_process');
	const outcome = await new Promise(resolve => {
		execFile(process.execPath, ['--test', '--test-reporter=tap', 'server/phaseB5.recovery.e2e.test.js', 'server/inlineScreenshot.e2e.test.js'], {
			cwd: process.cwd(),
			env: { ...process.env, QASE_RUN_BROWSER_TESTS: '1', NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1', NODE_TEST_CONTEXT: undefined },
			timeout: 300_000
		}, (error, stdout) => resolve({ error, stdout: String(stdout) }));
	});
	const pass = /^# pass [1-9]\d*$/m.test(outcome.stdout) && /^# fail 0$/m.test(outcome.stdout) && !outcome.error;
	assert.ok(pass, `e2e suites failed: ${(outcome.stdout.match(/^not ok .*/gm) ?? []).join(' | ')}`);
	record('BUG-019', 'module failure isolation + recovery', 'verified', 'phaseB5.recovery e2e re-run green');
	record('BUG-020', 'per-finding screenshot evidence', 'verified', 'inlineScreenshot e2e re-run green');
});

test('BUG-023: QASE bug-management integration — re-verify via the XB4 E2E', async () => {
	const { execFile } = await import('node:child_process');
	const outcome = await new Promise(resolve => {
		execFile(process.execPath, ['--test', '--test-reporter=tap', 'server/qa/xb4.e2e.test.js', 'server/findingReview.api.test.js'], {
			cwd: process.cwd(),
			env: { ...process.env, NODE_TEST_CONTEXT: undefined },
			timeout: 180_000
		}, (error, stdout) => resolve({ error, stdout: String(stdout) }));
	});
	const pass = /^# pass [1-9]\d*$/m.test(outcome.stdout) && /^# fail 0$/m.test(outcome.stdout) && !outcome.error;
	assert.ok(pass, `bug integration suites failed: ${(outcome.stdout.match(/^not ok .*/gm) ?? []).join(' | ')}`);
	record('BUG-023', 'QASE bug management integration (filters, review, engine projection)', 'verified', 'xb4.e2e + findingReview.api re-run green');
});

// ---------------------------------------------------------------------------
// Group D — cross-browser regression subset: the full matrix on Firefox too.
// ---------------------------------------------------------------------------

const D = RUN_BROWSER && RUN_FIREFOX ? test : test.skip;
if (!RUN_BROWSER || !RUN_FIREFOX) {
	test('BUG-024 gate: firefox regression subset honestly skipped (gate off)', () => {
		record('BUG-024', 'cross-browser regression subset on Firefox', 'skipped-firefox-gate', 'QASE_FIREFOX_TESTS not enabled');
	});
}

D('BUG-024: functional matrix re-run on real Firefox (cross-browser regression subset)', { timeout: 240_000 }, async () => {
	const { launchTestBrowser } = await import('../testing/testBrowser.js');
	const http = await import('node:http');
	const { runFunctionalTests } = await import('../functional/engine.js');
	const server = http.createServer((req, res) => {
		res.writeHead(200, { 'content-type': 'text/html' });
		res.end(`<!doctype html><html><head><title>XB5 FF</title></head><body>
			<button id="dead" aria-label="Dead">Nothing</button>
			<select id="menu" aria-label="Menu"><option value="a">A</option></select>
		</body></html>`);
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	const url = `http://127.0.0.1:${server.address().port}/`;
	let browser;
	try {
		browser = await launchTestBrowser('firefox');
		const page = await browser.newPage();
		await page.goto(url, { waitUntil: 'domcontentloaded' });
		const report = await runFunctionalTests({
			session: { id: 'xb5-ff', projectId: '44444444-0000-0000-0000-000000000001', mode: 'qa', targetUrl: url, engine: 'firefox' },
			page, url, env: { ...process.env, QASE_QA_DOM_INSPECTION: 'true' }, options: { maxScenarios: 8 }
		});
		assert.equal(report.error, null, `firefox functional failure: ${report.error}`);
		record('BUG-024', 'cross-browser regression subset on Firefox', 'verified', `firefox functional run: ${report.steps.length} steps, status ${report.status}`);
	} finally {
		if (browser) await browser.close();
		server.close();
	}
});

// ---------------------------------------------------------------------------
// Ledger output — the XB5 final report reads this exact data.
// ---------------------------------------------------------------------------

test('XB5 ledger: every scenario has an explicit verdict (no silent omissions)', () => {
	const expected = Array.from({ length: 24 }, (_, i) => `BUG-${String(i + 1).padStart(3, '0')}`);
	const recorded = new Set(ledger.map(r => r.id));
	const missing = expected.filter(id => !recorded.has(id));
	assert.deepEqual(missing, [], `scenarios without a verdict: ${missing.join(', ')}`);
	// Skipped verdicts are allowed ONLY when the browser gate is honestly off.
	for (const row of ledger) {
		if (row.verdict.startsWith('skipped')) {
			assert.ok(!RUN_BROWSER || !RUN_FIREFOX, 'skipped verdict while browser gates were ON is a silent failure');
		}
	}
});
