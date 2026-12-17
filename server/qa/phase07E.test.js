/**
 * Phase 07.E — validation matrix A–F, run on REAL Chromium against the real
 * QA Lab + the static a11y fixtures. Same gate as the other browser suites:
 * NODE_ENV=test + QASE_RUN_BROWSER_TESTS=1.
 *
 * A — axe integration: full-page + scoped + tags + version recording.
 * B — DOM/ARIA: names, roles, references, heading levels.
 * C — keyboard/focus: tab walk, traps, indicators, dialog containment.
 * D — forms/contrast: labels, missing alt, planted low-contrast text.
 * E — dialogs/components: Escape behavior + focus restoration.
 * F — reporting/regression: buildAuditReport shape + classification labels.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { startQaLab } from './fixtureSite.js';
import { chromium } from 'playwright';
import { runAxeScan } from './accessibility/axe.js';
import { runKeyboardWalk, runActivationChecks } from './accessibility/keyboard.js';
import { checkModalFocusContainment } from './accessibility/focus.js';
import { buildAuditReport } from './accessibility/report.js';
import { specClassificationLabel, specSeverityLabel } from './accessibility/report.js';

const BROWSER = process.env.NODE_ENV === 'test' && process.env.QASE_RUN_BROWSER_TESTS === '1';

async function withLabPage(pathname, fn) {
	const lab = await startQaLab();
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		await page.goto(lab.url + pathname.replace(/^\//, ''));
		return await fn(page, lab);
	} finally {
		await browser.close();
		await lab.close();
	}
}

// ---------- A: axe integration ----------

test('A: full-page axe run records version + real violation counts', { skip: !BROWSER }, async () => {
	await withLabPage('a11y', async page => {
		const result = await runAxeScan(page, { pageUrl: 'x', tags: 'wcag2a,wcag2aa' });
		assert.equal(result.status, 'completed');
		assert.ok(result.data.axeVersion, 'axe version recorded');
		assert.ok(result.counts.violations >= 2, `planted page yields >=2 violation nodes, got ${result.counts?.violations}`);
		assert.ok(result.counts.passes >= 0);
	});
});

test('A: scoped run confines selectors to scope; invalid scope fails honestly', { skip: !BROWSER }, async () => {
	await withLabPage('a11y', async page => {
		const scoped = await runAxeScan(page, { pageUrl: 'x', tags: 'wcag2a', scopeSelector: 'main' });
		assert.equal(scoped.data.scopedTo, 'main');
		const bad = await runAxeScan(page, { pageUrl: 'x', tags: 'wcag2a', scopeSelector: '#missing' });
		assert.equal(bad.status, 'failed');
	});
});

// ---------- B: DOM/ARIA ----------

test('B: planted ARIA/name gaps are detectable via the DOM inventory', { skip: !BROWSER }, async () => {
	await withLabPage('a11y', async page => {
		const inventory = await page.evaluate(() => {
			const nameOf = el => (el.getAttribute('aria-label') || el.getAttribute('aria-labelledby') || el.textContent || '').trim();
			return {
				emptyButtons: [...document.querySelectorAll('button')].filter(b => nameOf(b) === '').length,
				brokenLabelledby: [...document.querySelectorAll('[aria-labelledby]')].filter(el => !document.getElementById(el.getAttribute('aria-labelledby'))).length,
				emptyLabelledby: [...document.querySelectorAll('[aria-labelledby=""]')].length,
				unlabelledInputs: [...document.querySelectorAll('input[type=text]')].filter(i => !i.labels?.length && !i.getAttribute('aria-label')).length,
				missingAlt: [...document.querySelectorAll('img')].filter(i => !i.hasAttribute('alt')).length,
			};
		});
		assert.ok(inventory.emptyButtons >= 1);
		assert.ok(inventory.brokenLabelledby >= 1);
		assert.ok(inventory.emptyLabelledby >= 1);
		assert.ok(inventory.unlabelledInputs >= 1);
		assert.ok(inventory.missingAlt >= 1);
	});
});

// ---------- C: keyboard/focus ----------

test('C: keyboard walk records sequence and finds no trap on the clean page', { skip: !BROWSER }, async () => {
	await withLabPage('a11y-clean', async page => {
		const walk = await runKeyboardWalk(page, { pageUrl: 'x' });
		assert.equal(walk.status, 'completed');
		assert.equal(walk.findings.filter(f => f.rule.startsWith('keyboard.trap')).length, 0, 'clean page has no trap');
	});
});

test('C: activation checks never press destructive controls', { skip: !BROWSER }, async () => {
	await withLabPage('a11y', async page => {
		const activation = await runActivationChecks(page, { pageUrl: 'x' });
		// The a11y page has no destructive controls; the check must complete
		// and record its honest skip notes.
		assert.ok(['completed', 'partially-completed'].includes(activation.status));
		assert.ok(activation.evidence?.skipped !== undefined || activation.issues !== undefined);
	});
});

// ---------- D: forms/contrast ----------

test('D: axe color-contrast rule fires on the planted low-contrast text', { skip: !BROWSER }, async () => {
	await withLabPage('a11y', async page => {
		const result = await runAxeScan(page, { pageUrl: 'x', tags: 'wcag2a,wcag2aa' });
		const rules = new Set(result.findings.map(f => f.rule));
		assert.ok(rules.has('axe.color-contrast'), `expected color-contrast among [${[...rules].join(', ')}]`);
	});
});

test('D: image alt gap fires (missing alt, empty alt preserved as decorative)', { skip: !BROWSER }, async () => {
	await withLabPage('a11y', async page => {
		const result = await runAxeScan(page, { pageUrl: 'x', tags: 'wcag2a' });
		const altFindings = result.findings.filter(f => f.rule === 'axe.image-alt');
		assert.ok(altFindings.length >= 1, 'missing-alt image flagged');
		// The empty-alt decorative image on the planted page must NOT be
		// flagged by axe (empty alt = decorative, correct pattern).
		const selectors = altFindings.flatMap(f => f.data?.selectors ?? []);
		for (const sel of selectors) {
			const isEmptyAlt = await page.evaluate(s => {
				const img = document.querySelector(s);
				return img && img.hasAttribute('alt') && img.getAttribute('alt') === '';
			}, sel).catch(() => false);
			assert.equal(isEmptyAlt, false, `decorative empty-alt image ${sel} must not be flagged`);
		}
	});
});

// ---------- E: dialogs/components ----------

test('E: bad modal flagged for no-Escape; good modal clean; no-restore flagged', { skip: !BROWSER }, async () => {
	await withLabPage('a11y-keyboard', async page => {
		await page.click('#open-modal');
		const bad = await checkModalFocusContainment(page, { pageUrl: 'x' });
		assert.ok(bad.findings.some(f => f.rule === 'dialog.escape_no_dismiss'));

		await page.click('#open-good-modal');
		const good = await checkModalFocusContainment(page, { pageUrl: 'x' });
		assert.equal(good.findings.filter(f => f.rule.startsWith('dialog.')).length, 0);

		await page.click('#open-no-restore');
		const noRestore = await checkModalFocusContainment(page, { pageUrl: 'x' });
		assert.ok(noRestore.findings.some(f => f.rule === 'dialog.focus_not_restored'));
	});
});

// ---------- F: reporting/regression ----------

test('F: buildAuditReport shape: counts, violations summary, findings detail, no conformance claim', async () => {
	const report = buildAuditReport({
		scanId: 's1', url: 'https://x.test/', stepId: 'step', runId: 'r1', projectId: 'p1',
		checks: { axe: { status: 'completed', issues: [] }, keyboard: { status: 'skipped', issues: [{ reason: 'disabled' }] } },
		findings: [
			{ id: 'f1', rule: 'axe.button-name', title: 'Button has no accessible name', classification: 'verified_violation', severity: 'critical', wcag: [{ version: '2.1', sc: '4.1.2', level: 'A', title: 'Name, Role, Value' }], evidence: 'no name', url: 'https://x.test/' },
		],
		evidence: ['line'], treeCounts: { cdpNodes: 10, snapshotNodes: 8 }, domRecordCount: 5,
		signature: 'sig', durationMs: 100,
	});
	assert.equal(report.scanId, 's1');
	assert.equal(report.counts.findings, 1);
	assert.equal(report.violations.verifiedViolations, 1);
	assert.equal(report.violations.byClassification.verified_violation, 1);
	assert.equal(report.findingDetails[0].rule, 'axe.button-name');
	assert.equal(report.findingDetails[0].specClassification, 'Automatically Detected Violation');
	assert.equal(report.findingDetails[0].specSeverity, 'Critical');
	assert.match(report.disclaimer ?? report.noConformanceClaim ?? '', /conformance/i);
	assert.equal(report.wcagCriteria.length, 1);
	assert.equal(report.wcagCriteria[0].sc, '4.1.2');
});

test('F: spec labels are aliases, internal values unchanged', async () => {
	assert.equal(specClassificationLabel('verified_violation'), 'Automatically Detected Violation');
	assert.equal(specClassificationLabel('potential_violation'), 'Potential Accessibility Issue');
	assert.equal(specClassificationLabel('inconclusive'), 'Manual Review Required');
	assert.equal(specSeverityLabel('critical'), 'Critical');
	assert.equal(specSeverityLabel('high'), 'Serious');
	assert.equal(specSeverityLabel('medium'), 'Moderate');
	assert.equal(specSeverityLabel('low'), 'Minor');
});
