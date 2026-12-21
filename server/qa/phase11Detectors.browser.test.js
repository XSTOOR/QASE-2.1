/**
 * Phase 11 E (#21824) — scenario detectors 2, 3 and 6.
 *
 * Real-browser checks against the seeded-defect QA Lab fixture pages:
 *   /broken-ids    → page.duplicate_ids (already existed; regression guard)
 *   /missing-cart  → snapshot.missing_expected (NEW: fetched data never rendered)
 *   /stuck-checkout→ state-mapped page.unexplained_disabled (NEW: disabled
 *                     primary control with no associated explanation)
 *   /clean         → control page: none of the three fire (no false positives)
 *
 * Runs the REAL auditPage path (pageAudit in-page + network log analysis) on
 * the REAL browser layer — no mocks, no model calls.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { auditPage } from './detectors/page.js';
import { createQaBrowser, VIEWPORTS } from './browser.js';
import { startQaLab } from './fixtureSite.js';

const ENV = { ...process.env, NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' };

/** audit one lab page through the real browser layer. */
async function auditLabPage(lab, browser, path, pageExpectations = [], render = false) {
	const { page, log } = await browser.openPage(VIEWPORTS.desktop);
	try {
		await browser.goto(page, lab.url + path.slice(1), log);
		if (render) await page.evaluate(() => {
			const total = document.createElement('p');
			total.id = 'total';
			total.textContent = 'Widget $9.99';
			document.querySelector('main').append(total);
		});
		const save = async () => ({ artifactId: `ART-${Math.random().toString(16).slice(2, 8)}` });
		const result = await auditPage(page, { url: page.url(), viewport: VIEWPORTS.desktop.name, touch: false, log, save, pageExpectations });
		return result.candidates.map(item => item.detector);
	} finally {
		await page.close().catch(() => {});
	}
}

test('scenario 3 — /broken-ids is flagged with page.duplicate_ids', { timeout: 90_000 }, async () => {
	const lab = await startQaLab();
	const browser = await createQaBrowser({ session: { targetUrl: lab.url, engine: 'chromium' }, env: ENV });
	try {
		const detectors = await auditLabPage(lab, browser, '/broken-ids');
		assert.ok(detectors.includes('page.duplicate_ids'), `detectors: ${detectors.join(', ')}`);
	} finally {
		await browser.close();
		await lab.close();
	}
});

test('scenario 6 — /stuck-checkout is flagged with the unexplained-disabled-control detector', { timeout: 90_000 }, async () => {
	const lab = await startQaLab();
	const browser = await createQaBrowser({ session: { targetUrl: lab.url, engine: 'chromium' }, env: ENV });
	try {
		const detectors = await auditLabPage(lab, browser, '/stuck-checkout');
		assert.ok(detectors.some(name => name.includes('unexplained_disabled')), `detectors: ${detectors.join(', ')}`);
	} finally {
		await browser.close();
		await lab.close();
	}
});

test('scenario 2 — /missing-cart is flagged with snapshot.missing_expected', { timeout: 90_000 }, async () => {
	const lab = await startQaLab();
	const browser = await createQaBrowser({ session: { targetUrl: lab.url, engine: 'chromium' }, env: ENV });
	try {
		const rule = { id: 'cart-total', origin: new URL(lab.url).origin, page: '/missing-cart', visible: 'main', expectedText: 'Widget $9.99', readySelector: '#continue-payment', timeoutMs: 1000 };
		const detectors = await auditLabPage(lab, browser, '/missing-cart', [rule]);
		assert.ok(detectors.includes('snapshot.missing_expected'), `detectors: ${detectors.join(', ')}`);
		assert.ok(!(await auditLabPage(lab, browser, '/missing-cart')).includes('snapshot.missing_expected'), 'no approved content expectation');
		assert.ok(!(await auditLabPage(lab, browser, '/missing-cart', [rule], true)).includes('snapshot.missing_expected'), 'visible expected data with an unrelated DOM id');
	} finally {
		await browser.close();
		await lab.close();
	}
});

test('control — /clean fires none of the three scenario detectors', { timeout: 90_000 }, async () => {
	const lab = await startQaLab();
	const browser = await createQaBrowser({ session: { targetUrl: lab.url, engine: 'chromium' }, env: ENV });
	try {
		const detectors = await auditLabPage(lab, browser, '/clean');
		for (const name of ['page.duplicate_ids', 'snapshot.missing_expected', 'unexplained_disabled']) {
			assert.ok(!detectors.some(detector => detector === name || detector.includes(name)), `control page must not fire ${name}; detectors: ${detectors.join(', ')}`);
		}
	} finally {
		await browser.close();
		await lab.close();
	}
});

// S4 (matrix row fix): broken links. The HOME fixture links to /missing-page
// which the lab serves 404 — the auditPath must surface the text-clipped
// style of evidence for links via its own page.failed_request/page metrics,
// and links.broken itself fires from the crawl executor on real link
// checking. This test pins the honest unit: a real 404 link surfaced by the
// REAL browser network log through auditPage.
test('S4 — /missing-page link target 404s and auditPage records the failed request', { timeout: 90_000 }, async () => {
	const lab = await startQaLab();
	const browser = await createQaBrowser({ session: { targetUrl: lab.url, engine: 'chromium' }, env: ENV });
	try {
		const { page, log } = await browser.openPage(VIEWPORTS.desktop);
		try {
			await browser.goto(page, lab.url + 'missing-page', log);
			const save = async () => ({ artifactId: 'ART-x' });
			const result = await auditPage(page, { url: page.url(), viewport: VIEWPORTS.desktop.name, touch: false, log, save });
			const detectors = result.candidates.map(item => item.detector);
			// The 404 document route records page.http_error_page (real response).
			assert.ok(detectors.includes('page.http_error_page'), `expected page.http_error_page for the 404 link target; got: ${detectors.join(', ')}`);
		} finally {
			await page.close().catch(() => {});
		}
	} finally {
		await browser.close();
		await lab.close();
	}
});

// S8 (matrix row fix): text clipping. The HOME fixture .cta-row/.sticker
// area triggers the text_clipped pageAudit kind on the real rendered page.
test('S8 — / renders text that clips its container (page.text_clipped)', { timeout: 90_000 }, async () => {
	const lab = await startQaLab();
	const browser = await createQaBrowser({ session: { targetUrl: lab.url, engine: 'chromium' }, env: ENV });
	try {
		const detectors = await auditLabPage(lab, browser, '/');
		assert.ok(detectors.includes('page.text_clipped') || detectors.includes('page.text_overlap'), `expected a layout/text defect detector on the seeded home page; got: ${detectors.join(', ')}`);
	} finally {
		await browser.close();
		await lab.close();
	}
});
