/**
 * Browser-gated integration tests for the Phase 1 (#25085) additions to the
 * QA engine pipeline: native contrast + dialog record checks against real
 * Chromium on the extended a11y fixture. Same gate as the other browser
 * suites: QASE_RUN_BROWSER_TESTS=1.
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

test('engine: native contrast + dialog checks run in the pipeline and produce candidates', { skip: !hasBrowser, timeout: 120000 }, async () => {
	const browser = await chromium.launch();
	const page = await browser.newPage();
	try {
		await page.goto(FIXTURE + '#contrast-dialog');
		const engine = createAccessibilityEngine({ projectId: 'p-test', runId: 'r-a11y-p1', env: {} });
		const scan = await engine.scan(page, { url: FIXTURE + '#contrast-dialog', stepId: 's1' });

		// Both new checks ran (not skipped).
		const contrast = scan.checks.contrast;
		const dialogs = scan.checks.dialogs;
		assert.ok(contrast, 'contrast check entry exists');
		assert.ok(dialogs, 'dialogs check entry exists');
		assert.ok(['completed', 'partially-completed'].includes(contrast.status), `contrast status ${contrast.status}`);
		assert.ok(['completed', 'partially-completed'].includes(dialogs.status), `dialogs status ${dialogs.status}`);

		// The fixture's 2.9:1 pair is found NATIVELY (detector a11y.contrast.*).
		const rules = new Set(scan.findings.map(f => f.rule));
		assert.ok(rules.has('contrast.text_insufficient'), `native contrast finding expected — got ${[...rules].join(', ')}`);
		const contrastFinding = scan.findings.find(f => f.rule === 'contrast.text_insufficient');
		assert.equal(contrastFinding.detector, 'a11y.contrast.text_insufficient');
		assert.equal(contrastFinding.source, 'a11y');
		assert.ok(contrastFinding.data.ratio < 4.5, `ratio below AA: ${contrastFinding.data.ratio}`);
		assert.ok(contrastFinding.data.threshold === 4.5 || contrastFinding.data.threshold === 3);

		// Good-contrast text is NOT flagged (no false positive).
		assert.ok(!scan.findings.some(f => f.rule === 'contrast.text_insufficient' && /Solid readable text/.test(String(f.title) + String(f.description))), 'black-on-white text must not be flagged');

		// Gradient fixture → honest inconclusive, never a guessed violation.
		assert.ok(rules.has('contrast.background_uncertain'), 'gradient background is inconclusive');
		const uncertain = scan.findings.find(f => f.rule === 'contrast.background_uncertain');
		assert.equal(uncertain.classification, 'inconclusive', 'background_uncertain stays inconclusive after classification');

		// Dialog fixtures found by the record check.
		assert.ok(rules.has('dialog.name_missing'), `unnamed dialog flagged — got ${[...rules].join(', ')}`);
		assert.ok(rules.has('dialog.modal_state_unmarked'), 'non-modal dialog flagged');

		// New findings pass the candidate contract (source 'a11y', a11y.*).
		for (const candidate of scan.candidates) {
			assert.equal(candidate.source, 'a11y');
			assert.equal(candidate.category, 'accessibility');
			assert.ok(candidate.detector.startsWith('a11y.'));
		}
		const contrastCandidate = scan.candidates.find(c => c.detector === 'a11y.contrast.text_insufficient');
		assert.ok(contrastCandidate, 'contrast finding became a candidate');
		assert.ok(Array.isArray(contrastCandidate.data.wcag), 'candidate carries wcag');

		// Report includes the new checks' findings in counts.
		assert.equal(scan.report.counts.findings, scan.findings.length);
		assert.ok(scan.report.detectionSources.some(s => /custom/.test(String(s.source)) && s.count > 0), 'custom-source findings counted in the report');
	} finally {
		await browser.close();
	}
});

test('engine: contrast/dialog disabled via env — checks skipped with recorded reasons', { skip: !hasBrowser, timeout: 60000 }, async () => {
	const browser = await chromium.launch();
	const page = await browser.newPage();
	try {
		await page.goto(FIXTURE + '#gated');
		const engine = createAccessibilityEngine({ projectId: 'p-test', runId: 'r-a11y-gated', env: { QASE_A11Y_CONTRAST: 'false', QASE_A11Y_DIALOG: 'false' } });
		const scan = await engine.scan(page, { url: FIXTURE + '#gated', stepId: 's1' });
		assert.equal(scan.checks.contrast.status, 'skipped');
		assert.equal(scan.checks.dialogs.status, 'skipped');
		assert.ok(String(scan.checks.contrast.issues?.[0]?.reason ?? '').includes('disabled'));
		assert.ok(String(scan.checks.dialogs.issues?.[0]?.reason ?? '').includes('disabled'));
		// The record-based contrast/dialog rules are gated; dialog.escape_no_dismiss
		// from focus.js is a LIVE key-press finding and stays with the focus check.
		assert.ok(!scan.findings.some(f => f.rule.startsWith('contrast.')));
		assert.ok(!scan.findings.some(f => f.rule === 'dialog.name_missing' || f.rule === 'dialog.modal_state_unmarked' || f.rule === 'dialog.close_control_missing' || f.rule === 'dialog.background_interactive_active'));
	} finally {
		await browser.close();
	}
});
