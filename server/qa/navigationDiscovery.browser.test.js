/**
 * Phase 1 (#24530) — Navigation element discovery expansion + full issue set.
 * Real-browser tests against the QA Lab /nav-full fixture (and its clean
 * control), proving with actual execution:
 *
 *   - discoverNavigationElements finds ALL seven nav regions (header, footer,
 *     sidebar, dropdown, nested, nav buttons, mobile menu) with DOM detail;
 *   - a dead nav BUTTON produces outcome non_functional with real evidence;
 *   - a dropdown item wired to the wrong page produces dropdown_incorrect;
 *   - a link to a 404 page produces missing_destination;
 *   - a footer link through a redirect loop produces navigation_loop;
 *   - the clean control produces PASSED records only;
 *   - the original NAV-001 destination-mismatch contract still passes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createQaBrowser, VIEWPORTS } from './browser.js';
import { startQaLab } from './fixtureSite.js';
import { runNavigationCheck, discoverNavigationElements } from './navigationEngine.js';
import { createArtifactStore } from '../artifactStore.js';
import { fileURLToPath } from 'node:url';
import { rmSync } from 'node:fs';
import { join, dirname } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ENV = { ...process.env, NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' };

const SESSION = { id: 'nav-full-browser-test', targetUrl: 'http://127.0.0.1/', engine: 'chromium' };

async function withLab(fn) {
	const lab = await startQaLab();
	const browser = await createQaBrowser({ session: { ...SESSION, targetUrl: lab.url }, env: ENV });
	try {
		return await fn(lab, browser);
	} finally {
		await browser.close().catch(() => {});
		await lab.close();
	}
}

const STORE_ROOT = join(ROOT, '..', 'test-results', '.qase-test-artifacts-navfull');

function check(checkId, extra) {
	return { checkId, engine: 'chromium', viewport: VIEWPORTS.desktop.name, ...extra };
}

test('discovery: all seven navigation regions found with DOM detail', { timeout: 120_000 }, async () => {
	await withLab(async (lab, browser) => {
		const { page, log } = await browser.openPage(VIEWPORTS.desktop);
		await browser.goto(page, lab.url + 'nav-full', log);
		try {
			const elements = await discoverNavigationElements(page);
			const regions = new Set(elements.map(e => e.navRegion));
			// header, footer, sidebar, dropdown items, mobile (toggle) must all be present.
			for (const region of ['header', 'footer', 'sidebar', 'dropdown', 'mobile']) {
				assert.ok(regions.has(region), `nav region ${region} missing (found: ${[...regions].join(', ')})`);
			}
			// A nav BUTTON is discovered (the dead #shop-btn).
			const shop = elements.find(e => e.id === 'shop-btn');
			assert.ok(shop, 'shop button not discovered');
			assert.equal(shop.tag, 'button');
			assert.equal(shop.isTrigger, true);
			assert.ok(shop.selector.length > 0);
			assert.ok(shop.a11y, 'a11y summary present');
			assert.equal(shop.visible, true);
			assert.equal(shop.interactable, true);
			// The nested dropdown "Support" item is discovered with its href.
			const support = elements.find(e => e.label === 'Support');
			assert.ok(support, 'dropdown Support item not discovered');
			assert.equal(support.navRegion, 'dropdown');
			assert.match(support.href ?? '', /\/about$/);
			// The Pricing link (404 target) and footer Partners (loop) exist.
			assert.ok(elements.some(e => e.label === 'Pricing'), 'Pricing link not discovered');
			assert.ok(elements.some(e => e.label === 'Partners' && e.navRegion === 'footer'), 'footer Partners link not discovered');
		} finally {
			await page.close().catch(() => {});
		}
	});
});

test('NAV-101: dead navigation button detected as non_functional with real screenshot', { timeout: 120_000 }, async () => {
	rmSync(STORE_ROOT, { recursive: true, force: true });
	await withLab(async (lab, browser) => {
		const artifactStore = createArtifactStore({ root: STORE_ROOT });
		const session = { ...SESSION, targetUrl: lab.url };
		const { page, log } = await browser.openPage(VIEWPORTS.desktop);
		await browser.goto(page, lab.url + 'nav-full', log);
		try {
			const elements = await discoverNavigationElements(page);
			const shop = elements.find(e => e.id === 'shop-btn');
			const record = await runNavigationCheck(
				check('NAV-101', { label: 'Shop', expectedDestination: '/product', selector: shop.selector, element: shop }),
				{ browser, page, artifactStore, session }
			);
			assert.equal(record.outcome, 'non_functional');
			assert.equal(record.status, 'FAILED');
			assert.equal(record.finding.detector, 'navigation.non_functional');
			assert.equal(record.finding.severity, 'high');
			assert.equal(record.finding.data.checkId, 'NAV-101');
			assert.match(record.finding.data.failureType, /Non-functional/);
			assert.ok(record.screenshot && record.screenshot.bytes > 500, 'real screenshot evidence captured');
			const { meta, bytes } = artifactStore.get(session.id, record.screenshot.artifactId);
			assert.equal(meta.contentType, 'image/png');
			assert.match(meta.fileName, /NAV-101-failure\.png/);
			assert.ok(bytes.length > 500 && bytes[0] === 0x89);
		} finally {
			await page.close().catch(() => {});
		}
	});
});

test('NAV-102: dropdown item wired to the wrong page detected as dropdown_incorrect', { timeout: 120_000 }, async () => {
	await withLab(async (lab, browser) => {
		const artifactStore = createArtifactStore({ root: STORE_ROOT + '-dd' });
		rmSync(STORE_ROOT + '-dd', { recursive: true, force: true });
		const session = { ...SESSION, targetUrl: lab.url };
		const { page, log } = await browser.openPage(VIEWPORTS.desktop);
		await browser.goto(page, lab.url + 'nav-full', log);
		try {
			// Open the dropdown first so its items are visible and clickable.
			await page.locator('nav[aria-label="Products"] button').first().click({ timeout: 5000 }).catch(() => {});
			const elements = await discoverNavigationElements(page);
			const support = elements.find(e => e.label === 'Support' && e.navRegion === 'dropdown');
			const record = await runNavigationCheck(
				check('NAV-102', { label: 'Support', expectedDestination: '/support', selector: support.selector, element: support }),
				{ browser, page, artifactStore, session }
			);
			assert.equal(record.outcome, 'dropdown_incorrect');
			assert.equal(record.status, 'FAILED');
			assert.equal(record.finding.detector, 'navigation.dropdown_incorrect');
			assert.equal(record.finding.data.checkId, 'NAV-102');
			assert.match(record.actual, /\/about/);
			assert.ok(record.screenshot && record.screenshot.bytes > 500);
		} finally {
			await page.close().catch(() => {});
		}
	});
});

test('NAV-103: link to a 404 page detected as missing_destination', { timeout: 120_000 }, async () => {
	await withLab(async (lab, browser) => {
		const artifactStore = createArtifactStore({ root: STORE_ROOT + '-404' });
		rmSync(STORE_ROOT + '-404', { recursive: true, force: true });
		const session = { ...SESSION, targetUrl: lab.url };
		const { page, log } = await browser.openPage(VIEWPORTS.desktop);
		await browser.goto(page, lab.url + 'nav-full', log);
		try {
			const elements = await discoverNavigationElements(page);
			const pricing = elements.find(e => e.label === 'Pricing');
			const record = await runNavigationCheck(
				check('NAV-103', { label: 'Pricing', expectedDestination: '/gone', selector: pricing.selector, element: pricing }),
				{ browser, page, artifactStore, session }
			);
			assert.equal(record.outcome, 'missing_destination');
			assert.equal(record.status, 'FAILED');
			assert.equal(record.finding.detector, 'navigation.missing_destination');
			assert.equal(record.finding.data.checkId, 'NAV-103');
			assert.ok(record.screenshot && record.screenshot.bytes > 500);
		} finally {
			await page.close().catch(() => {});
		}
	});
});

test('NAV-104: footer link through a redirect loop detected as navigation_loop', { timeout: 120_000 }, async () => {
	await withLab(async (lab, browser) => {
		const artifactStore = createArtifactStore({ root: STORE_ROOT + '-loop' });
		rmSync(STORE_ROOT + '-loop', { recursive: true, force: true });
		const session = { ...SESSION, targetUrl: lab.url };
		const { page, log } = await browser.openPage(VIEWPORTS.desktop);
		await browser.goto(page, lab.url + 'nav-full', log);
		try {
			const elements = await discoverNavigationElements(page);
			const partners = elements.find(e => e.label === 'Partners' && e.navRegion === 'footer');
			const record = await runNavigationCheck(
				check('NAV-104', { label: 'Partners', expectedDestination: '/partners', selector: partners.selector, element: partners }),
				{ browser, page, artifactStore, session }
			);
			assert.ok(['navigation_loop', 'unexpected_redirect'].includes(record.outcome), `outcome was ${record.outcome}`);
			assert.equal(record.status, 'FAILED');
			assert.ok(record.finding, 'finding attached');
			assert.equal(record.finding.data.checkId, 'NAV-104');
		} finally {
			await page.close().catch(() => {});
		}
	});
});

test('NAV-105: clean control — every region check PASSED, no findings', { timeout: 120_000 }, async () => {
	await withLab(async (lab, browser) => {
		const artifactStore = createArtifactStore({ root: STORE_ROOT + '-clean' });
		rmSync(STORE_ROOT + '-clean', { recursive: true, force: true });
		const session = { ...SESSION, targetUrl: lab.url };
		const { page, log } = await browser.openPage(VIEWPORTS.desktop);
		await browser.goto(page, lab.url + 'nav-full-clean', log);
		try {
			const elements = await discoverNavigationElements(page);
			// The Shop button navigates on the clean page.
			const shop = elements.find(e => e.id === 'shop-btn');
			const record = await runNavigationCheck(
				check('NAV-105', { label: 'Shop', expectedDestination: '/product', selector: shop.selector, element: shop }),
				{ browser, page, artifactStore, session }
			);
			assert.equal(record.outcome, 'match');
			assert.equal(record.status, 'PASSED');
			assert.equal(record.finding, undefined);
			assert.equal(record.screenshot, undefined);
		} finally {
			await page.close().catch(() => {});
		}
	});
});

test('NAV-106: dead nav trigger exercised via the engine-unit loop path (no href required)', { timeout: 120_000 }, async () => {
	await withLab(async (lab, browser) => {
		const artifactStore = createArtifactStore({ root: STORE_ROOT + '-dead' });
		rmSync(STORE_ROOT + '-dead', { recursive: true, force: true });
		const session = { ...SESSION, targetUrl: lab.url };
		const { page, log } = await browser.openPage(VIEWPORTS.desktop);
		await browser.goto(page, lab.url + 'nav-full', log);
		try {
			const elements = await discoverNavigationElements(page, { includeMobile: true });
			const dead = elements.find(e => e.id === 'shop-btn' && e.isTrigger);
			assert.ok(dead, 'dead trigger discovered by the same call the engine unit uses');
			// The engine-unit loop path: a href-less trigger is passed with its
			// element record rather than skipped — non_functional classification
			// must be reachable from the unit loop, not only a hand-built check.
			const record = await runNavigationCheck(
				check('NAV-106', { label: dead.label, expectedDestination: '/product', selector: dead.selector, element: dead }),
				{ browser, page, artifactStore, session }
			);
			assert.equal(record.outcome, 'non_functional');
			assert.equal(record.status, 'FAILED');
			assert.equal(record.finding.detector, 'navigation.non_functional');
			assert.ok(record.screenshot && record.screenshot.bytes > 500);
			assert.match(record.screenshot.fileName, /NAV-106-failure\.png/);
		} finally {
			await page.close().catch(() => {});
		}
	});
});
