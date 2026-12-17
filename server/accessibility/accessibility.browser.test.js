/**
 * Accessibility browser tests (Phase 6, #22035). Real Chromium, gated.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { startA11yFixtureServer } from './fixtures.js';

const RUN_BROWSER = process.env.QASE_RUN_BROWSER_TESTS === '1' && process.env.NODE_ENV === 'test';
const PORT = Number(process.env.QASE_A11Y_FIXTURE_PORT ?? 3319);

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

test('browser: accessible control page → custom checks zero findings', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startA11yFixtureServer();
	try {
		await withPage('/accessible', async page => {
			const { harvestA11yFacts, applyCustomChecks, probeFocusVisibility } = await import('./checks.js');
			const facts = await harvestA11yFacts(page);
			assert.equal(facts.ok, true);
			const probe = await probeFocusVisibility(page);
			assert.equal(probe.ok, true, `probe ran (got ${JSON.stringify(probe).slice(0, 150)})`);
			const findings = applyCustomChecks(facts); // focus checked separately below
			assert.deepEqual(findings, [], `clean page must produce no findings (got: ${findings.map(f => f.rule + ':' + f.selector).join(', ')})`);
			// Focus probe: every focusable element on the control page shows a visible indicator.
			const { checkFocusVisibility } = await import('./checks.js');
			assert.deepEqual(checkFocusVisibility(probe), [], `visible focus styles on control page (probed: ${probe.probed?.length})`);
		});
	} finally {
		await server.close();
	}
});

test('browser: accessible control page → axe zero violations', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startA11yFixtureServer();
	try {
		await withPage('/accessible', async page => {
			const { runAxe } = await import('./axe.js');
			const result = await runAxe(page);
			assert.equal(result.ok, true, `axe ran (got ${JSON.stringify(result).slice(0, 200)})`);
			const critical = (result.violations ?? []).filter(v => ['critical', 'serious'].includes(v.impact));
			assert.equal(critical.length, 0, `no serious violations on the control page: ${JSON.stringify(critical.map(v => v.id))}`);
			assert.ok(result.axeVersion, 'axe version recorded');
		});
	} finally {
		await server.close();
	}
});

test('browser: inaccessible page → nameless button, unlabeled input, missing alt, heading skip all found', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startA11yFixtureServer();
	try {
		await withPage('/inaccessible', async page => {
			const { harvestA11yFacts, applyCustomChecks, probeFocusVisibility, checkFocusVisibility } = await import('./checks.js');
			const facts = await harvestA11yFacts(page);
			const findings = applyCustomChecks(facts);
			const rules = findings.map(f => f.rule);
			assert.ok(rules.includes('nameless-interactive'), 'nameless button found');
			assert.ok(rules.includes('input-unlabeled'), 'unlabeled input found');
			assert.ok(rules.includes('image-alt-missing'), 'missing alt found');
			assert.ok(rules.includes('heading-level-skip'), 'h1→h4 skip found');
			assert.ok(rules.includes('image-alt-filename'), 'filename alt found');
			assert.ok(rules.includes('positive-tabindex'), 'tabindex=3 found');
			assert.ok(rules.includes('aria-role-conflict'), 'a[role=button] found');
			assert.ok(rules.includes('landmark-main-missing'), 'missing main landmark found');
			// Full landmark table fires on the landmark-less fixture.
			assert.ok(rules.includes('landmark-nav-missing'), 'missing nav landmark found');
			assert.ok(rules.includes('landmark-header-missing'), 'missing header landmark found');
			assert.ok(rules.includes('landmark-footer-missing'), 'missing footer landmark found');
			// Findings carry selectors.
			assert.ok(findings.every(f => f.selector), 'every finding has a selector');
			// Focus probe: outline:none buttons are flagged.
			const probe = await probeFocusVisibility(page);
			assert.equal(probe.ok, true);
			const focusFindings = checkFocusVisibility(probe);
			assert.ok(focusFindings.length >= 2, `invisible focus indicators flagged (got ${focusFindings.length}: ${focusFindings.map(f => f.selector).join(', ')})`);
			assert.ok(focusFindings.every(f => f.rule === 'focus-indicator-invisible'));
		});
	} finally {
		await server.close();
	}
});

test('browser: engine on inaccessible page → findings deduped with WCAG criteria', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startA11yFixtureServer();
	try {
		await withPage('/inaccessible', async page => {
			const { runAccessibilityAnalysis } = await import('./engine.js');
			const commits = [];
			const report = await runAccessibilityAnalysis({
				session: { runId: 'a11y-b1', targetUrl: 'http://127.0.0.1:3319/inaccessible' },
				runStore: { commit: async (s, type, payload) => { commits.push({ type, payload }); return s; } },
				page,
			});
			assert.equal(report.status, 'completed');
			assert.ok(report.findings.length >= 8, `findings produced (got ${report.findings.length})`);
			// Dedup: no duplicate fingerprints.
			const fps = report.findings.map(f => f.fingerprint);
			assert.equal(new Set(fps).size, fps.length, 'fingerprints unique');
			// WCAG criteria attached.
			assert.ok(report.criteria['4.1.2'] >= 2, `4.1.2 findings (got ${report.criteria['4.1.2']})`);
			assert.equal(commits.length, 1);
			assert.equal(commits[0].type, 'accessibility-analysis');
			// No input values in the record blob.
			const blob = JSON.stringify(report);
			assert.ok(!/"value"\s*:/.test(blob), 'no value fields');
		});
	} finally {
		await server.close();
	}
});

test('browser: CSP page → axe honest skip, custom checks still run', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startA11yFixtureServer();
	try {
		await withPage('/csp', async page => {
			const { runAccessibilityAnalysis } = await import('./engine.js');
			const report = await runAccessibilityAnalysis({ session: { runId: 'a11y-csp' }, page });
			const axeCap = report.capabilities.axe ?? report.capabilities['axe-injection'] ?? '';
			assert.match(String(axeCap), /skipped|failed/, `axe honestly skipped (got: ${axeCap})`);
			assert.notEqual(report.status, 'failed', 'custom checks keep the run honest-partial, not failed');
			// Full-engine contract (#25108): record-based checks still run under
			// CSP and detect the nameless button. Its finding carries no selector
			// by design (unnamed elements cannot be role+name joined and the
			// engine never guesses a selector) — assert on the rule, not a selector.
			assert.ok(report.findings.some(f => f.data?.rule === 'names.interactive_unnamed'), 'nameless button still detected by custom checks');
		});
	} finally {
		await server.close();
	}
});
