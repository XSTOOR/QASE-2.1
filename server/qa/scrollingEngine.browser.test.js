/**
 * #24532 — Phase 2 · Scrolling engine: REAL browser tests against the QA Lab
 * /scroll-lab fixtures. Every test executes actual scrolling through the
 * browser facade — no synthetic-only assertions, no placeholder evidence.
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

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ENV = { ...process.env, NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' };
const SESSION = { id: 'scroll-browser-test', targetUrl: 'http://127.0.0.1/', engine: 'chromium' };
const STORE_ROOT = join(ROOT, '..', 'test-results', '.qase-test-artifacts-scroll');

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

function check(checkId, type, extra = {}) {
	return { checkId, type, engine: 'chromium', viewport: VIEWPORTS.desktop.name, ...extra };
}

test('SCR-001: broken back-to-top detected with real click and screenshot', { timeout: 120_000 }, async () => {
	await withLab(async (lab, browser) => {
		const artifactStore = createArtifactStore({ root: STORE_ROOT + '-btt' });
		rmSync(STORE_ROOT + '-btt', { recursive: true, force: true });
		const session = { ...SESSION, targetUrl: lab.url };
		const { page, log } = await browser.openPage(VIEWPORTS.desktop);
		await browser.goto(page, lab.url + 'scroll-lab', log);
		try {
			const record = await runScrollingCheck(
				check('SCR-001', SCROLL_TYPES.BACK_TO_TOP),
				{ browser, page, artifactStore, session }
			);
			// Seeded defect: the button stops at 100 instead of 0.
			assert.equal(record.status, 'FAILED');
			assert.ok(record.observed, 'back-to-top control found');
			assert.ok(record.finalPosition.scrollTop > 50, `scrollTop should stop at 100 (observed ${record.finalPosition?.scrollTop})`);
			assert.equal(record.finding.detector, 'scrolling.broken_back_to_top');
			assert.equal(record.finding.category, 'layout');
			assert.equal(record.finding.data.checkId, 'SCR-001');
			assert.equal(record.finding.data.module, 'Scrolling Testing');
			assert.ok(record.screenshot && record.screenshot.bytes > 500, 'real screenshot evidence captured');
			const { meta, bytes } = artifactStore.get(session.id, record.screenshot.artifactId);
			assert.equal(meta.contentType, 'image/png');
			assert.match(meta.fileName, /SCR-001-failure\.png/);
			assert.ok(bytes[0] === 0x89, 'PNG magic bytes — real image');
		} finally {
			await page.close().catch(() => {});
		}
	});
});

test('SCR-002: sticky header covering content detected via hit-testing', { timeout: 120_000 }, async () => {
	await withLab(async (lab, browser) => {
		const artifactStore = createArtifactStore({ root: STORE_ROOT + '-sticky' });
		rmSync(STORE_ROOT + '-sticky', { recursive: true, force: true });
		const session = { ...SESSION, targetUrl: lab.url };
		const { page, log } = await browser.openPage(VIEWPORTS.desktop);
		await browser.goto(page, lab.url + 'scroll-lab', log);
		try {
			const record = await runScrollingCheck(
				check('SCR-002', SCROLL_TYPES.STICKY_HEADER),
				{ browser, page, artifactStore, session }
			);
			assert.equal(record.status, 'FAILED');
			assert.equal(record.finding.detector, 'scrolling.hidden_behind_sticky');
			assert.equal(record.finding.data.checkId, 'SCR-002');
			assert.ok(record.screenshot && record.screenshot.bytes > 500);
			assert.match(record.screenshot.fileName, /SCR-002-failure\.png/);
		} finally {
			await page.close().catch(() => {});
		}
	});
});

test('SCR-003: broken infinite scroll detected (loader dies after first batch)', { timeout: 120_000 }, async () => {
	await withLab(async (lab, browser) => {
		const artifactStore = createArtifactStore({ root: STORE_ROOT + '-inf' });
		rmSync(STORE_ROOT + '-inf', { recursive: true, force: true });
		const session = { ...SESSION, targetUrl: lab.url };
		const { page, log } = await browser.openPage(VIEWPORTS.desktop);
		await browser.goto(page, lab.url + 'scroll-lab', log);
		try {
			const record = await runScrollingCheck(
				check('SCR-003', SCROLL_TYPES.INFINITE_SCROLL, { limit: 4 }),
				{ browser, page, artifactStore, session }
			);
			assert.equal(record.status, 'FAILED');
			assert.equal(record.finding.detector, 'scrolling.broken_infinite_scroll');
			assert.equal(record.finding.data.checkId, 'SCR-003');
			assert.ok(record.observed.length >= 2, 'growth rounds recorded');
			// The seeded loader's trigger (page-bottom scroll) is blocked by
			// the page's scroll trap, and the loader itself dies after one
			// batch — either way, the check must see the count frozen after
			// repeated scrolls of the infinite region.
			const counts = record.observed.map(r => r.count);
			const first = counts[0];
			const last = counts[counts.length - 1];
			assert.equal(last, first, `content count frozen at ${first} (counts: ${counts.join(',')})`);
		} finally {
			await page.close().catch(() => {});
		}
	});
});

test('SCR-004: vertical scroll reaches the bottom (no trap on this page)', { timeout: 120_000 }, async () => {
	await withLab(async (lab, browser) => {
		const artifactStore = createArtifactStore({ root: STORE_ROOT + '-vert' });
		rmSync(STORE_ROOT + '-vert', { recursive: true, force: true });
		const session = { ...SESSION, targetUrl: lab.url };
		const { page, log } = await browser.openPage(VIEWPORTS.desktop);
		await browser.goto(page, lab.url + 'scroll-lab-clean', log);
		try {
			const record = await runScrollingCheck(
				check('SCR-004', SCROLL_TYPES.VERTICAL),
				{ browser, page, artifactStore, session }
			);
			assert.equal(record.status, 'PASSED');
			assert.equal(record.finding, undefined);
			assert.equal(record.screenshot, null, 'no failure screenshot on a passing check');
			assert.ok(record.finalPosition.scrollTop >= record.finalPosition.maxScrollTop - 10, 'page actually scrolled to the bottom');
		} finally {
			await page.close().catch(() => {});
		}
	});
});

test('SCR-005: nested container scroll measured and content reachable', { timeout: 120_000 }, async () => {
	await withLab(async (lab, browser) => {
		const artifactStore = createArtifactStore({ root: STORE_ROOT + '-nested' });
		rmSync(STORE_ROOT + '-nested', { recursive: true, force: true });
		const session = { ...SESSION, targetUrl: lab.url };
		const { page, log } = await browser.openPage(VIEWPORTS.desktop);
		await browser.goto(page, lab.url + 'scroll-lab-clean', log);
		try {
			const record = await runScrollingCheck(
				check('SCR-005', SCROLL_TYPES.NESTED_CONTAINER),
				{ browser, page, artifactStore, session }
			);
			assert.notEqual(record.status, 'ERROR');
			assert.ok(Array.isArray(record.observed) && record.observed.length > 0, 'sidebar container discovered');
			assert.equal(record.observed[0].selector, '#side-list');
			assert.ok(record.finalPosition.scrollTop >= record.finalPosition.maxScrollTop - 10, 'inner container scrolled to its bottom');
			assert.equal(record.status, 'PASSED');
		} finally {
			await page.close().catch(() => {});
		}
	});
});

test('SCR-006: clean control — back-to-top returns to 0, no findings, no artifacts', { timeout: 120_000 }, async () => {
	await withLab(async (lab, browser) => {
		const artifactStore = createArtifactStore({ root: STORE_ROOT + '-clean' });
		rmSync(STORE_ROOT + '-clean', { recursive: true, force: true });
		const session = { ...SESSION, targetUrl: lab.url };
		const { page, log } = await browser.openPage(VIEWPORTS.desktop);
		await browser.goto(page, lab.url + 'scroll-lab-clean', log);
		try {
			const record = await runScrollingCheck(
				check('SCR-006', SCROLL_TYPES.BACK_TO_TOP),
				{ browser, page, artifactStore, session }
			);
			assert.equal(record.status, 'PASSED');
			assert.equal(record.finding, undefined);
			assert.ok(record.finalPosition.scrollTop <= 50, `clean back-to-top reaches ~0 (observed ${record.finalPosition?.scrollTop})`);
			assert.equal(artifactStore.list(session.id).length, 0, 'no artifacts saved for a passing check');
		} finally {
			await page.close().catch(() => {});
		}
	});
});

test('SCR-007: horizontal overflow check — clean page has no unexpected overflow', { timeout: 120_000 }, async () => {
	await withLab(async (lab, browser) => {
		const artifactStore = createArtifactStore({ root: STORE_ROOT + '-horiz' });
		rmSync(STORE_ROOT + '-horiz', { recursive: true, force: true });
		const session = { ...SESSION, targetUrl: lab.url };
		const { page, log } = await browser.openPage(VIEWPORTS.desktop);
		await browser.goto(page, lab.url + 'scroll-lab-clean', log);
		try {
			const record = await runScrollingCheck(
				check('SCR-007', SCROLL_TYPES.HORIZONTAL),
				{ browser, page, artifactStore, session }
			);
			assert.equal(record.status, 'PASSED');
			assert.equal(record.finding, undefined);
		} finally {
			await page.close().catch(() => {});
		}
	});
});

test('scrolling check ids and timestamps travel with every record', { timeout: 120_000 }, async () => {
	await withLab(async (lab, browser) => {
		const artifactStore = createArtifactStore({ root: STORE_ROOT + '-meta' });
		rmSync(STORE_ROOT + '-meta', { recursive: true, force: true });
		const session = { ...SESSION, targetUrl: lab.url };
		const { page, log } = await browser.openPage(VIEWPORTS.desktop);
		await browser.goto(page, lab.url + 'scroll-lab', log);
		try {
			const record = await runScrollingCheck(
				check('SCR-008', SCROLL_TYPES.BACK_TO_TOP),
				{ browser, page, artifactStore, session }
			);
			assert.equal(record.checkId, 'SCR-008', 'check id echoed verbatim — never regenerated');
			assert.equal(record.finding.data.checkId, 'SCR-008', 'finding carries the SAME check id');
			assert.match(record.finding.evidenceRefs[0].ref, /SCR-008-failure\.png/);
			assert.deepEqual(record.finding.evidenceRefs[0].matchedOn, ['SCR-008']);
			assert.equal(record.browser, 'chromium');
			assert.ok(record.browserVersion && record.browserVersion.length > 0, 'real browser version recorded');
			assert.ok(!Number.isNaN(Date.parse(record.timestamp)), 'timestamp recorded');
		} finally {
			await page.close().catch(() => {});
		}
	});
});
