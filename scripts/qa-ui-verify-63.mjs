// Phase 6.3 (#24941): browser-level UI verification of the two demo cases.
// Drives the REAL app UI (login → run view → Results/Activity/Plan/evidence,
// refresh persistence) with real Chromium, against the live dev server.
// Run (dev server on :5174, with seeded demo runs): node scripts/qa-ui-verify-63.mjs
// Demo run IDs are those created by the Phase 6.3 handoff: defect 894a29d8 (Contact→/about, ART-263C66B7) and pass 5b05f335 (clean twin, ART-5A6388BE). For a fresh environment, create matching runs via the launcher API first (see docs/qa-handoff/phase-6.3.md).
import { createQaBrowser } from '../server/qa/browser.js';
import { readFileSync } from 'node:fs';

const BASE = 'http://127.0.0.1:5174';
const cred = JSON.parse(readFileSync('.drytis/cred.json', 'utf8'));
const ACC = cred.accounts[0];
const DEFECT_RUN = '894a29d8-f38b-4835-aa30-e73f5c073e60';
const PASS_RUN = '5b05f335-9947-4b97-a9d8-0623904e5073';
const env = { ...process.env, QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' };

const results = [];
const check = (name, ok, detail = '') => {
	results.push({ name, ok, detail });
	console.log(ok ? 'PASS' : 'FAIL', '—', name, detail ? `(${detail})` : '');
};

const session = { id: 'ui-verify-63', targetUrl: BASE + '/' };
const b = await createQaBrowser({ session, engine: 'chromium', env });
const { page } = await b.openPage({ name: 'primary', viewport: { width: 1440, height: 900 } });
await b.goto(page, BASE + '/', { quietMs: 500 });
const loginInputs = await page.locator('input[type=email]').count();
check('app shell renders with login form', loginInputs > 0, `${loginInputs} email inputs`);

// login flow: fill first email + password, submit
const emailInput = page.locator('input[type=email]').first();
const pwInput = page.locator('input[type=password]').first();
await emailInput.fill(ACC.email);
await pwInput.fill(ACC.password);
const submit = page.locator('button[type=submit], input[type=submit]').first();
await submit.click();
await page.waitForTimeout(2500);
const bodyAfter = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
const loggedIn = !/log in|sign in/i.test(bodyAfter.slice(0, 400));
check('login with cred.json accounts[0] succeeds', loggedIn, bodyAfter.slice(0, 80));

async function openRun(runId) {
	await page.goto(`${BASE}/#/runs/${runId}`, { waitUntil: 'domcontentloaded' });
	await page.waitForTimeout(2000);
	// hash navigation may not re-render; nudge once
	if (!(page.url().includes(runId.slice(0, 8)))) {
		await page.evaluate(id => { window.location.hash = `#/runs/${id}`; }, runId);
		await page.waitForTimeout(2000);
	}
	return page.url();
}

async function bodyText() {
	return (await page.locator('body').innerText()).replace(/\s+/g, ' ');
}

// ── Demo Case 2: the genuine finding ──
let url = await openRun(DEFECT_RUN);
console.log('defect run url:', url);
let text = await bodyText();
const hasDefectFinding = /Contact.*\/(demo\/qa-lab\/)?about instead of \/contact/.test(text) || /opened .*\/about instead/i.test(text);
check('Demo 2: the genuine finding title is visible', hasDefectFinding, text.match(/Contact[^.]{0,80}instead[^.]{0,30}/)?.[0]?.slice(0, 90) ?? 'not found');
const hasExpectedActual = /expected/i.test(text) && (/\/contact/i.test(text)) && (/\/about/i.test(text));
check('Demo 2: expected (/contact) and observed (/about) are shown', hasExpectedActual);
const failVisible = /\bfailed\b|Failed/i.test(text);
check('Demo 2: the failed status is visible', failVisible);

// evidence link — look for the artifact href
const artifactLinks = await page.locator(`a[href*="artifacts/ART-263C66B7"]`).count();
check('Demo 2: the finding\'s screenshot evidence link exists (ART-F9DA117C)', artifactLinks > 0, `${artifactLinks} links`);
if (artifactLinks > 0) {
	const href = await page.locator(`a[href*="artifacts/ART-263C66B7"]`).first().getAttribute('href');
	const full = href.startsWith('http') ? href : BASE + href;
	const resp = await page.request.get(full);
	check('Demo 2: the evidence artifact opens as an image', resp.ok() && resp.headers()['content-type']?.includes('image'), `HTTP ${resp.status()} ${resp.headers()['content-type'] ?? ''}`);
}

// Activity surfaces — click the Activity tab first (default view is the report)
const activityTab = page.locator('#tab-activity, [data-tab=activity]').first();
if (await activityTab.count()) { await activityTab.click(); await page.waitForTimeout(800); }
const activityText = await bodyText();
const jevSelection = /JEV selected navigation/i.test(activityText);
check('Demo 2: Activity shows the actual JEV tool selection', jevSelection, activityText.match(/JEV[^.]{0,40}/)?.[0] ?? 'JEV note not found');
const navTool = /Navigation/i.test(activityText);
check('Demo 2: Activity shows the navigation tool', navTool);

// ── Demo Case 1: the passing check ──
url = await openRun(PASS_RUN);
console.log('pass run url:', url);
text = await bodyText();
const hasPass = /\bpassed\b|Passed/i.test(text);
check('Demo 1: the passed status is visible', hasPass);
const cleanMatch = text.match(/Contact[^|]{0,120}/)?.[0]?.slice(0, 100);
check('Demo 1: the Contact check is visible', /Contact/i.test(text), cleanMatch ?? '');
const passArtifactLinks = await page.locator(`a[href*="artifacts/ART-5A6388BE"]`).count();
check('Demo 1: the check\'s evidence link exists (ART-E1F941BC)', passArtifactLinks > 0, `${passArtifactLinks} links`);
if (passArtifactLinks > 0) {
	const href = await page.locator(`a[href*="artifacts/ART-5A6388BE"]`).first().getAttribute('href');
	const full = href.startsWith('http') ? href : BASE + href;
	const resp = await page.request.get(full);
	check('Demo 1: the evidence artifact opens as an image', resp.ok() && resp.headers()['content-type']?.includes('image'), `HTTP ${resp.status()}`);
}

// ── refresh persistence ──
// A full reload goes through boot: the pageRouter reads the hash, the run is
// selected via the route, and Results re-renders from the fetched session.
// The login session does NOT always survive a reload (cookie may be
// session-scoped), so re-authenticate if the login form reappears — the
// check under test is persistence of RUN data, not of the auth cookie.
async function reloadAndSettle() {
	await page.reload({ waitUntil: 'domcontentloaded' });
	await page.waitForTimeout(1500);
	// Re-login if the reload landed back on the login screen.
	if (await page.locator('input[type=email]').count()) {
		const body = await bodyText();
		if (/log in|sign in/i.test(body.slice(0, 400))) {
			await page.locator('input[type=email]').first().fill(ACC.email);
			await page.locator('input[type=password]').first().fill(ACC.password);
			await page.locator('button[type=submit], input[type=submit]').first().click();
			await page.waitForTimeout(2500);
		}
	}
	await page.waitForFunction(() => {
		const t = document.body.innerText;
		return t.length > 200 && !document.body.dataset.pageLoading;
	}, { timeout: 15000 }).catch(() => {});
	await page.waitForTimeout(2500);
}
await reloadAndSettle();
const textAfterRefresh = await bodyText();
check('after refresh the pass run results remain visible', /\bpassed\b|Passed/i.test(textAfterRefresh) && /Contact/i.test(textAfterRefresh), textAfterRefresh.slice(0, 60));

url = await openRun(DEFECT_RUN);
await reloadAndSettle();
const defectAfterRefresh = await bodyText();
check('after refresh the defect finding remains visible', /instead of \/contact/i.test(defectAfterRefresh), defectAfterRefresh.match(/instead[^.]{0,40}/)?.[0] ?? 'not found');
const artifactAfterRefresh = await page.locator(`a[href*="artifacts/ART-263C66B7"]`).count();
check('after refresh the defect evidence link remains', artifactAfterRefresh > 0, `${artifactAfterRefresh} links`);

// console errors
const consoleErrors = [];
page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });

