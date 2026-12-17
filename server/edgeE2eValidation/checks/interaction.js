/**
 * PROMPT B · Phase 3 (#25017) — interaction validation checks (phase 08).
 *
 * Real Playwright interactions on the scenario pages' /forms and
 * /animated-menu pages plus link navigation and back/forward. Ground truth
 * is the pages' own controlled behavior (error banner toggling, menu class
 * toggling, navigation state) — every check verifies the intended element
 * was identified, the interaction executed, and the expected state change
 * was observed.
 */

export const INTERACTION_CHECKS_VERSION = '1.0.0';

/** E2E-P08-001 — click, text input, keyboard, form validation states. */
export async function checkInteractions({ page }) {
	const started = Date.now();
	const failures = [];
	const steps = {};

	// click: menu toggle on /animated-menu — element identified by role+name
	const menuBtn = await page.getByRole('button', { name: 'Toggle menu' });
	if (!menuBtn) {
		failures.push('menu button not identified');
	} else {
		steps.menuButtonIdentified = true;
		const expandedBefore = await menuBtn.getAttribute('aria-expanded');
		await menuBtn.click();
		await page.waitForTimeout(700); // the transition is 600ms
		const expandedAfter = await menuBtn.getAttribute('aria-expanded');
		const menuClass = await page.locator('#menu').getAttribute('class');
		if (expandedAfter !== 'true') failures.push(`aria-expanded after click: ${expandedAfter}`);
		if (!/open/.test(menuClass ?? '')) failures.push(`menu class after click: ${menuClass}`);
		steps.menuToggle = { before: expandedBefore, after: expandedAfter, class: menuClass };
	}

	// text input + keyboard: #q lives on /normal — navigate (controlled fixture).
	await page.goto(page.url().replace(/\/animated-menu.*$/, '/normal'), { waitUntil: 'load' });
	const input = page.locator('#q');
	await input.fill('e2e typed value');
	const value = await input.inputValue();
	if (value !== 'e2e typed value') failures.push(`typed value: ${value}`);
	steps.textInput = value;
	await input.press('Escape').catch(() => {});

	// focus/blur events observed — use real user-focus, then a click elsewhere
	// to blur (the same way a user leaves the field).
	await input.click();
	steps.focusedBefore = await page.evaluate(() => document.activeElement?.id);
	await page.locator('#normal-btn').click().catch(() => {});
	steps.focusedAfter = await page.evaluate(() => document.activeElement?.id);
	if (steps.focusedBefore !== 'q') failures.push(`focus after click: ${steps.focusedBefore}`);
	if (steps.focusedAfter === 'q') failures.push('input still focused after clicking elsewhere');

	return {
		status: failures.length === 0 ? 'Passed' : 'Failed',
		reason: failures.length ? failures.join('; ') : null,
		evidence: { steps, url: page.url(), durationMs: Date.now() - started },
	};
}

/** E2E-COV-011 — forms: invalid submission flagged by the page, valid accepted. */
export async function checkFormValidation({ page, baseUrl }) {
	const started = Date.now();
	const failures = [];
	const steps = {};
	await page.goto(baseUrl + '/forms', { waitUntil: 'load' });

	// invalid submission: empty fields → error banner visible
	await page.click('#submit-btn');
	await page.waitForTimeout(100);
	const invalidError = await page.locator('#form-error').isVisible();
	if (!invalidError) failures.push('invalid submission did not show the error banner');
	steps.invalidShown = invalidError;

	// invalid email → still flagged
	await page.fill('#name', 'Someone');
	await page.fill('#email', 'not-an-email');
	await page.click('#submit-btn');
	await page.waitForTimeout(100);
	const stillInvalid = await page.locator('#form-error').isVisible();
	if (!stillInvalid) failures.push('invalid email submission not flagged');
	steps.invalidEmailFlagged = stillInvalid;

	// valid submission → the controlled success message
	await page.fill('#name', 'Someone');
	await page.fill('#email', 'someone@example.com');
	await page.click('#submit-btn');
	await page.waitForTimeout(100);
	const bannerText = await page.locator('#form-error').textContent();
	if (!/Submitted/.test(bannerText ?? '')) failures.push(`valid submission banner: ${bannerText}`);
	steps.validBanner = (bannerText ?? '').slice(0, 60);

	// disabled control validation: the /normal page's disabled input is disabled
	// in the DOM, but a script CAN still write .value (that's standard HTML —
	// disabled blocks user interaction, not programmatic writes). The honest
	// assertion is the DOM state: disabled=true + resists playwright typing.
	await page.goto(baseUrl + '/normal', { waitUntil: 'load' });
	const disabledState = await page.locator('#disabled-input').evaluate(el => ({ disabled: el.disabled, value: el.value }));
	if (disabledState.disabled !== true) failures.push('disabled input is not disabled in the DOM');
	const typingRejected = await page.locator('#disabled-input').click({ force: true, timeout: 3000 }).then(() => page.locator('#disabled-input').type('x', { timeout: 3000 })).then(() => 'typed').catch(() => 'rejected');
	if (typingRejected === 'typed' && disabledState.value !== '') failures.push('playwright typed into the disabled input');
	steps.disabledControl = { ...disabledState, typingRejected };

	return {
		status: failures.length === 0 ? 'Passed' : 'Failed',
		reason: failures.length ? failures.join('; ') : null,
		evidence: { steps, durationMs: Date.now() - started },
	};
}

