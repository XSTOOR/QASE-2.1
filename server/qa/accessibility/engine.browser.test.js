/**
 * Engine integration tests (Phase 6, Ticket 7): the full 12-step pipeline
 * against real Chromium on local fixture pages. Requires
 * QASE_RUN_BROWSER_TESTS=1 (same gate as the other browser suites).
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { chromium } from 'playwright';
import { createAccessibilityEngine } from './engine.js';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = 'file://' + path.join(DIR, 'fixtures', 'a11y-fixture.html');

const hasBrowser = process.env.QASE_RUN_BROWSER_TESTS === '1';

test('engine: full pipeline on the a11y fixture — statuses, findings, report, security', { skip: !hasBrowser, timeout: 120000 }, async () => {
	const browser = await chromium.launch();
	const page = await browser.newPage();
	try {
		await page.goto(FIXTURE + '#engine');

		const persisted = [];
		const engine = createAccessibilityEngine({
			projectId: 'p-test', runId: 'r-test',
			env: { QASE_A11Y_AXE: 'true' },
			persistScan: async scan => persisted.push(scan)
		});
		const scan = await engine.scan(page, { url: FIXTURE + '#engine', stepId: 's1' });

		// --- honest statuses ---
		assert.ok(['completed', 'partially-completed'].includes(scan.status), `scan status was ${scan.status}`);
		assert.equal(typeof scan.scanId, 'string');
		assert.ok(scan.durationMs >= 0);

		// --- findings flow through the pipeline with classification ---
		assert.ok(scan.findings.length > 0, 'fixture has known defects — findings expected');
		for (const finding of scan.findings) {
			assert.ok(['verified_violation', 'potential_violation', 'best_practice', 'informational', 'inconclusive'].includes(finding.classification));
			assert.ok(['critical', 'high', 'medium', 'low'].includes(finding.severity));
			assert.ok(Array.isArray(finding.wcag));
			assert.ok(finding.evidence === undefined || !/password|hunter2|secret-token/i.test(String(finding.evidence)), 'no password/secret leakage');
		}

		// --- known fixture defects are found ---
		const rules = new Set(scan.findings.map(f => f.rule));
		assert.ok(rules.has('images.alt_missing') || rules.has('axe.image-alt'), `img without alt — got ${[...rules].join(',')}`);
		assert.ok(rules.has('forms.field_unlabeled') || rules.has('axe.label'), 'unlabeled input');

		// --- WCAG mapped: at least one finding cites a real SC ---
		const withWcag = scan.findings.filter(f => f.wcag?.length);
		assert.ok(withWcag.length > 0, 'some findings must carry WCAG criteria');
		for (const c of withWcag.flatMap(f => f.wcag)) {
			assert.match(c.sc, /^[1-4]\.[1-9]\.\d+$/, `plausible SC ${c.sc}`);
		}

		// --- candidates shaped for the QA workflow ---
		assert.equal(scan.candidates.length, scan.findings.length);
		for (const candidate of scan.candidates) {
			assert.equal(candidate.source, 'a11y');
			assert.equal(candidate.category, 'accessibility');
			assert.ok(candidate.detector.startsWith('a11y.'));
		}

		// --- report: §4 fields ---
		const report = scan.report;
		assert.ok(report.scanId && report.timestamp && report.durationMs !== undefined);
		assert.equal(report.counts.findings, scan.findings.length);
		assert.equal(Object.values(report.violations.byClassification).reduce((a, b) => a + b, 0), scan.findings.length);
		assert.equal(Object.values(report.violations.bySeverity).reduce((a, b) => a + b, 0), scan.findings.length);
		assert.ok(report.wcagCriteria.length >= 1);
		assert.ok(report.detectionSources.some(s => s.count > 0));
		assert.match(report.disclaimer, /NOT a certification/);
		assert.equal(report.status, scan.status);

		// --- evidence strings recorded, no leaks ---
		assert.ok(scan.evidence.length > 0);

		// --- persistScan received the scan ---
		assert.equal(persisted.length, 1);
		assert.equal(persisted[0].scanId, scan.scanId);
	} finally {
		await browser.close();
	}
});

test('engine: second scan of an unchanged page is skipped with a recorded reason', { skip: !hasBrowser, timeout: 120000 }, async () => {
	const browser = await chromium.launch();
	const page = await browser.newPage();
	try {
		await page.goto(FIXTURE + '#rescan');
		const engine = createAccessibilityEngine({ projectId: 'p-test', runId: 'r-rescan', env: {} });
		const first = await engine.scan(page, { url: FIXTURE + '#rescan', stepId: 's1' });
		assert.notEqual(first.status, 'skipped');
		const second = await engine.scan(page, { url: FIXTURE + '#rescan', stepId: 's2' });
		assert.equal(second.status, 'skipped');
		assert.equal(second.reason, 'unchanged-page');
		assert.deepEqual(second.findings, []);
		// step boundary forces a rescan even when unchanged
		const third = await engine.scan(page, { url: FIXTURE + '#rescan', stepId: 's3', stepBoundary: true });
		assert.notEqual(third.status, 'skipped');
	} finally {
		await browser.close();
	}
});

test('engine: axe failure (injection failure) degrades honestly to partially-completed', { skip: !hasBrowser, timeout: 60000 }, async () => {
	const browser = await chromium.launch();
	const page = await browser.newPage();
	try {
		await page.goto(FIXTURE);
		// Sabotage addScriptTag AFTER navigation so settle/tree still work.
		const original = page.addScriptTag.bind(page);
		page.addScriptTag = async () => { throw new Error('injection blocked (test)'); };
		const engine = createAccessibilityEngine({ projectId: 'p-test', runId: 'r-fail', env: {} });
		const scan = await engine.scan(page, { url: FIXTURE + '#axe-fail', stepId: 's1' });
		page.addScriptTag = original;
		assert.equal(scan.status, 'partially-completed', `expected honest partial, got ${scan.status}`);
		assert.ok(String(scan.reason).includes('axe'), `reason mentions axe: ${scan.reason}`);
		// keyboard/focus/static checks still ran — not everything is lost
		assert.ok(scan.tested > 0, 'partial results retained');
	} finally {
		await browser.close();
	}
});

test('engine: keyboard disabled via env — checks skipped with recorded reasons', { skip: !hasBrowser, timeout: 60000 }, async () => {
	const browser = await chromium.launch();
	const page = await browser.newPage();
	try {
		await page.goto(FIXTURE);
		const engine = createAccessibilityEngine({ projectId: 'p-test', runId: 'r-nokb', env: { QASE_A11Y_KEYBOARD: 'false' } });
		const scan = await engine.scan(page, { url: FIXTURE + '#nokb', stepId: 's1' });
		assert.equal(scan.checks.keyboard.status, 'skipped');
		assert.equal(scan.checks.focus.status, 'skipped');
		assert.ok(scan.checks.keyboard.issues[0].reason.includes('disabled'));
	} finally {
		await browser.close();
	}
});

test('engine: failed/degraded scans still persist their audit record (only skipped scans persist nothing)', { skip: !hasBrowser, timeout: 60000 }, async () => {
	const browser = await chromium.launch();
	try {
		const persisted = [];
		const engine = createAccessibilityEngine({
			projectId: 'p-test', runId: 'r-failpersist', env: {},
			persistScan: async scan => persisted.push(scan)
		});
		// A closed page degrades every step honestly — the performed scan
		// (whatever its aggregate status) must persist exactly one record.
		const page = await browser.newPage();
		await page.goto(FIXTURE);
		await page.close();
		const scan = await engine.scan(page, { url: FIXTURE + '#failpersist', stepId: 's1' });
		assert.ok(['failed', 'partially-completed'].includes(scan.status), `degraded scan status: ${scan.status}`);
		assert.notEqual(scan.status, 'completed', 'a degraded scan is never completed');
		assert.equal(persisted.length, 1, 'performed scan persisted exactly one audit record');
		assert.equal(persisted[0].status, scan.status, 'persisted record status matches');
		assert.ok(persisted[0].report.scanId, 'persisted record carries the audit report');
	} finally {
		await browser.close();
	}
});

test('engine: an aria-label change between scans defeats the unchanged-page skip (signature is aria-sensitive)', { skip: !hasBrowser, timeout: 120000 }, async () => {
	const browser = await chromium.launch();
	const page = await browser.newPage();
	try {
		await page.goto(FIXTURE + '#aria-sig');
		const engine = createAccessibilityEngine({ projectId: 'p-test', runId: 'r-ariasig', env: {} });
		const first = await engine.scan(page, { url: FIXTURE + '#aria-sig', stepId: 's1' });
		assert.notEqual(first.status, 'skipped');
		const second = await engine.scan(page, { url: FIXTURE + '#aria-sig', stepId: 's2' });
		assert.equal(second.status, 'skipped', 'unchanged page is skipped first');

		// Change ONLY an aria attribute — no DOM structure change.
		await page.evaluate(() => {
			const btn = document.querySelector('#search-button');
			if (btn) btn.setAttribute('aria-label', 'Search now');
		});
		const third = await engine.scan(page, { url: FIXTURE + '#aria-sig', stepId: 's3' });
		assert.notEqual(third.status, 'skipped', 'aria change must force a rescan');
		if (third.status !== 'skipped') {
			assert.equal(third.reason, undefined);
		}
	} finally {
		await browser.close();
	}
});

test('engine: every-N mode re-fires on a permanently-unchanged page (periodic re-verification)', { skip: !hasBrowser, timeout: 120000 }, async () => {
	const browser = await chromium.launch();
	const page = await browser.newPage();
	try {
		await page.goto(FIXTURE + '#everyn');
		const engine = createAccessibilityEngine({ projectId: 'p-test', runId: 'r-everyn', env: { QASE_A11Y_SCAN_EVERY: '2' } });
		const statuses = [];
		statuses.push((await engine.scan(page, { url: FIXTURE + '#everyn', stepId: 's1' })).status);
		statuses.push((await engine.scan(page, { url: FIXTURE + '#everyn', stepId: 's2' })).status);
		statuses.push((await engine.scan(page, { url: FIXTURE + '#everyn', stepId: 's3' })).status);
		statuses.push((await engine.scan(page, { url: FIXTURE + '#everyn', stepId: 's4' })).status);
		// s1: first scan runs. s2: skipped (unchanged). s3: second skipped
		// attempt ticks the counter to 2 → every-N forces a real rescan.
		// s4: counter reset → skipped again.
		assert.notEqual(statuses[0], 'skipped');
		assert.equal(statuses[1], 'skipped');
		assert.notEqual(statuses[2], 'skipped', 'every-2 must re-fire after 2 attempts on an unchanged page');
		assert.equal(statuses[3], 'skipped', 'counter reset after the forced rescan');
	} finally {
		await browser.close();
	}
});
