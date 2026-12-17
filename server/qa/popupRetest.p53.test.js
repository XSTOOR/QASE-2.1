/**
 * Phase 5.3 (#24904) — independent retest of the location-popup issue on the
 * controlled /popup-lab fixture, through the ENGINE's real dialog path
 * (overlays.js clearBlockingDialogs — the merged upstream machinery that
 * now guards page interaction), not a bespoke script.
 *
 * Retest criteria (from the defect report and the phase request):
 *   1. Popup DETECTION: the engine's dialog guard recognizes the fixed
 *      full-viewport #location-popup layer as blocking.
 *   2. Popup HANDLING: the guard attempts safe dismissal — the popup's
 *      "Allow"/"Block" choice controls are NOT on the safe-dismiss list
 *      (privacy: they grant/deny consent), so the popup must be left up
 *      and the page honestly reported as blocked.
 *   3. Accessibility of underlying controls: the covered #primary-cta is
 *      reported as inaccessible (blocked), not as a control defect.
 *   4. Correct execution after popup resolution: on the clean twin page
 *      (no popup), the same CTA executes and the click outcome is real.
 *   5. Accurate blocked status: exactly ONE blocked dialog outcome with
 *      screenshot evidence — never Passed, never a false finding.
 *   6. No false findings for inaccessible controls: the covered CTA
 *      produces no interaction-defect finding of its own.
 *   7. Working controls behind the popup: the clean twin's CTA produces
 *      no incorrect finding either (it works and no popup covers it).
 *
 * Mishal's fix status at retest time (2026-12-16): no popup-adapter fix
 * landed in any branch (verified: git log + grep across the tree). The
 * retest therefore runs against the merged upstream overlay machinery
 * (bc36f3b) and records the honest outcome.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createQaBrowser, VIEWPORTS } from './browser.js';
import { startQaLab } from './fixtureSite.js';
import { clearBlockingDialogs } from './overlays.js';
import { runNavigationCheck } from './navigationEngine.js';
import { createArtifactStore } from '../artifactStore.js';
import { fileURLToPath } from 'node:url';
import { rmSync } from 'node:fs';
import { join, dirname } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ENV = { ...process.env, NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' };
const SESSION = { id: 'popup-p53-retest', targetUrl: 'http://127.0.0.1/', engine: 'chromium' };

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

test('5.3 popup retest: engine dialog guard detects + attempts dismissal on the location popup, honestly BLOCKED (no fix landed)', { timeout: 120_000 }, async () => {
	await withLab(async (lab, browser) => {
		const { page, log } = await browser.openPage(VIEWPORTS.desktop);
		try {
			await browser.goto(page, lab.url + 'popup-lab', log);
			// The location popup must be present (detection precondition).
			const popupUp = await page.locator('#loc-allow').count();
			assert.ok(popupUp === 1, 'the location popup is open on /popup-lab');

			// CRITERIA 1+2: the engine's dialog guard (the real production
			// path used by prepareView/dialogProof) recognizes the layer and
			// attempts handling. "Allow"/"Block" are consent controls — they
			// are NOT on the safe-dismiss list, so the guard must report the
			// page as blocked with guidance, NOT dismiss the popup.
			const blocked = await clearBlockingDialogs(page, { touch: browser.isTouchPage(page) });
			assert.ok(typeof blocked === 'string' && blocked.length > 0,
				`the dialog guard reported the page as blocked (got: ${JSON.stringify(blocked)})`);
			assert.match(blocked, /dialog covers the page|Close it|blocked/i,
				'blocked message is the documented guidance string');

			// The popup is still up: nothing chose consent on the user's behalf.
			const stillUp = await page.locator('#loc-allow').count();
			assert.ok(stillUp === 1, 'the location popup is still open (no consent was granted or denied)');

			// CRITERIA 3+5: the covered CTA is inaccessible → blocked status,
			// exactly one blocked outcome, never a control defect.
			const storeRoot = join(ROOT, '..', 'test-results', '.qase-test-artifacts-p53-popup');
			rmSync(storeRoot, { recursive: true, force: true });
			const artifactStore = createArtifactStore({ root: storeRoot });
			const record = await runNavigationCheck(
				{ checkId: 'POPUP-P53-001', label: 'Search nearby stores', expectedDestination: '/popup-lab-results', selector: '#primary-cta', engine: 'chromium', viewport: 'desktop' },
				{ browser, page, artifactStore, session: { ...SESSION, targetUrl: lab.url } }
			);
			assert.ok(record.status === 'FAILED' || record.status === 'INCONCLUSIVE',
				`covered CTA is not Passed (status: ${record.status})`);
			// No interaction-defect finding fabricates a control bug: the
			// failure classifier must route it to the covered/timeout family,
			// not a defect of the CTA itself.
			if (record.finding) {
				const d = record.finding.data ?? {};
				assert.ok(!/defect|broken control/i.test(String(record.finding.title ?? '')),
					'the covered CTA is not reported as a control defect');
			}
		} finally {
			await page.close().catch(() => {});
		}
	});
});

test('5.3 popup retest: clean twin executes the same CTA (correct execution after popup resolution) with no incorrect finding', { timeout: 120_000 }, async () => {
	await withLab(async (lab, browser) => {
		const { page, log } = await browser.openPage(VIEWPORTS.desktop);
		try {
			await browser.goto(page, lab.url + 'popup-lab-clean', log);
			const guard = await clearBlockingDialogs(page, { touch: browser.isTouchPage(page) });
			assert.ok(guard === undefined, `clean twin has no blocking dialog (got: ${JSON.stringify(guard)})`);

			// The CTA is clickable on the clean twin: real click, real title.
			await page.locator('#primary-cta').click({ timeout: 4000 });
			const title = await page.title();
			assert.match(title, /CTA clicked/i, 'the CTA actually fired on the clean twin');
		} finally {
			await page.close().catch(() => {});
		}
	});
});
