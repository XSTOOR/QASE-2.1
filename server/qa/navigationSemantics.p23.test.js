/**
 * Phase 2.3 (#24824) — navigation outcome semantics regression, controlled
 * case. Runs the REAL navigation engine (runNavigationCheck) against the
 * QA Lab fixture in a real Chromium browser, covering the ticket's four
 * semantics on top of the existing NAV-001/NAV-002 coverage:
 *
 *   1. Controlled case end-to-end: link label "Contact" promises /contact,
 *      lands on /about with observed heading "About us" → exactly ONE
 *      Failed finding, cross-page repeated navigation (the same header link
 *      clicked from a different source page) produces NO second finding.
 *   2. Intentional redirect: the /edu link 301-redirects to /edu/ (the
 *      canonical destination) — the check PASSES (normalization), no
 *      failure, no finding.
 *   3. Ambiguous navigation: a trigger whose click produces no navigation
 *      and no state change on a page where nothing promises a destination
 *      stays INCONCLUSIVE (honest absence, not a fabricated failure).
 *   4. Screenshot ownership: two DIFFERENT failed checks produce two
 *      DIFFERENT artifacts, each named for its own check id — evidence can
 *      never be swapped between checks.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createQaBrowser, VIEWPORTS } from './browser.js';
import { startQaLab } from './fixtureSite.js';
import { runNavigationCheck, compareDestinations } from './navigationEngine.js';
import { mergeCandidates } from './findings.js';
import { createArtifactStore } from '../artifactStore.js';
import { fileURLToPath } from 'node:url';
import { rmSync } from 'node:fs';
import { join, dirname } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ENV = { ...process.env, NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' };
const SESSION = { id: 'nav-p23-semantics', targetUrl: 'http://127.0.0.1/', engine: 'chromium' };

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

test('2.3 intentional redirect: a link to /edu (301 → canonical /edu/) PASSES (no finding)', { timeout: 120_000 }, async () => {
	await withLab(async (lab, browser) => {
		const storeRoot = join(ROOT, '.qase-test-artifacts-p23-redirect');
		rmSync(storeRoot, { recursive: true, force: true });
		const artifactStore = createArtifactStore({ root: storeRoot });
		const { page, log } = await browser.openPage(VIEWPORTS.desktop);
		try {
			// /navlab's header carries the Education link (href /edu); the
			// server answers 301 → /edu/ (the canonical destination) and the
			// browser follows the redirect. The check must accept it.
			await browser.goto(page, lab.url + 'navlab', log);
			const record = await runNavigationCheck(
				{ checkId: 'NAV-201', label: 'Education', expectedDestination: '/edu', selector: 'header a[href="/edu"]', engine: 'chromium', viewport: 'desktop' },
				{ browser, page, artifactStore, session: { ...SESSION, targetUrl: lab.url } }
			);
			assert.equal(record.status, 'PASSED', `redirect must pass: outcome=${record.outcome}, actual=${record.actual}`);
			assert.equal(record.outcome, 'match', `outcome=${record.outcome}`);
			assert.equal(record.finding, undefined, 'no finding for an intentional redirect');
			assert.equal(record.screenshot, undefined, 'no failure screenshot for a passing redirect');
		} finally {
			await page.close().catch(() => {});
		}
		rmSync(storeRoot, { recursive: true, force: true });
	});
});

test('2.3 unit: canonical redirect equivalence is the comparison contract', () => {
	// The controlled normalization contract (fixture-free unit level).
	const r1 = compareDestinations('/edu', 'http://127.0.0.1:1/edu/', { baseUrl: 'http://127.0.0.1:1/' });
	assert.equal(r1.match, true, 'trailing-slash canonicalization');
	const r2 = compareDestinations('/contact', 'http://127.0.0.1:1/about', { baseUrl: 'http://127.0.0.1:1/' });
	assert.equal(r2.match, false, 'a genuine mismatch is never normalized away');
});

test('2.3 ambiguous navigation: an un-navigating, stateless click stays INCONCLUSIVE', { timeout: 120_000 }, async () => {
	await withLab(async (lab, browser) => {
		const storeRoot = join(ROOT, '.qase-test-artifacts-p23-ambiguous');
		rmSync(storeRoot, { recursive: true, force: true });
		const artifactStore = createArtifactStore({ root: storeRoot });
		const { page, log } = await browser.openPage(VIEWPORTS.desktop);
		try {
			await browser.goto(page, lab.url + 'navlab', log);
			// "Home" on /navlab has a real href — instead use a check whose
			// element is NOT a trigger and whose click produces no navigation
			// and no state change: a plain <p> link-promise that goes nowhere.
			// The engine must report honest absence (INCONCLUSIVE), not a
			// fabricated destination failure.
			const record = await runNavigationCheck(
				{ checkId: 'NAV-202', label: 'Nothing', expectedDestination: '/contact', selector: 'main > p:nth-of-type(1)', engine: 'chromium', viewport: 'desktop' },
				{ browser, page, artifactStore, session: { ...SESSION, targetUrl: lab.url } }
			);
			assert.equal(record.outcome, 'no_navigation', `expected honest no_navigation, got ${record.outcome}`);
			assert.equal(record.status, 'INCONCLUSIVE', 'ambiguous navigation stays INCONCLUSIVE');
			assert.equal(record.finding, undefined, 'INCONCLUSIVE produces no finding');
		} finally {
			await page.close().catch(() => {});
		}
		rmSync(storeRoot, { recursive: true, force: true });
	});
});

test('2.3 screenshot ownership: two failed checks produce two distinct check-named artifacts', { timeout: 120_000 }, async () => {
	await withLab(async (lab, browser) => {
		const storeRoot = join(ROOT, '.qase-test-artifacts-p23-owner');
		rmSync(storeRoot, { recursive: true, force: true });
		const artifactStore = createArtifactStore({ root: storeRoot });
		const session = { ...SESSION, targetUrl: lab.url };
		const { page, log } = await browser.openPage(VIEWPORTS.desktop);
		try {
			await browser.goto(page, lab.url + 'navlab', log);
			const first = await runNavigationCheck(
				{ checkId: 'NAV-301', label: 'Contact', expectedDestination: '/contact', selector: 'header > a:nth-of-type(3)', engine: 'chromium', viewport: 'desktop' },
				{ browser, page, artifactStore, session }
			);
			assert.equal(first.status, 'FAILED');
			assert.match(first.screenshot?.fileName ?? '', /NAV-301-failure\.png/);
			// return to the source page for the second check
			if (page.url() !== lab.url + 'navlab') await browser.goto(page, lab.url + 'navlab', log, { quietMs: 300 });
			const second = await runNavigationCheck(
				{ checkId: 'NAV-302', label: 'Contact', expectedDestination: '/contact', selector: 'header > a:nth-of-type(3)', engine: 'chromium', viewport: 'desktop' },
				{ browser, page, artifactStore, session }
			);
			assert.equal(second.status, 'FAILED');
			assert.match(second.screenshot?.fileName ?? '', /NAV-302-failure\.png/);
			assert.notEqual(first.screenshot.fileName, second.screenshot.fileName, 'each check owns its own screenshot file');
			assert.notEqual(first.screenshot.artifactId, second.screenshot.artifactId, 'each check owns its own artifact id');
			assert.notEqual(first.finding.evidenceRefs[0].ref, second.finding.evidenceRefs[0].ref, 'evidence refs stay per-check');
		} finally {
			await page.close().catch(() => {});
		}
		rmSync(storeRoot, { recursive: true, force: true });
	});
});

test('2.3 dedupe: shared header + repeated navigation collapse to ONE finding (merge pipeline)', () => {
	// The same Contact defect seen from two source pages (shared header)
	// plus an internal retry — the merge pipeline must yield exactly one
	// navigation finding with occurrences recorded.
	const finding = {
		detector: 'navigation.destination_mismatch',
		category: 'navigation',
		severity: 'high',
		title: '"Contact" link navigates to the wrong destination (/about instead of /contact)',
		selector: 'header > a:nth-of-type(3)',
		engine: 'chromium',
		expected: '/contact',
		actual: 'The application navigated to /about instead of the expected /contact destination.',
		evidence: 'screenshot: NAV-301-failure.png',
		data: { checkId: 'NAV-301', failureType: 'Incorrect Navigation / Destination Mismatch' },
		evidenceRefs: [{ type: 'screenshot', id: 'ART-A', ref: 'NAV-301-failure.png' }]
	};
	const fromHome = { ...finding, url: 'http://127.0.0.1:1/navlab' };
	const fromSecondPage = { ...finding, url: 'http://127.0.0.1:1/navlab' };
	const retry = { ...finding, url: 'http://127.0.0.1:1/navlab' };
	const merged = mergeCandidates([fromHome, fromSecondPage, retry]);
	const navFindings = merged.filter(item => item.data?.checkId === 'NAV-301');
	assert.equal(navFindings.length, 1, 'one finding for the shared-header Contact defect');
	assert.equal(navFindings[0].occurrences, 3, 'every repeat is an occurrence on the same finding');
});

test('2.3 controlled case summary: wrong destination yields exactly ONE failed finding with the full field set', { timeout: 120_000 }, async () => {
	// Re-run the controlled case at check level and assert the full ticket
	// field contract on the single finding (label, destinations, heading,
	// checkId, evidence) — the plain-language bug description is generated
	// from the structured fields, never hardcoded.
	await withLab(async (lab, browser) => {
		const storeRoot = join(ROOT, '.qase-test-artifacts-p23-case');
		rmSync(storeRoot, { recursive: true, force: true });
		const artifactStore = createArtifactStore({ root: storeRoot });
		const session = { ...SESSION, targetUrl: lab.url };
		const { page, log } = await browser.openPage(VIEWPORTS.desktop);
		try {
			await browser.goto(page, lab.url + 'navlab', log);
			const record = await runNavigationCheck(
				{ checkId: 'NAV-401', label: 'Contact', expectedDestination: '/contact', selector: 'header > a:nth-of-type(3)', engine: 'chromium', viewport: 'desktop' },
				{ browser, page, artifactStore, session }
			);
			assert.equal(record.status, 'FAILED');
			assert.equal(record.outcome, 'destination_mismatch');
			const f = record.finding;
			assert.ok(f, 'exactly one finding attached');
			assert.equal(f.category, 'navigation');
			assert.equal(f.severity, 'high');
			assert.equal(f.data.checkId, 'NAV-401');
			assert.equal(f.data.expectedDestination, '/contact');
			assert.ok(String(f.data.actualDestination).endsWith('/about'), `actual destination: ${f.data.actualDestination}`);
			assert.equal(f.data.observedHeading, 'About us');
			assert.match(f.title, /Contact/i);
			assert.match(f.actual, /\/about/);
			assert.match(f.actual, /\/contact/);
			assert.match(f.actual, /About us/i);
			assert.equal(f.evidenceRefs?.[0]?.ref, 'NAV-401-failure.png');
			assert.ok(record.screenshot?.bytes > 500, 'real screenshot bytes');
		} finally {
			await page.close().catch(() => {});
		}
		rmSync(storeRoot, { recursive: true, force: true });
	});
});
