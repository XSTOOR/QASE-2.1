/**
 * Phase 12 S1 — real-WebKit browser test for the Safari defect engine.
 *
 * Drives the REAL chain: launchTestBrowser webkit channel → createSafariPageFacade
 * over a driver-compatible surface → domInspectionAdapter.inspect() on a live
 * fixture page → createSafariDefectEngine with a REAL BugDetectionService
 * spine instance (real collect/correlate/merge over phase outputs) → verify
 * Safari-layer stamping with honest unknowns.
 *
 * Run gate: QASE_RUN_BROWSER_TESTS=1 QASE_WEBKIT_TESTS=1 NODE_ENV=test.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launchTestBrowser } from '../../testing/testBrowser.js';
import { createSafariPageFacade } from '../pageFacade.js';
import { createSafariDomInspectionAdapter } from '../domInspectionAdapter.js';
import { createSafariDefectEngine } from './safariDefectEngine.js';
import { createBugDetectionService } from '../../qa/bugDetection/service.js';
import { startDynamicFixture } from '../../dynamic/fixtures.js';

const wantsReal = process.env.QASE_RUN_BROWSER_TESTS === '1' && process.env.QASE_WEBKIT_TESTS === '1';
const gate = wantsReal ? test : test.skip;

gate('S1 real WebKit: defect engine runs a full job with real inspection + real spine', async () => {
	const fixture = await startDynamicFixture({
		html: `<!doctype html><html><head><title>Phase 12 S1 fixture</title></head><body>
			<button id="login-btn" type="button">Login</button>
			<input id="email" type="email" required>
			<a href="/missing-page">Broken link</a>
		</body></html>`,
		routes: { '/missing-page': { status: 404, body: 'Not Found' } },
	});
	const browser = await launchTestBrowser('webkit');
	try {
		const page = await browser.newPage();
		await page.goto(fixture.url);

		// Real Safari page facade over the Playwright WebKit page. selenium's
		// executeScript wraps the script in a function (so `return …;` is
		// valid); mirror that contract exactly in the shim.
		const facade = createSafariPageFacade({
			driver: {
				// selenium's executeScript wraps the script in a function (so
				// `return …;` is valid). Mirror that contract — BUT the
				// extraction script begins with a literal newline, and
				// `return\n(...)` is an ASI hazard: the newline terminates the
				// return statement, yielding undefined. Collapse the whitespace
				// between 'return' and the expression first.
				executeScript: async script => {
					const normalized = String(script).replace(/^return\s+/i, 'return ');
					return page.evaluate(new Function(`"use strict"; ${normalized}`));
				},
				takeScreenshot: async () => (await page.screenshot()).toString('base64'),
				getCurrentUrl: async () => page.url(),
				get: async url => page.goto(url, { waitUntil: 'domcontentloaded' }),
			},
			targetUrl: fixture.url,
			env: { ...process.env, QASE_BROWSER_ALLOWED_ORIGINS: '' },
			logger: { warn: () => {}, info: () => {}, event: () => ({}) },
		});
		const adapter = createSafariDomInspectionAdapter({ facade, logger: { warn: () => {}, info: () => {}, event: () => ({}) } });
		const inspection = await adapter.inspect();
		assert.ok(Array.isArray(inspection?.data?.records) && inspection.data.records.length >= 4, 'real inspection records collected');
		const inspectionRecords = inspection.data.records;

		// Real spine instance — constructed with the SAME runStore the engine
		// publishes through (serviceFactory pattern: spine publishes findings
		// through its construction-time runStore).
		const runStore = { commit: async s => s };
		const spine = createBugDetectionService({ runStore, bugService: null, env: { QASE_BUG_DETECTION: 'true' } });
		const engine = createSafariDefectEngine({
			defectService: spine,
			runStore,
			env: { QASE_SAFARI_DEFECTS: 'true' },
		});
		assert.equal(engine.enabled, true);

		// Simulate the session the spine consumes — phase reports with a
		// functional finding (the shape the real engine produces at run end).
		const session = {
			id: 'run-s1-real',
			loaded: true,
			runtimeFacts: { launchedEngineId: 'webkit', userAgent: await page.evaluate('navigator.userAgent'), viewport: { width: 1280, height: 720 } },
			domIntelPhaseReports: {
				functional: [{
					findings: [{
						id: 'fd-1', title: 'Login button click did not navigate', severity: 'high',
						category: 'functional', source: 'functional-engine', selector: '#login-btn',
						expectedSource: 'approved',
						reviewRouting: { verification: { outcome: 'verified_defect', canConfirm: true, blockers: [] } },
					}],
				}],
			},
		};
		const result = await engine.detectForSession({ session, inspection });
		assert.equal(result.status, 'completed');
		assert.equal(result.safariInspectionCaptured, true, 'inspection attached from real WebKit page');
		assert.ok(result.defects.length >= 1, 'at least one stamped defect');
		assert.equal(result.defects[0].category, 'interactive-element');
		assert.equal(result.defects[0].outcome, 'application_defect');
		const stamped = session.findings?.find(f => f.safariDefect);
		assert.ok(stamped, 'finding carries the additive safariDefect field');
		assert.equal(stamped.safariDefect.engine.engine, 'webkit');
		assert.ok(stamped.safariDefect.engine.userAgent.includes('WebKit') || /safari/i.test(stamped.safariDefect.engine.userAgent), 'real UA captured');

		const job = engine.getJob(result.jobId);
		assert.equal(job.status, 'completed');
	} finally {
		await browser.close().catch(() => {});
		await fixture.close().catch(() => {});
	}
});
