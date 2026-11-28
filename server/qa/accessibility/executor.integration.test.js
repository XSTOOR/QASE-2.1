/**
 * Accessibility executor integration tests (Phase 6, Ticket 7).
 * Verifies the EXECUTORS.accessibility contract end-to-end on a real page
 * via a fake-but-faithful QA context (openPage/close, ctx fields), and the
 * QA-side duplicate prevention: the same a11y defect seen twice produces ONE
 * merged candidate (no duplicate bug reports).
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { EXECUTORS } from '../executors.js';
import { mergeCandidates, candidate } from '../findings.js';

const RUNS_BROWSER = process.env.QASE_RUN_BROWSER_TESTS === '1';
const FIXTURE = new URL('./fixtures/a11y-fixture.html', import.meta.url).href;

function ctxFor(browser, url) {
	return {
		browser: { cdp: null },
		profile: { name: 'desktop' },
		// withPage closes the page after each scenario, so open() must create
		// a FRESH page per call (like the real QA engine's openPage) and
		// navigate it to the target itself.
		open: async () => {
			const page = await browser.newPage();
			await page.goto(url).catch(() => {});
			return { page, log: { mainResponse: { status: 200, headers: {} } } };
		},
		fetchImpl: null,
		deadline: Date.now() + 60_000,
		save: () => {},
		model: { page: () => null },
		signedIn: false,
		isSignInPage: () => false,
		isLoginUrl: () => false,
		origin: 'file://',
		start: url,
		signedInUrl: null,
		reauthenticate: () => {},
		a11yProjectId: 'p1',
		a11yRunId: 'r1'
	};
}

(RUNS_BROWSER ? test : test.skip)('accessibility executor: honest evidence, candidates, per-run scope', { timeout: 120_000 }, async () => {
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		await page.goto(FIXTURE);
		const ctx = ctxFor(browser, FIXTURE);
		const result = await EXECUTORS.accessibility(ctx, { id: 's1', targets: [FIXTURE] });
		assert.ok(result.tested > 0, 'at least one check ran');
		assert.ok(result.candidates.length > 0, 'fixture defects become candidates');
		// Every candidate must be candidate()-normalized: QA fingerprint
		// computed, so triage's mergeCandidates keeps DISTINCT defects apart
		// (regression: review #21677 FAIL — raw shapes merged to one).
		for (const c of result.candidates) {
			assert.equal(c.category, 'accessibility');
			assert.ok(c.detector.startsWith('a11y.'), `detector: ${c.detector}`);
			assert.ok(typeof c.fingerprint === 'string' && c.fingerprint.length === 24, `QA fingerprint: ${c.fingerprint}`);
			assert.ok(['verified_violation', 'potential_violation', 'best_practice', 'informational', 'inconclusive'].includes(c.data.classification));
			assert.ok(Array.isArray(c.data.wcag));
			assert.ok(c.data.key, 'QA merge key pinned to the a11y fingerprint');
			assert.equal(c.data.ignoreSelector, true);
		}
		// THE regression guard: merging the raw executor output must NOT
		// collapse distinct rules/elements into a single entry.
		assert.ok(mergeCandidates(result.candidates).length > 1, `merge kept ${mergeCandidates(result.candidates).length} entries (was collapsing to 1)`);
		// Evidence is honest: scan status is stated, never claimed successful when partial.
		assert.ok(result.evidence.some(line => /a11y scan on/.test(line)));
		// Run-scope: a DIFFERENT run (fresh ctx) rescans the same page.
		const ctx2 = ctxFor(browser, FIXTURE);
		const again = await EXECUTORS.accessibility(ctx2, { id: 's1', targets: [FIXTURE] });
		assert.equal(again.tested > 0, true, 'fresh run scope rescans — no cross-run false skip');
	} finally {
		await browser.close();
	}
});

(RUNS_BROWSER ? test : test.skip)('accessibility executor: audit record persisted as a JSON artifact per scan; skipped scans persist nothing', { timeout: 120_000 }, async () => {
	const browser = await chromium.launch();
	try {
		const persisted = [];
		const ctx = ctxFor(browser, FIXTURE);
		ctx.saveArtifact = async (text, fileName, label) => {
			persisted.push({ text, fileName, label });
			return `ART-${persisted.length}`;
		};
		const result = await EXECUTORS.accessibility(ctx, { id: 's1', targets: [FIXTURE] });
		assert.equal(persisted.length, 1, 'exactly one audit artifact per performed scan');
		const { text, fileName, label } = persisted[0];
		assert.ok(fileName.startsWith('a11y-s1-') && fileName.endsWith('.json'), `artifact name: ${fileName}`);
		const report = JSON.parse(text);
		assert.ok(report.scanId, 'artifact is the audit report with a scan id');
		assert.ok(['completed', 'partially-completed'].includes(report.status), `report status: ${report.status}`);
		assert.ok(report.counts.findings > 0, 'finding counts included');
		assert.ok(report.detectionSources.length > 0, 'detection sources included');
		assert.ok(/Accessibility audit a11y-/.test(label), `label: ${label}`);
		// Skipped scans persist nothing: same engine scope, second scan of
		// the unchanged page → status 'skipped', no additional artifact.
		const baseline = persisted.length;
		const { createAccessibilityEngine } = await import('./engine.js');
		const engine = createAccessibilityEngine({ projectId: 'p2', runId: 'r2', env: {}, persistScan: scan => persisted.push({ text: JSON.stringify(scan.report), fileName: 'x.json', label: 'probe' }) });
		const p1 = await browser.newPage();
		await p1.goto(FIXTURE);
		const s1 = await engine.scan(p1, { url: FIXTURE, stepId: 'p1' });
		await p1.close();
		assert.notEqual(s1.status, 'skipped');
		assert.equal(persisted.length, baseline + 1, 'performed scan persisted exactly one artifact');
		const p2 = await browser.newPage();
		await p2.goto(FIXTURE);
		const s2 = await engine.scan(p2, { url: FIXTURE, stepId: 'p2' });
		await p2.close();
		assert.equal(s2.status, 'skipped', `second scan: ${s2.status} (${s2.reason})`);
		assert.equal(persisted.length, baseline + 1, 'skipped scan persisted nothing');
	} finally {
		await browser.close();
	}
});

test('QA-side dedupe: the same a11y defect seen twice → one merged candidate', () => {
	// Two candidate() entries for the same a11y fingerprint, different
	// selectors/occasions — the bug workflow must receive ONE bug report.
	const mk = (fp, sel) => candidate({
		source: 'a11y', detector: 'a11y.images.alt_missing', category: 'accessibility',
		severity: 'medium', confidence: 0.6, title: 'Image without text alternative',
		url: 'https://x/p', selector: sel,
		actual: 'img has no alt', expected: 'img has alt', evidence: '<img src=logo>',
		data: { key: fp, ignoreSelector: true, classification: 'potential_violation', wcag: [{ sc: '1.1.1' }] }
	});
	const a = mk('fpX', 'img.logo');
	const b = mk('fpX', 'img:nth-child(2)');
	assert.equal(a.fingerprint, b.fingerprint, 'same a11y defect → same QA fingerprint');
	const merged = mergeCandidates([a, b]);
	assert.equal(merged.length, 1, 'merged to one');
	assert.equal(merged[0].occurrences, 2);
	// A DIFFERENT defect on the same page stays separate.
	const c = mk('fpY', 'img.logo');
	assert.notEqual(c.fingerprint, a.fingerprint);
	assert.equal(mergeCandidates([a, b, c]).length, 2);
});
