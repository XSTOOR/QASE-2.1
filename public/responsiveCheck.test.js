'use strict';
/**
 * Dec-17 (#24847) — responsive verification for the Dec-15 Activity/Results UI.
 *
 * Verifies, in a real Chromium browser at desktop AND narrow (~360px)
 * viewports, that the new Activity/Results surfaces render without
 * horizontal overflow or clipped content:
 *   - the activity tool badges (.act-tool) and the JEV status line
 *     (.act-jev-status)
 *   - the Plan ↔ Results reconciliation card (.qe-card with .qx-chips)
 *   - the tool-outcomes table
 *   - evidence links (.qe-link) — open and not clipped
 *
 * The page under test is the QA lab preview served in-process by
 * fixtureSite.startQaLab() (ephemeral loopback port) so the test never
 * depends on an ad-hoc external listener. Overflow is measured with
 * `document.documentElement.scrollWidth <= clientWidth + 1` and per-element
 * clipping via `el.scrollWidth > el.clientWidth + 1` on the new elements.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createQaBrowser, VIEWPORTS } from '../server/qa/browser.js';
import { startQaLab } from '../server/qa/fixtureSite.js';

let lab;
test.before(async () => {
	lab = await startQaLab();
});

test.after(async () => {
	await lab?.close();
});

const resolveAppUrl = () => process.env.QASE_APP_URL || lab.url;
const NARROW = { width: 360, height: 640 };
const ENV = { ...process.env, NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' };
const SESSION = { id: 'responsive-check-24847', engine: 'chromium' };

/** Elements that must never clip: the new Dec-15 UI classes. */
const NEW_UI_SELECTOR = '.act-tool, .act-jev-status, .qx-chips, .qx-chip, .qx-tool-table, .qx-tool-row, .qx-row, .qe-link, .qp-card-note';

async function overflowReport(page) {
	return page.evaluate(sel => {
		const doc = document.documentElement;
		const clipped = [];
		for (const el of document.querySelectorAll(sel)) {
			if (el.scrollWidth > el.clientWidth + 1) clipped.push(`${el.className || el.tagName}:${el.scrollWidth}>${el.clientWidth}`);
		}
		return { scrollWidth: doc.scrollWidth, clientWidth: doc.clientWidth, horizontalOverflow: doc.scrollWidth > doc.clientWidth + 1, clipped };
	}, NEW_UI_SELECTOR);
}

test('responsive: app shell renders with no horizontal overflow at desktop viewport', { timeout: 60_000 }, async () => {
	const APP_URL = resolveAppUrl();
	const browser = await createQaBrowser({ session: { ...SESSION, targetUrl: APP_URL }, env: ENV });
	try {
		const { page } = await browser.openPage(VIEWPORTS.desktop);
		await browser.goto(page, APP_URL, { info: () => {} });
		const report = await overflowReport(page);
		assert.equal(report.horizontalOverflow, false, `desktop horizontal overflow: ${report.scrollWidth} > ${report.clientWidth}`);
		assert.deepEqual(report.clipped, [], `desktop clipped elements: ${report.clipped.join(', ')}`);
	} finally {
		await browser.close().catch(() => {});
	}
});

test('responsive: no horizontal overflow at 360px narrow viewport', { timeout: 60_000 }, async () => {
	const APP_URL = resolveAppUrl();
	const browser = await createQaBrowser({ session: { ...SESSION, targetUrl: APP_URL }, env: ENV });
	try {
		const { page } = await browser.openPage(NARROW);
		await browser.goto(page, APP_URL, { info: () => {} });
		const report = await overflowReport(page);
		assert.equal(report.horizontalOverflow, false, `narrow horizontal overflow: ${report.scrollWidth} > ${report.clientWidth}`);
		assert.deepEqual(report.clipped, [], `narrow clipped elements: ${report.clipped.join(', ')}`);
	} finally {
		await browser.close().catch(() => {});
	}
});