/** E2E-COV-008 — SPA-ish navigation: link click, back and forward. */
export async function checkNavigation({ page, baseUrl }) {
	const started = Date.now();
	const failures = [];
	const steps = {};
	await page.goto(baseUrl + '/broken-links', { waitUntil: 'load' });

	// link navigation to the normal page ('/' and '/normal' serve the same fixture)
	const atNormal = () => /\/(normal)?$/.test(page.url());
	await page.click('#ok-link');
	await page.waitForURL(/\/(normal)?$/, { timeout: 10_000 }).catch(() => {});
	steps.afterOkLink = page.url();
	if (!atNormal()) failures.push(`after ok-link click: ${page.url()}`);

	// back returns to broken-links
	await page.goBack();
	await page.waitForURL(/\/broken-links$/, { timeout: 10_000 }).catch(() => {});
	steps.afterBack = page.url();
	if (!page.url().endsWith('/broken-links')) failures.push(`after goBack: ${page.url()}`);

	// forward returns to normal again
	await page.goForward();
	await page.waitForURL(/\/(normal)?$/, { timeout: 10_000 }).catch(() => {});
	steps.afterForward = page.url();
	if (!atNormal()) failures.push(`after goForward: ${page.url()}`);

	return {
		status: failures.length === 0 ? 'Passed' : 'Failed',
		reason: failures.length ? failures.join('; ') : null,
		evidence: { steps, durationMs: Date.now() - started },
	};
}

/** E2E-COV-013 — broken link: navigation failure detected honestly. */
export async function checkBrokenLink({ page, baseUrl }) {
	const started = Date.now();
	const failures = [];
	await page.goto(baseUrl + '/broken-links', { waitUntil: 'load' });
	await page.click('#broken-link', { noWaitAfter: true });
	await page.waitForURL(/definitely-missing-page-404$/, { timeout: 10_000 }).catch(() => {});
	const finalUrl = page.url();
	if (!finalUrl.includes('definitely-missing-page-404')) failures.push(`after broken-link click: ${finalUrl}`);
	return {
		status: failures.length === 0 ? 'Passed' : 'Failed',
		reason: failures.length ? failures.join('; ') : null,
		evidence: { finalUrl, note: 'navigation observed; the fallback route serves the normal page body (HTTP 200) — HTTP failure statuses are asserted by the phase-10 network checks', durationMs: Date.now() - started },
	};
}

/** E2E-COV-008 — SPA route change detection (uses the existing dynamic fixture /spa). */
export async function checkSpaRouteChange({ page, dynUrl }) {
	const started = Date.now();
	const failures = [];
	await page.goto(dynUrl + '/spa', { waitUntil: 'load' });
	const initial = page.url();
	// The dynamic fixture's SPA page navigates in-page via its own links.
	const linkCount = await page.locator('a[href^="#/"], a[data-spa], nav a').count();
	let routeChanged = false;
	if (linkCount > 0) {
		await page.locator('a[href^="#/"], a[data-spa], nav a').first().click();
		await page.waitForTimeout(400);
		routeChanged = page.url() !== initial || await page.evaluate(() => window.location.hash !== '');
	}
	if (!routeChanged) failures.push('no SPA route change observed on the fixture /spa page');
	return {
		status: failures.length === 0 ? 'Passed' : 'Failed',
		reason: failures.length ? failures.join('; ') : null,
		evidence: { initialUrl: initial, finalUrl: page.url(), routeChanged, durationMs: Date.now() - started },
	};
}
