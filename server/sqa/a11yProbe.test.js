/**
 * sqa_a11y_probe tool tests (Phase 6, Ticket 7 — Req 11).
 *
 * The probe is a thin adapter: the a11y engine itself has its own suites.
 * What matters here is the CONTRACT: compact rows, honest status, skip on
 * unchanged pages, never exposed under the founder prefix.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { browsingTools } from './tools.js';

const RUNS_BROWSER = process.env.QASE_RUN_BROWSER_TESTS === '1';
const FIXTURE = new URL('../qa/accessibility/fixtures/a11y-fixture.html', import.meta.url).href;

function fakeBrowser(page) {
	return {
		cdp: null,
		openPage: async () => ({ page, log: { mainResponse: { status: 200, headers: {} } } }),
		setActivePage: () => {},
		settle: async () => {},
		inScope: url => String(url).startsWith('file:'),
		goto: async () => {}
	};
}

test('founder prefix never gets an a11y probe tool (SQA-only)', () => {
	const founder = browsingTools({ browser: fakeBrowser(null), profile: {}, state: { targetUrl: 'https://x/' }, prefix: 'founder' });
	assert.ok(!founder.tools.some(t => t.name.includes('a11y')), 'founder tools must not include the probe');
});

(RUNS_BROWSER ? test : test.skip)('sqa_a11y_probe returns compact honest findings from a real page', { timeout: 120_000 }, async () => {
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		await page.goto(FIXTURE);
		const { tools } = browsingTools({ browser: fakeBrowser(page), profile: {}, state: { targetUrl: FIXTURE, visited: [] }, prefix: 'sqa' });
		const probe = tools.find(t => t.name === 'sqa_a11y_probe');
		assert.ok(probe, 'probe tool exists under sqa prefix');
		const result = await probe.run({});
		assert.equal(result.success, true);
		assert.ok(['completed', 'partially-completed'].includes(result.status), `status: ${result.status}`);
		assert.ok(result.reason === undefined || typeof result.reason === 'string');
		assert.ok(Array.isArray(result.findings) && result.findings.length > 0, 'fixture has known defects');
		for (const row of result.findings) {
			assert.ok(['verified_violation', 'potential_violation', 'best_practice', 'informational', 'inconclusive'].includes(row.classification));
			assert.ok(['critical', 'high', 'medium', 'low'].includes(row.severity));
			assert.ok(typeof row.element === 'string');
			assert.ok(Array.isArray(row.wcag));
			assert.ok(row.title.length > 0 && row.title.length <= 160);
		}
		// Second probe of the SAME unchanged page → honest skip, never silent.
		const second = await probe.run({});
		assert.equal(second.success, true);
		assert.equal(second.status, 'skipped');
		assert.match(second.reason, /unchanged/i);
		assert.equal(second.findings, undefined);
	} finally {
		await browser.close();
	}
});
