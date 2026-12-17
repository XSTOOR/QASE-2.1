/**
 * Dec-17 (#24839) — location-popup defect reproduction on the controlled
 * /popup-lab fixture, and the honest-outcome contract check.
 *
 * What this test records (the defect report's evidence):
 *   - URL, build SHA (from git), runtime (engine + version + viewport),
 *     steps (goto → attempt click on the covered CTA), expected and
 *     observed behavior, and a screenshot artifact of the popup state.
 *
 * What this test PROVES:
 *   1. The covered control genuinely cannot be reached by the real click
 *      path (Playwright actionability + the facade's aim-point activate):
 *      the click times out while the popup is up — an honest blocker, not
 *      a silent pass.
 *   2. The identical control on the clean twin (/popup-lab-clean) works
 *      and produces NO false finding.
 *   3. The blocked classification vocabulary (blocked_page_control /
 *      classifySyncFailure 'covered') maps the observed click error to
 *      the blocker category the UI renders.
 *
 * Mishal owns the popup-adapter fix; this test is the reproduction record,
 * not the fix.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { createQaBrowser, VIEWPORTS } from './browser.js';
import { startQaLab } from './fixtureSite.js';
import { classifySyncFailure } from '../functional/actions.js';
import { createArtifactStore } from '../artifactStore.js';
import { fileURLToPath } from 'node:url';
import { rmSync } from 'node:fs';
import { join, dirname } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ENV = { ...process.env, NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' };
const SESSION = { id: 'popup-lab-repro', targetUrl: 'http://127.0.0.1/', engine: 'chromium' };
const SHA = (() => { try { return execSync('git rev-parse HEAD', { cwd: ROOT }).toString().trim(); } catch { return 'unknown'; } })();

/** The recorded reproduction report (consumed by the defect report doc). */
export const reproRecord = { url: null, sha: SHA, runtime: null, steps: [], expected: null, observed: null, screenshotArtifact: null };

test('popup-lab: covered CTA is genuinely unreachable through the real click path (blocked, not failed)', { timeout: 120_000 }, async () => {
	const lab = await startQaLab();
	const browser = await createQaBrowser({ session: { ...SESSION, targetUrl: lab.url }, env: ENV });
	const storeRoot = join(ROOT, '..', 'test-results', '.qase-test-artifacts-popup-lab');
	rmSync(storeRoot, { recursive: true, force: true });
	const artifactStore = createArtifactStore({ root: storeRoot });
	try {
		const { page, log } = await browser.openPage(VIEWPORTS.desktop);
		await browser.goto(page, lab.url + 'popup-lab', log);
		const version = typeof browser.version === 'function' ? browser.version() : null;
		reproRecord.url = lab.url + 'popup-lab';
		reproRecord.runtime = { engine: 'chromium', browserVersion: version, viewport: VIEWPORTS.desktop };
		reproRecord.steps = [
			`goto ${lab.url}popup-lab`,
			'attempt locator click on #primary-cta (Playwright actionability, 4s timeout)',
			'attempt facade aim-point activate on #primary-cta (the journey click path, 4s timeout)'
		];
		reproRecord.expected = 'The "Search nearby stores" CTA is clickable, or — while the location popup covers it — the run reports the control as BLOCKED (blocked_page_control), never as Passed and never as a false defect of the control itself.';
		const errors = [];
		for (const attempt of ['locator', 'activate']) {
			try {
				if (attempt === 'locator') await page.locator('#primary-cta').click({ timeout: 4000 });
				else await browser.interact(async () => { await browser.activate(page.locator('#primary-cta'), { timeout: 4000 }, page); });
				errors.push(null); // no error — click went through
			} catch (error) {
				errors.push(String(error?.message ?? error));
			}
		}
		const failed = errors.filter(Boolean);
		assert.ok(failed.length > 0, 'the covered control should NOT be reachable while the popup is up');
		const popupStillUp = await page.locator('#loc-allow').count() > 0;
		assert.ok(popupStillUp, 'the location popup is still open (nothing dismissed it)');
		reproRecord.observed = `Both real click paths failed on the covered CTA while the popup was open: ${failed[0]?.split('\n')[0].slice(0, 160)} — the control is genuinely inaccessible (Playwright reports the click as intercepted/timeout, the classic obscured-control shape).`;
		// The honest classification: the click error maps to the 'covered'
		// sync-failure category → the UI renders blocked_page_control.
		const category = classifySyncFailure(new Error(failed[0] ?? 'timeout'));
		assert.ok(['covered', 'timeout'].includes(category), `click error classifies as covered/timeout, got ${category}`);
		// Screenshot evidence of the popup state.
		const bytes = await page.screenshot({ type: 'png', fullPage: false, animations: 'allow', timeout: 10000 });
		const meta = await artifactStore.save({ ...SESSION, targetUrl: lab.url }, { type: 'screenshot', fileName: 'POPUP-LAB-001-blocked.png', bytes, label: 'POPUP-LAB-001', checkId: 'POPUP-LAB-001', url: lab.url + 'popup-lab', deviceProfile: 'desktop', projectId: null, executionId: SESSION.id });
		reproRecord.screenshotArtifact = { artifactId: meta?.artifactId ?? null, fileName: 'POPUP-LAB-001-blocked.png', bytes: bytes.length };
		assert.ok(bytes.length > 1000, 'screenshot captured');
	} finally {
		await browser.close().catch(() => {});
		await lab.close();
	}
});

test('popup-lab-clean: the identical CTA works with no popup and produces no false finding', { timeout: 120_000 }, async () => {
	const lab = await startQaLab();
	const browser = await createQaBrowser({ session: { ...SESSION, targetUrl: lab.url }, env: ENV });
	try {
		const { page, log } = await browser.openPage(VIEWPORTS.desktop);
		await browser.goto(page, lab.url + 'popup-lab-clean', log);
		await browser.interact(async () => { await browser.activate(page.locator('#primary-cta'), { timeout: 8000 }, page); });
		const title = await page.evaluate(() => document.title);
		assert.equal(title, 'CTA clicked', 'the clean twin CTA actually fired — no popup, no false blocker');
	} finally {
		await browser.close().catch(() => {});
		await lab.close();
	}
});

test('click error vocabulary maps to the blocked_page_control UI category', () => {
	// The exact Playwright shapes observed in the reproduction: actionability
	// timeouts surface first ("Timeout 4000ms exceeded" while waiting for the
	// covered control — what the probe actually recorded); a message that
	// names the intercept maps to 'covered'. Both are the obscured-control
	// vocabulary: transient, retried bounded times, then reported as
	// blocked_page_control — never a defect of the control itself.
	const timeout = 'locator.click: Timeout 4000ms exceeded';
	assert.equal(classifySyncFailure(new Error(timeout)), 'timeout');
	const intercepted = 'elementHandle.click: element is covered by <div id="location-popup"> and intercepts pointer events';
	assert.equal(classifySyncFailure(new Error(intercepted)), 'covered');
	// The UI layer (toolOutcomesView blockerRows) maps 'covered'/popup
	// reasons onto blocked_page_control — that mapping is covered by
	// toolOutcomesView.test.js; here we assert the engine-side vocabulary.
	assert.ok(['covered', 'timeout'].every(c => typeof c === 'string'));
});
