'use strict';
/**
 * Phase 06 §6.5 browser tests — sticky/fixed obstruction probe on real
 * Chromium. Verifies: the live probe scrolls, hit-tests under sticky
 * bands and reports honest records; the fixture's obstructed button is
 * flagged while a clean sticky nav produces no findings; scroll position
 * is restored after the probe.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { startLayoutFixtureServer } from './fixtures.js';
import { detectStickyObstruction, probeStickyObstruction } from './sticky.js';

const RUN_BROWSER = process.env.QASE_RUN_BROWSER_TESTS === '1' && process.env.NODE_ENV === 'test';
const PORT = Number(process.env.QASE_LAYOUT_FIXTURE_PORT ?? 3318);

async function withPage(path, fn) {
	const { chromium } = await import('playwright');
	const browser = await chromium.launch();
	const page = await browser.newPage();
	try {
		await page.goto(`http://127.0.0.1:${PORT}${path}`, { waitUntil: 'domcontentloaded' });
		await page.waitForTimeout(150);
		return await fn(page);
	} finally {
		await browser.close();
	}
}

test('browser: obstructed button under sticky nav is flagged as Verified', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startLayoutFixtureServer();
	try {
		await withPage('/m/sticky-obstruction', async page => {
			const { probe, findings } = await detectStickyObstruction(page, { scrollOffsets: [0, 200] });
			assert.equal(probe.ok, true, `probe failed: ${probe.reason}`);
			const sticky = findings.filter(f => f.rule === 'sticky-obstruction');
			assert.ok(sticky.length >= 1, `at least one obstruction: ${JSON.stringify(findings.map(f => f.key))}`);
			const victim = sticky.find(f => f.key.includes('#victim'));
			assert.ok(victim, `the victim is flagged: ${sticky.map(f => f.key).join(', ')}`);
			assert.equal(victim.class, 'Verified Layout Defect');
			assert.match(victim.actual, /sits under the sticky element nav/);
			// The nav's own buttons are not flagged (they are IN the band).
			assert.ok(!sticky.some(f => f.key.includes('#nav-a') || f.key.includes('#nav-b')), 'nav buttons are part of the band, never flagged');
		});
	} finally {
		await server.close();
	}
});

test('browser: clean sticky nav produces ZERO obstruction findings', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startLayoutFixtureServer();
	try {
		await withPage('/m/sticky-clean', async page => {
			const { probe, findings } = await detectStickyObstruction(page, { scrollOffsets: [0, 300] });
			assert.equal(probe.ok, true);
			assert.deepEqual(findings, [], `clean page: ${JSON.stringify(findings.map(f => f.key))}`);
		});
	} finally {
		await server.close();
	}
});

test('browser: probe restores the original scroll position after probing', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startLayoutFixtureServer();
	try {
		await withPage('/m/sticky-clean', async page => {
			await page.evaluate('window.scrollTo(0, 600)');
			const before = await page.evaluate('window.scrollY');
			const probe = await probeStickyObstruction(page, { scrollOffsets: [0, 300] });
			assert.equal(probe.ok, true);
			const after = await page.evaluate('window.scrollY');
			assert.equal(after, before, `scroll restored: before ${before}, after ${after}`);
		});
	} finally {
		await server.close();
	}
});

test('browser: honest failure on a closed page — reason reported, no findings', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const { chromium } = await import('playwright');
	const browser = await chromium.launch();
	const dead = await browser.newPage();
	await dead.goto('about:blank');
	await dead.close();
	const { probe, findings } = await detectStickyObstruction(dead, { scrollOffsets: [0] });
	assert.equal(probe.ok, false);
	assert.ok(probe.reason);
	assert.deepEqual(findings, []);
	await browser.close();
});
