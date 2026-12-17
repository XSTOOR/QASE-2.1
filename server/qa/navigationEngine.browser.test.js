/**
 * Navigation Testing Engine — real-browser destination validation
 * (#24508, #24509).
 *
 * Runs the REAL engine path (createQaBrowser → openPage → goto →
 * runNavigationCheck) against the seeded-defect QA Lab:
 *
 *   /navlab        → Contact link wired to /about (real wrong navigation)
 *   /navlab-clean  → control: Contact link wired to /navlab-contact
 *
 * Proves, with a real Chromium run:
 *   - the click is executed through the browser facade (real navigation);
 *   - expected /contact vs actual /about mismatch is DETECTED (FAILED);
 *   - the observed heading "About us" is extracted from the landing DOM;
 *   - a REAL PNG screenshot artifact named NAV-001-failure.png exists with
 *     non-zero bytes (no placeholder, no mock);
 *   - the finding carries the same Check ID end to end;
 *   - the control link produces NO finding;
 *   - the same check twice in one run yields ONE finding (dedupe).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createQaBrowser, VIEWPORTS } from './browser.js';
import { startQaLab } from './fixtureSite.js';
import { runNavigationCheck } from './navigationEngine.js';
import { createArtifactStore } from '../artifactStore.js';
import { mergeCandidates } from './findings.js';
import { fileURLToPath } from 'node:url';
import { rmSync } from 'node:fs';
import { join, dirname } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ENV = { ...process.env, NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' };

const SESSION = { id: 'nav-browser-test', targetUrl: 'http://127.0.0.1/', engine: 'chromium' };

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

test('NAV-001: real browser click lands on the wrong destination and is detected with real screenshot evidence', { timeout: 120_000 }, async () => {
	const storeRoot = join(ROOT, '.qase-test-artifacts-nav');
	rmSync(storeRoot, { recursive: true, force: true });
	const artifactStore = createArtifactStore({ root: storeRoot });
	await withLab(async (lab, browser) => {
		const { page, log } = await browser.openPage(VIEWPORTS.desktop);
		try {
			await browser.goto(page, lab.url + 'navlab', log);

			const record = await runNavigationCheck(
				{ checkId: 'NAV-001', label: 'Contact', expectedDestination: '/contact', expectedHeading: null, engine: 'chromium', viewport: 'desktop' },
				{ browser, page, artifactStore, session: SESSION }
			);

			// The navigation was REAL: the page actually moved to /about.
			assert.ok(page.url().endsWith('/about'), `page actually navigated somewhere unexpected: ${page.url()}`);

			// Destination mismatch detected, marked FAILED.
			assert.equal(record.checkId, 'NAV-001');
			assert.equal(record.status, 'FAILED');
			assert.equal(record.outcome, 'destination_mismatch');
			assert.ok(record.actual.endsWith('/about'), `actual destination recorded: ${record.actual}`);
			assert.ok(record.expected.endsWith('/contact') || record.expected === '/contact');

			// Heading extracted from the landing DOM.
			assert.equal(record.observedHeading, 'About us');

			// Structured finding through the candidate pipeline.
			assert.ok(record.finding, 'a finding was generated');
			assert.equal(record.finding.detector, 'navigation.destination_mismatch');
			assert.equal(record.finding.category, 'navigation');
			assert.equal(record.finding.severity, 'high');
			assert.equal(record.finding.data.checkId, 'NAV-001');
			assert.equal(record.finding.data.observedHeading, 'About us');
			assert.match(record.finding.actual, /\/about/);
			assert.match(record.finding.actual, /About us/);

			// REAL screenshot evidence: named for the Check ID, non-zero bytes, PNG.
			assert.ok(record.screenshot, 'screenshot captured');
			assert.equal(record.screenshot.fileName, 'NAV-001-failure.png');
			assert.ok(record.screenshot.bytes > 1000, `real screenshot bytes: ${record.screenshot.bytes}`);
			const { meta, bytes } = artifactStore.get(SESSION.id, record.screenshot.artifactId);
			assert.equal(meta.fileName.includes('NAV-001-failure.png'), true, `artifact file name: ${meta.fileName}`);
			assert.equal(meta.contentType, 'image/png');
			assert.ok(bytes.length > 1000, `stored bytes: ${bytes.length}`);
			assert.equal(bytes[0], 0x89); // PNG magic — real image, not text/placeholder
			assert.equal(record.finding.evidenceRefs?.[0]?.ref, 'NAV-001-failure.png');
			assert.equal(record.finding.data.evidenceRefs[0].id, record.screenshot.artifactId);
		} finally {
			await page.close().catch(() => {});
		}
	});
	rmSync(storeRoot, { recursive: true, force: true });
});

test('NAV-002: correct link produces a PASSED record and NO finding, no failure screenshot', { timeout: 120_000 }, async () => {
	const storeRoot = join(ROOT, '.qase-test-artifacts-nav');
	rmSync(storeRoot, { recursive: true, force: true });
	const artifactStore = createArtifactStore({ root: storeRoot });
	await withLab(async (lab, browser) => {
		const { page, log } = await browser.openPage(VIEWPORTS.desktop);
		try {
			await browser.goto(page, lab.url + 'navlab-clean', log);
			const record = await runNavigationCheck(
				{ checkId: 'NAV-002', label: 'Contact', expectedDestination: '/navlab-contact', engine: 'chromium', viewport: 'desktop' },
				{ browser, page, artifactStore, session: SESSION }
			);
			assert.equal(record.status, 'PASSED');
			assert.equal(record.outcome, 'match');
			assert.equal(record.observedHeading, 'Contact us');
			assert.equal(record.finding, undefined);
			assert.equal(record.screenshot, undefined, 'no failure screenshot on a passing check');
			assert.equal(artifactStore.list(SESSION.id).length, 0, 'no artifacts saved');
		} finally {
			await page.close().catch(() => {});
		}
	});
	rmSync(storeRoot, { recursive: true, force: true });
});

test('same check executed twice in one run collapses to ONE finding (no duplicate finding)', async () => {
	const finding = {
		detector: 'navigation.destination_mismatch',
		category: 'navigation',
		severity: 'high',
		title: '"Contact" link navigates to the wrong destination (/about instead of /contact)',
		url: 'https://lab.test/navlab',
		selector: 'header > a:nth-of-type(3)',
		engine: 'chromium',
		expected: '/contact',
		actual: 'The application navigated to /about instead of the expected /contact destination.',
		data: { checkId: 'NAV-001', failureType: 'Incorrect Navigation / Destination Mismatch' }
	};
	const first = { ...finding, id: 'f1', fingerprint: undefined };
	const { candidate } = await import('./findings.js');
	const c1 = candidate(first);
	const c2 = candidate({ ...finding, id: 'f2' });
	const merged = mergeCandidates([c1, c2]);
	const navFindings = merged.filter(item => item.data?.checkId === 'NAV-001');
	assert.equal(navFindings.length, 1, 'one finding for NAV-001 after merge');
	assert.equal(navFindings[0].occurrences, 2, 'the second execution is recorded as an occurrence, not a new finding');
});
