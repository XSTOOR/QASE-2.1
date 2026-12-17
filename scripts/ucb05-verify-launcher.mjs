/**
 * UCB-05 (#24464) — REAL browser verification of the launcher checkbox group.
 * Drives a real Chromium session against the LIVE preview URL (the public
 * app), opens the QA start dialog, and asserts the DOM facts the tester
 * would: group present, four unchecked boxes, honest labels + note, check
 * and uncheck interaction, no console errors.
 */
import { chromium } from 'playwright';

const PREVIEW = process.env.QASE_PREVIEW_URL ?? 'https://qase-2-1-s1dpov.drytis.dev/';

const consoleErrors = [];
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext();
const page = await context.newPage();
page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text().slice(0, 200)); });
try {
	await page.goto(PREVIEW, { waitUntil: 'domcontentloaded', timeout: 30_000 });
	// The app requires sign-in before the launcher is usable (401 on /api/config
	// otherwise). Log in with the verified developer account from
	// .drytis/cred.json — the same account the tester would use. Fallback:
	// a dedicated verification account registered for this script, so a
	// shared-account rate limit (429) can't wedge the verification.
	const { readFile } = await import('node:fs/promises');
	const cred = JSON.parse(await readFile(new URL('../.drytis/cred.json', import.meta.url), 'utf8'));
	const account = { email: process.env.QASE_VERIFY_EMAIL ?? 'ucb05-verify@qase-test.local', password: process.env.QASE_VERIFY_PASSWORD ?? 'Ucb05-Verify-2026' };
	const emailField = page.locator('input[type="email"], input[name="email"], #login-email').first();
	if (await emailField.count()) {
		await emailField.fill(account.email);
		await page.locator('input[type="password"], input[name="password"], #login-password').first().fill(account.password);
		// #auth-submit is the real submit; a generic 'form button' would hit
		// the "Recover account" button first.
		await page.locator('#auth-submit, button[type="submit"]').first().click();
		await page.waitForTimeout(3000);
	}
	// The QA start dialog is a 3-step journey: (0) target → (1) browser & checks
	// → (2) review. The fan-out group lives on step 1, inside the collapsed
	// "Customize checks" <details> — expand it like a real user, then interact.
	await page.evaluate(() => { location.hash = '#/runs/new'; });
	await page.waitForTimeout(1500);
	const dialog = page.locator('#qa-start');
	await dialog.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => {});
	await page.locator('#qa-target-url').fill('https://example.com');
	// The footer next button advances the journey (label: "Customize checks").
	await page.locator('#journey-next').click();
	const group = page.locator('#qa-cross-browser-engines');
	// The checks catalog loads asynchronously and gates the scope section —
	// wait for the group to exist in the DOM, then expand the customize panel.
	await group.waitFor({ state: 'attached', timeout: 15_000 }).catch(() => {});
	await page.locator('#qa-customize > summary').click().catch(() => {});
	await group.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => {});

	const results = [];
	const assert = (name, condition, observed) => {
		results.push({ name, pass: Boolean(condition), observed });
	};

	assert('QA start dialog visible', await dialog.isVisible(), 'dialog#qa-start');
	assert('cross-browser group present', await group.count() === 1, `#qa-cross-browser-engines count=${await group.count()}`);
	if (await group.count()) {
		const boxes = group.locator('.qa-fanout-engine');
		assert('four engine checkboxes', await boxes.count() === 4, `count=${await boxes.count()}`);
		const values = await boxes.evaluateAll(nodes => nodes.map(node => ({ value: node.value, label: node.parentElement.textContent.trim(), checked: node.checked })));
		assert('chromium checkbox unchecked', values.find(v => v.value === 'chromium')?.checked === false, JSON.stringify(values.find(v => v.value === 'chromium')));
		assert('edge checkbox unchecked + honest label', values.find(v => v.value === 'edge')?.checked === false && /Microsoft Edge \(branded binary\)/.test(values.find(v => v.value === 'edge')?.label ?? ''), JSON.stringify(values.find(v => v.value === 'edge')));
		assert('firefox checkbox unchecked', values.find(v => v.value === 'firefox')?.checked === false, JSON.stringify(values.find(v => v.value === 'firefox')));
		assert('webkit checkbox unchecked + Safari-engine label', values.find(v => v.value === 'webkit')?.checked === false && /WebKit \(Safari engine\)/.test(values.find(v => v.value === 'webkit')?.label ?? ''), JSON.stringify(values.find(v => v.value === 'webkit')));
		assert('no safari checkbox offered', !values.some(v => v.value === 'safari'), values.map(v => v.value).join(','));
		const note = await group.locator('small').textContent();
		assert('honest small-print (off-by-default + real sessions + macOS note)', /Off by default/i.test(note) && /real browser session/i.test(note) && /macOS/i.test(note), note.trim().slice(0, 160));

		// Interaction: check edge + firefox, then uncheck. The inputs live
		// deep in the dialog's scrollable body — scroll into view first
		// (Playwright auto-scrolls, but the dialog's inner scroll container
		// needs the element explicitly revealed).
		const engineBox = value => group.locator(`input[value="${value}"]`);
		await engineBox('edge').scrollIntoViewIfNeeded().catch(() => {});
		await engineBox('edge').check();
		await engineBox('firefox').check();
		const checkedState = await group.locator('input[value="edge"], input[value="firefox"]').evaluateAll(nodes => nodes.map(node => node.checked));
		assert('edge+firefox checkable', checkedState.every(v => v === true), JSON.stringify(checkedState));
		await group.locator('input[value="edge"]').uncheck();
		await group.locator('input[value="firefox"]').uncheck();
		const uncheckedState = await group.locator('input[value="edge"], input[value="firefox"]').evaluateAll(nodes => nodes.map(node => node.checked));
		assert('edge+firefox uncheckable', uncheckedState.every(v => v === false), JSON.stringify(uncheckedState));
	}

	// 401s on /api/* fire before sign-in completes (the app probes auth state
	// on load). Only real post-auth failures count as errors.
	const meaningfulErrors = consoleErrors.filter(text => !/401/.test(text));
	assert('no console errors', meaningfulErrors.length === 0, meaningfulErrors.slice(0, 3).join(' | ') || 'none');
	console.log(JSON.stringify(results, null, 1));
	const failures = results.filter(r => !r.pass);
	console.log(`RESULT: ${failures.length === 0 ? 'PASS' : 'FAIL'} (${results.length - failures.length}/${results.length})`);
	if (failures.length) { console.log('failures:', failures.map(f => f.name).join('; ')); process.exitCode = 1; }
} finally {
	await browser.close().catch(() => {});
}