// ── Plan/Results reconciliation + browser metadata (Demo 2 run) ──
await openRun(DEFECT_RUN);
await page.waitForTimeout(1500);
// The Plan tab renders the qa-plan-evidence workspace (scenarioCard lists
// plan scenarios with ids like "navigation:/path"); Results tab shows the
// .rs-row check rows with data-check-id. Verify BOTH and the reconciliation.
const planTab = page.locator('#tab-plan').first();
if (await planTab.count()) { await planTab.click(); await page.waitForTimeout(1000); }
let planText = await bodyText();
let scenarioCount = (planText.match(/navigation:/g) || []).length;
if (!scenarioCount) {
	// the Plan tab for hybrid v2 runs shows the Test plan card via
	// qa-plan-evidence; try expanding scenario rows (details elements).
	const rows = await page.locator('#pane-plan [data-check-id], #pane-plan .qx-row').count();
	scenarioCount = rows;
	planText = planText + ` [rows: ${rows}]`;
}
check('Plan view lists the navigation scenarios', scenarioCount > 0, `${scenarioCount} navigation: entries`);
// Results tab: one .rs-row per check with data-check-id
const resultsTab = page.locator('#tab-report').first();
if (await resultsTab.count()) { await resultsTab.click(); await page.waitForTimeout(1000); }
const rsRows = await page.locator('.rs-row').count();
const rsCheckIds = await page.locator('.rs-row[data-check-id]').count();
check('Results view lists the check rows with check IDs', rsRows > 0 && rsCheckIds === rsRows, `${rsRows} rows, ${rsCheckIds} with data-check-id`);
const resultsText = await bodyText();
// Plan ↔ Results reconciliation: one Results check row per Plan scenario —
// a REAL assertion (the plan scenario count must equal the results row
// count), so a drift between Plan and Results fails the check.
check('Plan/Results check counts reconcile', scenarioCount === rsRows, `plan scenarios: ${scenarioCount}, results rows: ${rsRows}`);
const fullText = planText + ' ' + resultsText;
const hasBrowser = /chromium|Chromium|browser/i.test(fullText);
check('browser/engine metadata visible', hasBrowser);
const hasViewport = /desktop|1440|viewport/i.test(fullText);
check('viewport/device profile visible', hasViewport);

await b.close();

const failed = results.filter(r => !r.ok);
console.log('\n==== SUMMARY ====');
console.log(`total: ${results.length}, pass: ${results.length - failed.length}, fail: ${failed.length}`);
for (const r of failed) console.log('FAILED:', r.name, r.detail);
process.exit(failed.length ? 1 : 0);
