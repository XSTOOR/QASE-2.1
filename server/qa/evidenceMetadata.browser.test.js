/**
 * #24591 — Phase 3 · Evidence metadata extension: REAL browser tests proving
 * navigation and scrolling failure screenshots now carry full provenance in
 * their artifact sidecars (checkId, url, deviceProfile, scrollPosition) —
 * captured through the real store against the QA Lab fixtures.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createQaBrowser, VIEWPORTS } from './browser.js';
import { startQaLab } from './fixtureSite.js';
import { createArtifactStore } from '../artifactStore.js';
import { runScrollingCheck, SCROLL_TYPES } from './scrollingEngine.js';
import { runNavigationCheck } from './navigationEngine.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ENV = { ...process.env, NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' };
const SESSION = { id: 'evidence-meta-browser-test', targetUrl: 'http://127.0.0.1/', engine: 'chromium', projectId: '3542' };
const STORE_ROOT = join(ROOT, '..', 'test-results', '.qase-test-artifacts-evidence');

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

test('NAV failure screenshot sidecar carries checkId, url, deviceProfile, projectId', { timeout: 120_000 }, async () => {
	await withLab(async (lab, browser) => {
		const artifactStore = createArtifactStore({ root: STORE_ROOT + '-nav' });
		rmSync(STORE_ROOT + '-nav', { recursive: true, force: true });
		const session = { ...SESSION, targetUrl: lab.url };
		const { page, log } = await browser.openPage(VIEWPORTS.desktop);
		await browser.goto(page, lab.url + 'navlab', log);
		try {
			const record = await runNavigationCheck(
				{ checkId: 'NAV-901', label: 'Contact', expectedDestination: '/navlab-contact', engine: 'chromium', viewport: VIEWPORTS.desktop.name },
				{ browser, page, artifactStore, session }
			);
			assert.equal(record.status, 'FAILED', 'seeded fixture fails');
			assert.ok(record.screenshot?.artifactId, 'screenshot captured');
			const { meta, bytes } = artifactStore.get(session.id, record.screenshot.artifactId);
			assert.equal(meta.checkId, 'NAV-901');
			assert.equal(meta.deviceProfile, VIEWPORTS.desktop.name);
			assert.equal(meta.projectId, '3542');
			assert.equal(meta.executionId, session.id);
			// The url records where the click ACTUALLY landed — the seeded
			// wrong-destination fixture: navlab Contact → /about.
			assert.ok(meta.url?.endsWith('/about'), `sidecar url identifies the landing page, got ${meta.url}`);
			assert.equal(meta.contentType, 'image/png');
			assert.ok(bytes[0] === 0x89, 'real PNG');
		} finally {
			await page.close().catch(() => {});
		}
	});
});

test('SCR failure screenshot sidecar carries checkId, url, deviceProfile and scrollPosition', { timeout: 120_000 }, async () => {
	await withLab(async (lab, browser) => {
		const artifactStore = createArtifactStore({ root: STORE_ROOT + '-scr' });
		rmSync(STORE_ROOT + '-scr', { recursive: true, force: true });
		const session = { ...SESSION, targetUrl: lab.url };
		const { page, log } = await browser.openPage(VIEWPORTS.desktop);
		await browser.goto(page, lab.url + 'scroll-lab', log);
		try {
			const record = await runScrollingCheck(
				{ checkId: 'SCR-901', type: SCROLL_TYPES.BACK_TO_TOP, engine: 'chromium', viewport: VIEWPORTS.desktop.name },
				{ browser, page, artifactStore, session }
			);
			assert.equal(record.status, 'FAILED', 'broken back-to-top fails');
			assert.ok(record.screenshot?.artifactId, 'screenshot captured');
			const { meta, bytes } = artifactStore.get(session.id, record.screenshot.artifactId);
			assert.equal(meta.checkId, 'SCR-901');
			assert.equal(meta.deviceProfile, VIEWPORTS.desktop.name);
			assert.equal(meta.projectId, '3542');
			assert.ok(meta.url?.includes('/scroll-lab'), `sidecar url, got ${meta.url}`);
			// The scroll geometry at failure is the defect itself (stops at 100).
			assert.ok(meta.scrollPosition && typeof meta.scrollPosition === 'object', 'scrollPosition present');
			assert.ok(Number.isFinite(meta.scrollPosition.scrollTop), `scrollTop recorded: ${meta.scrollPosition?.scrollTop}`);
			assert.equal(meta.contentType, 'image/png');
			assert.ok(bytes[0] === 0x89, 'real PNG');
		} finally {
			await page.close().catch(() => {});
		}
	});
});
