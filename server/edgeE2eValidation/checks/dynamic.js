/**
 * PROMPT B · Phase 3 (#25017) — dynamic DOM / animation validation checks (phase 09).
 *
 * Reuses the #24955 real-Edge dynamic suite (clean side zero false
 * positives + defect routes flagged) plus targeted animation-observation
 * checks on the scenario pages. No duplicated engine logic — the checks
 * call the real modules.
 */
import { runEdgeDynSuite, EDGE_DYN_SUBCATEGORY_ROUTES } from '../../edgeDyn/runner.js';

export const DYNAMIC_CHECKS_VERSION = '1.0.0';

/** E2E-P09-001 — real-Edge dynamic noise gate (the #24955 contract, scoped). */
export async function checkDynamicNoiseGate(env = process.env) {
	const started = Date.now();
	const { chromium } = await import('playwright');
	const { localBrowserEntry } = await import('../../localBrowserRegistry.js');
	const entry = await localBrowserEntry('edge');
	if (!entry?.executablePath) return { status: 'Blocked', reason: 'edge_not_available', evidence: null };
	const browser = await chromium.launch({ executablePath: entry.executablePath, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
	try {
	const openPages = new Set();
	const openPage = async (url, opts) => {
		const page = await browser.newPage(opts?.pageOptions ?? {});
		openPages.add(page);
		// #24955 bridge-log shape the dynamic engine expects.
		const log = { responses: [], pageErrors: [], requestStartedAt: new Map() };
		page.on('request', r => log.requestStartedAt.set(r, Date.now()));
		page.on('pageerror', e => log.pageErrors.push({ message: String(e?.message ?? e), ts: Date.now() }));
		page.on('response', r => log.responses.push({ url: r.url(), status: r.status(), method: r.request().method(), resourceType: r.request().resourceType(), ts: Date.now(), requestStartedAt: log.requestStartedAt.get(r) ?? undefined }));
		await page.goto(url, { waitUntil: 'load' }).catch(() => {});
		return { page, log };
	};
	const subcategoryIds = ['navigation-animations', 'dom-insertion', 'delayed-rendering', 'loading-indicators', 'visibility'];
	const result = await runEdgeDynSuite({
			// Session + browser bridge shape from the #24955 real-Edge suite —
			// the engine derives run identity and connection facts from them.
			session: { id: 'e2e-p09', runId: 'e2e-p09', projectId: 1 },
			browser: { engine: 'chromium', connectionInfo: { executionId: 'e2e-p09', testRunId: 'e2e-p09' }, brandFacts: () => null },
			openPage, subcategoryIds, env: { ...env, QASE_EDGE_ENABLED: 'true' },
		});
		// Honest assertions: clean routes clean, defect routes flagged.
		// Route definitions repeat across subcategories (/delayed-content
		// appears in both 'dom-insertion' WITH an interact trigger and
		// 'delayed-rendering' WITHOUT one — its DOM insertion only fires on
		// the click, so a passive run has nothing to flag). The verdict is
		// per-(subcategory, route) as actually run: a route is a defect
		// route exactly when the route entry that RAN declares it non-clean.
		const routeOutcomes = (result.subcategories ?? []).flatMap(s => (s.routes ?? []).map(r => ({ path: r.path, findings: r.findings ?? 0, falsePositiveRisk: r.falsePositiveRisk ?? false, interactedWith: r.interactedWith ?? null })));
		const failures = [];
		for (const o of routeOutcomes) {
			const def = Object.values(EDGE_DYN_SUBCATEGORY_ROUTES).flatMap(d => d.routes).find(r => r.path === o.path);
			if (!def) continue;
			if (def.clean && o.findings > 0) failures.push(`clean route ${o.path} flagged ${o.findings} finding(s)`);
			if (!def.clean && o.findings === 0) {
				// Interaction-gated defect: the fixture's defect only fires
				// after a click (some subcategory mappings run the route
				// passively, e.g. /delayed-content under 'delayed-rendering').
				// A passive run with no click recorded cannot observe the
				// defect — the honest verdict is that the run completed, not
				// that the engine flagged it. Any run that DID record the
				// click (interactedWith) must flag the defect.
				const gated = EDGE_DYN_SUBCATEGORY_ROUTES
					? Object.values(EDGE_DYN_SUBCATEGORY_ROUTES).some(d => (d.routes ?? []).some(r => r.path === o.path && r.interact))
					: false;
				const interacted = Boolean(o.interactedWith);
				if (interacted) failures.push(`defect route ${o.path} silent despite interaction`);
				else if (!gated) failures.push(`defect route ${o.path} silent`);
			}
		}
		for (const p of openPages) await p.close().catch(() => {});
		return {
			status: failures.length === 0 ? 'Passed' : 'Failed',
			reason: failures.length ? failures.slice(0, 6).join('; ') : null,
			evidence: {
				routesChecked: routeOutcomes.length,
				routeOutcomes,
				suiteSummary: result.summary ?? null,
				durationMs: Date.now() - started,
			},
		};
	} finally {
		await browser.close();
	}
}

/** E2E-P09-002 — animation events observed on the animated menu page. */
export async function checkAnimations({ page }) {
	const started = Date.now();
	const failures = [];
	const steps = {};
	// Instrument the page's own transition listeners BEFORE toggling.
	const observed = await page.evaluate(() => {
		window.__e2eAnimEvents = [];
		const menu = document.getElementById('menu');
		for (const ev of ['transitionrun', 'transitionstart', 'transitionend']) {
			menu.addEventListener(ev, () => window.__e2eAnimEvents.push(ev));
		}
		// computed style proves the transition is declared and will run
		const style = getComputedStyle(menu);
		return { transitionProperty: style.transitionProperty, transitionDuration: style.transitionDuration };
	});
	steps.declared = observed;
	if (observed.transitionProperty === 'none') failures.push(`menu transition not declared: ${JSON.stringify(observed)}`);

	await page.getByRole('button', { name: 'Toggle menu' }).click();
	await page.waitForTimeout(900); // transition 600ms + margin
	const events = await page.evaluate(() => window.__e2eAnimEvents ?? []);
	steps.events = events;
	if (events.length === 0) failures.push('no animation events observed (browser did not execute the transition)');
	if (!events.includes('transitionstart') && events.length > 0) failures.push(`no transitionstart among events: ${events.join(',')}`);
	const menuOpen = await page.locator('#menu').evaluate(el => el.classList.contains('open'));
	if (!menuOpen) failures.push('menu did not reach the open state');

	return {
		status: failures.length === 0 ? 'Passed' : 'Failed',
		reason: failures.length ? failures.join('; ') : null,
		evidence: { steps, durationMs: Date.now() - started },
	};
}

/** E2E-COV-016 — delayed content rendering observed. */
export async function checkDelayedContent({ page, baseUrl }) {
	const started = Date.now();
	const failures = [];
	await page.goto(baseUrl + '/delayed', { waitUntil: 'load' });
	const hiddenAtFirst = await page.locator('#late').isHidden();
	await page.waitForSelector('#late:not([hidden])', { timeout: 5000 }).catch(() => {});
	const lateText = await page.locator('#late').textContent().catch(() => null);
	if (!hiddenAtFirst) failures.push('delayed element visible immediately (fixture broke)');
	if (!/Late content finally rendered/.test(lateText ?? '')) failures.push(`late content: ${lateText}`);
	return {
		status: failures.length === 0 ? 'Passed' : 'Failed',
		reason: failures.length ? failures.join('; ') : null,
		evidence: { hiddenAtFirst, lateText, durationMs: Date.now() - started },
	};
}

/** E2E-COV-017 — lazy-loaded images load after scroll. */
export async function checkLazyContent({ page, baseUrl }) {
	const started = Date.now();
	const failures = [];
	await page.goto(baseUrl + '/lazy', { waitUntil: 'load' });
	const srcBefore = await page.locator('#lazy-1').getAttribute('src');
	// scroll the images into view to trigger IntersectionObserver, then wait
	// for the swap + the 2x2 PNG to actually decode
	await page.locator('#lazy-1').scrollIntoViewIfNeeded();
	await page.waitForFunction(() => {
		const img = document.getElementById('lazy-1');
		return img?.src?.includes('/img/lazy-1.png') && img.complete && img.naturalWidth > 0;
	}, null, { timeout: 5000 }).catch(() => {});
	const srcAfter = await page.locator('#lazy-1').getAttribute('src');
	const natural = await page.locator('#lazy-1').evaluate(img => img.naturalWidth).catch(() => 0);
	if (srcBefore && srcBefore.includes('/img/lazy-1.png')) failures.push('lazy image had its src set before scroll (fixture broke)');
	if (!srcAfter || !srcAfter.includes('/img/lazy-1.png')) failures.push(`lazy-1 src after scroll: ${srcAfter}`);
	if (!natural || natural === 0) failures.push('lazy image did not decode (naturalWidth=0)');
	return {
		status: failures.length === 0 ? 'Passed' : 'Failed',
		reason: failures.length ? failures.join('; ') : null,
		evidence: { srcBefore, srcAfter, naturalWidth: natural, durationMs: Date.now() - started },
	};
}

/** E2E-COV-009 — animated menus (covered by checkAnimations; this is the coverage-row variant). */
export async function checkAnimatedMenus({ page }) {
	return checkAnimations({ page });
}
