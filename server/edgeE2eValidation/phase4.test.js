/**
 * PROMPT B · Phase 4 (#25018/#25115) — check-module unit tests.
 *
 * Non-browser unit tests for the orchestration check module (the seam-based
 * matrix), plus gated real-Edge tests for the AI test-gen and bug-evidence
 * checks. The orchestration matrix runs entirely on the wired controller
 * stack with mock launchBrowser — the same seam the controller's own suite
 * uses; browser validity is proven by the real-Edge suite in
 * runner.lifecycle.test.js and edgeModuleServices.edge.test.js.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';

import {
	checkRegistryCompleteness,
	checkOrchestratedRun,
	checkModuleFailureRecovery,
	checkRetryPolicy,
	checkCancellation,
	checkSelectiveExecution,
	checkTimeoutHandling,
	checkReportAggregation,
	checkExecutionModes,
	checkEngineUnavailableHonesty,
} from './checks/orchestration.js';

test('E2E-ORC-001 unit: registry completeness passes with real metadata', async () => {
	const out = await checkRegistryCompleteness();
	assert.equal(out.status, 'Passed', out.reason ?? '');
	assert.equal(out.evidence.moduleIds.length, 11);
	assert.equal(out.evidence.statusVocabularySize, 14);
});

test('E2E-ORC-003 unit: orchestrated run — one browser, dependency order, 14-vocab statuses', async () => {
	const out = await checkOrchestratedRun();
	assert.equal(out.status, 'Passed', out.reason ?? '');
	assert.equal(out.evidence.browserLaunches, 1);
	assert.equal(out.evidence.moduleResults.length, 11);
	assert.deepEqual(out.evidence.progress, { completedModules: 11, plannedModules: 11 });
});

test('E2E-ORC-004 unit: failure recovery — dependents blocked, partials preserved', async () => {
	const out = await checkModuleFailureRecovery();
	assert.equal(out.status, 'Passed', out.reason ?? '');
	assert.equal(out.evidence.moduleStatuses['EDGE-02'], 'Failed');
	assert.equal(out.evidence.moduleStatuses['EDGE-03'], 'Blocked');
	assert.equal(out.evidence.moduleStatuses['EDGE-01'], 'Passed');
});

test('E2E-ORC-006 unit: retry bounded (2 attempts max), then Errored', async () => {
	const out = await checkRetryPolicy();
	assert.equal(out.status, 'Passed', out.reason ?? '');
	assert.equal(out.evidence.edge05Attempts, 2);
	assert.equal(out.evidence.edge05Status, 'Errored');
});

test('E2E-ORC-008 unit: cancellation preserves partials honestly', async () => {
	const out = await checkCancellation();
	assert.equal(out.status, 'Passed', out.reason ?? '');
	assert.ok(['Cancelled', 'Completed'].includes(out.evidence.finalState));
});

test('E2E-ORC-009 unit: selective execution runs subset + auto deps only', async () => {
	const out = await checkSelectiveExecution();
	assert.equal(out.status, 'Passed', out.reason ?? '');
	assert.deepEqual(out.evidence.executed.sort(), ['EDGE-01', 'EDGE-02', 'EDGE-06']);
});

test('E2E-ORC-007 unit: over-budget module surfaces Timed Out (never a silent pass)', { timeout: 20_000 }, async () => {
	const out = await checkTimeoutHandling();
	assert.equal(out.status, 'Passed', out.reason ?? '');
	assert.equal(out.evidence.recoveryOutcome, 'Timed Out');
});

test('E2E-ORC-010 unit: final report aggregates module outcomes + consolidates', async () => {
	const out = await checkReportAggregation();
	assert.equal(out.status, 'Passed', out.reason ?? '');
	assert.equal(out.evidence.moduleCount, 11);
	assert.equal(out.evidence.consolidatedTotal, 11);
});

test('E2E-ORC-011 unit: execution modes recorded in the honest vocabulary', async () => {
	const out = await checkExecutionModes();
	assert.equal(out.status, 'Passed', out.reason ?? '');
});

test('E2E-ORC-012 unit: engine unavailable → honest failure, zero fabricated results', async () => {
	const out = await checkEngineUnavailableHonesty();
	assert.equal(out.status, 'Passed', out.reason ?? '');
	assert.equal(out.evidence.state, 'Failed');
	assert.equal(out.evidence.moduleResultCount, 0);
});

// ── Real-Edge gated: AI test generation + bug evidence ──
const RUN_BROWSER_TESTS = String(process.env.QASE_BROWSER_TESTS ?? '') === '1';
const EDGE_BINARY_CANDIDATES = [
	'/workspace/.local-browsers/edge/opt/microsoft/msedge/microsoft-edge',
	'/usr/bin/microsoft-edge-stable',
	'/usr/bin/microsoft-edge'
];
const EDGE_BINARY = EDGE_BINARY_CANDIDATES.find(existsSync);
const skipReason = 'real-browser suite: set QASE_BROWSER_TESTS=1 with the branded Edge binary';

test('E2E-P11 unit: generation checks pass on a real Edge inspection', { timeout: 240_000, skip: RUN_BROWSER_TESTS && EDGE_BINARY ? false : skipReason }, async () => {
	const { chromium } = await import('playwright');
	const { localBrowserEntry } = await import('../localBrowserRegistry.js');
	const entry = await localBrowserEntry('edge');
	const browser = await chromium.launch({ executablePath: entry?.executablePath ?? EDGE_BINARY, headless: true, timeout: 60000, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		const { GEN_FIXTURE_HTML, checkGenerationFieldSet, checkPromptInjectionResistance, checkPendingReviewPolicy } = await import('./checks/aiTestGen.js');
		await page.setContent(GEN_FIXTURE_HTML, { waitUntil: 'load' });
		const browserVersion = browser.version();
		for (const check of [checkGenerationFieldSet, checkPromptInjectionResistance, checkPendingReviewPolicy]) {
			const out = await check({ page, browserVersion });
			assert.equal(out.status, 'Passed', `${check.name}: ${out.reason ?? ''}`);
		}
		await context.close();
	} finally {
		await browser.close();
	}
});

test('E2E-P12 unit: bug evidence — real screenshot artifacts + Option A pipeline', { timeout: 240_000, skip: RUN_BROWSER_TESTS && EDGE_BINARY ? false : skipReason }, async () => {
	const { chromium } = await import('playwright');
	const { localBrowserEntry } = await import('../localBrowserRegistry.js');
	const entry = await localBrowserEntry('edge');
	const browser = await chromium.launch({ executablePath: entry?.executablePath ?? EDGE_BINARY, headless: true, timeout: 60000, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		const { DEFECT_A11Y_HTML, checkBugEvidenceRealScreenshots, checkBugDetectionPipeline } = await import('./checks/bugsEvidence.js');
		await page.setContent(DEFECT_A11Y_HTML, { waitUntil: 'load' });
		const shots = await checkBugEvidenceRealScreenshots({ page });
		assert.equal(shots.status, 'Passed', `evidence: ${shots.reason ?? ''}`);
		assert.ok(shots.evidence.screenshotArtifactCount >= 1, 'at least one real screenshot artifact');
		const pipeline = await checkBugDetectionPipeline({ page });
		assert.equal(pipeline.status, 'Passed', `pipeline: ${pipeline.reason ?? ''}`);
		assert.equal(pipeline.evidence.committedFindingCount, pipeline.evidence.findingCount);
		await context.close();
	} finally {
		await browser.close();
	}
});
