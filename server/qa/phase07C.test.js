/**
 * Phase 07.C tests — targeted scoped axe scans + Escape/dialog behavior +
 * QA-Lab a11y fixtures. Browser tests run on the real QA Lab (startQaLab)
 * with real Chromium; gated by NODE_ENV=test + QASE_RUN_BROWSER_TESTS=1
 * (same gate as the rest of the a11y browser suites).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { startQaLab } from './fixtureSite.js';
import { chromium } from 'playwright';
import { runAxeScan } from './accessibility/axe.js';
import { checkModalFocusContainment } from './accessibility/focus.js';
import { resolveScopeSelector } from './accessibility/axe.js';

const BROWSER = process.env.NODE_ENV === 'test' && process.env.QASE_RUN_BROWSER_TESTS === '1';

test('scoped axe scan: valid selector limits context; data records scope', { skip: !BROWSER }, async () => {
	const lab = await startQaLab();
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		await page.goto(lab.url + 'a11y');
		const scoped = await runAxeScan(page, { pageUrl: lab.url + 'a11y', tags: 'wcag2a,wcag2aa', scopeSelector: 'main' });
		assert.equal(scoped.status, 'completed');
		assert.equal(scoped.data.scopedTo, 'main');
		// Scoped run must produce real findings (the page plants violations)
		assert.ok((scoped.counts.violations ?? 0) >= 1, `expected >=1 violation nodes in scoped run, got ${scoped.counts?.violations}`);
		// Every reported selector resolves INSIDE the scope
		const selectors = scoped.findings.flatMap(f => f.data?.selectors ?? []);
		for (const sel of selectors) {
			const inScope = await page.evaluate(({ sel }) => {
				try { return Boolean(document.querySelector('main')?.matches(sel) || document.querySelector('main')?.querySelector(sel)); } catch { return false; }
			}, { sel });
			assert.equal(inScope, true, `selector ${sel} resolves outside the scoped context`);
		}
	} finally { await browser.close(); await lab.close(); }
});

test('scoped axe scan: invalid selector → honest failed check, no silent full-page fallback', { skip: !BROWSER }, async () => {
	const lab = await startQaLab();
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		await page.goto(lab.url + 'a11y');
		const failed = await runAxeScan(page, { pageUrl: lab.url + 'a11y', tags: 'wcag2a', scopeSelector: '#no-such-element' });
		assert.equal(failed.status, 'failed');
		assert.match(failed.reason, /did not match any element|not a valid selector/);
		assert.deepEqual(failed.findings, []);
	} finally { await browser.close(); await lab.close(); }
});

test('resolveScopeSelector: comma rejected, length capped, valid passes', { skip: !BROWSER }, async () => {
	const lab = await startQaLab();
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		await page.goto(lab.url + 'a11y');
		assert.equal(await resolveScopeSelector(page, null), null);
		assert.equal((await resolveScopeSelector(page, 'main, header')).valid, false);
		assert.equal((await resolveScopeSelector(page, 'x'.repeat(201))).valid, false);
		assert.equal((await resolveScopeSelector(page, 'main')).valid, true);
	} finally { await browser.close(); await lab.close(); }
});

test('QA Lab /a11y plants detectable violations (axe full-page run)', { skip: !BROWSER }, async () => {
	const lab = await startQaLab();
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		await page.goto(lab.url + 'a11y');
		const full = await runAxeScan(page, { pageUrl: lab.url + 'a11y', tags: 'wcag2a,wcag2aa' });
		assert.equal(full.status, 'completed');
		const rules = new Set(full.findings.map(f => f.rule));
		// The planted cases: empty button names, missing form labels,
		// missing image alt. (Contrast needs wcag2aa tags — included.)
		assert.ok(rules.has('axe.button-name') || rules.has('axe.label') || rules.has('axe.image-alt'),
			`expected at least one of button-name/label/image-alt; got ${[...rules].join(', ')}`);
		assert.ok((full.counts.violations ?? 0) >= 2, `expected >=2 violation nodes on the planted page, got ${full.counts?.violations}`);
	} finally { await browser.close(); await lab.close(); }
});

test('QA Lab /a11y-clean: honest control — no violations from the same tags', { skip: !BROWSER }, async () => {
	const lab = await startQaLab();
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		await page.goto(lab.url + 'a11y-clean');
		const clean = await runAxeScan(page, { pageUrl: lab.url + 'a11y-clean', tags: 'wcag2a,wcag2aa' });
		assert.equal(clean.status, 'completed');
		const violations = clean.findings.filter(f => f.classification === 'potential_violation');
		assert.equal(violations.length, 0, `control page must be clean, got ${violations.map(f => f.rule).join(', ')}`);
	} finally { await browser.close(); await lab.close(); }
});

test('Escape behavior: bad modal (no Escape handler) → dialog.escape_no_dismiss finding', { skip: !BROWSER }, async () => {
	const lab = await startQaLab();
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		await page.goto(lab.url + 'a11y-keyboard');
		await page.click('#open-modal');
		const status = await checkModalFocusContainment(page, { pageUrl: lab.url + 'a11y-keyboard', stepId: 's1' });
		const rules = status.findings.map(f => f.rule);
		assert.ok(rules.includes('dialog.escape_no_dismiss'),
			`expected dialog.escape_no_dismiss in [${rules.join(', ')}]`);
		// The bad modal also plants focus-not-restored: after Escape (which
		// does NOT close it), the finding is escape_no_dismiss only.
		assert.ok(!rules.includes('dialog.focus_not_restored'), 'focus_not_restored only fires when the dialog actually closed');
	} finally { await browser.close(); await lab.close(); }
});

test('Escape behavior: good modal (Escape closes + focus restored) → zero dialog findings', { skip: !BROWSER }, async () => {
	const lab = await startQaLab();
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		await page.goto(lab.url + 'a11y-keyboard');
		await page.click('#open-good-modal');
		const status = await checkModalFocusContainment(page, { pageUrl: lab.url + 'a11y-keyboard', stepId: 's1' });
		const dialogRules = status.findings.map(f => f.rule).filter(r => r.startsWith('dialog.'));
		assert.deepEqual(dialogRules, [], `good modal must produce no dialog findings, got ${dialogRules.join(', ')}`);
	} finally { await browser.close(); await lab.close(); }
});

test('Escape behavior: focus not restored after close → dialog.focus_not_restored finding', { skip: !BROWSER }, async () => {
	const lab = await startQaLab();
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		await page.goto(lab.url + 'a11y-keyboard');
		// The planted fixture: Escape closes #modal-no-restore but drops
		// focus to body — the probe must report focus_not_restored.
		await page.click('#open-no-restore');
		const status = await checkModalFocusContainment(page, { pageUrl: lab.url + 'a11y-keyboard', stepId: 's1' });
		const rules = status.findings.map(f => f.rule);
		assert.ok(rules.includes('dialog.focus_not_restored'),
			`expected dialog.focus_not_restored, got [${rules.join(', ')}]`);
		// The modal DID close on Escape, so escape_no_dismiss must NOT fire.
		assert.ok(!rules.includes('dialog.escape_no_dismiss'), 'modal closed on Escape — escape_no_dismiss must not fire');
	} finally { await browser.close(); await lab.close(); }
});
