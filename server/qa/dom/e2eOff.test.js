/**
 * Phase 12 T11 — E2E validation, part 2 (DOM-off / flag-off / failure honesty).
 * Split from e2e.test.js so each file's engine runs get a fresh
 * process/browser lifecycle (T8 lesson). Run with QASE_RUN_BROWSER_TESTS=1.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { runQaEngine } from '../engine.js';
import { startQaLab } from '../fixtureSite.js';
import { ENV, SETTINGS, harness, simulatedModels } from '../bugFilingHarness.js';

const RUNS_BROWSER = process.env.QASE_RUN_BROWSER_TESTS === '1';

(RUNS_BROWSER ? test : test.skip)('E2E: focused (non-DOM) run has NO domSummary — byte-identical default-off', { timeout: 600_000 }, async () => {
	const lab = await startQaLab();
	try {
		const { session, runStore, artifactStore } = harness(lab.url);
		// NB: runQaEngine mutates the session object it is given — use the
		// copy for assertions, not the pristine harness reference.
		const run = { ...session, scopeSelection: ['forms', 'security'] };
		const models = simulatedModels();
		await runQaEngine({ session: run, runStore, record: {}, env: ENV, settings: SETTINGS, modelFetch: models.fetchImpl, artifactStore });
		assert.equal(run.status, 'done', 'run completed');
		assert.equal(run.report?.qaEngine?.domSummary, undefined, 'no domSummary key at all');
		assert.equal(run.report?.domSummary, undefined, 'no top-level domSummary either');
	} finally {
		await lab.close();
	}
});

(RUNS_BROWSER ? test : test.skip)('E2E: QASE_DOM_ENABLED=false — honest skip, no domSummary', { timeout: 600_000 }, async () => {
	const lab = await startQaLab();
	try {
		const { session, runStore, artifactStore } = harness(lab.url);
		const run = { ...session };
		const models = simulatedModels();
		await runQaEngine({ session: run, runStore, record: {}, env: { ...ENV, QASE_DOM_ENABLED: 'false' }, settings: SETTINGS, modelFetch: models.fetchImpl, artifactStore });
		assert.equal(run.status, 'done', 'run completed');
		assert.equal(run.report?.qaEngine?.domSummary, undefined, 'flag off → no summary');
		// Honest evidence: the executor's disabled evidence line is visible.
		const domScenario = (run.report?.qaEngine?.plan?.scenarios ?? []).find(s => s.unit === 'dom_engine');
		if (domScenario) {
			assert.ok(
				(domScenario.evidence ?? []).some(line => /disabled by QASE_DOM_ENABLED=false/i.test(line)),
				'flag-off evidence line present'
			);
		}
	} finally {
		await lab.close();
	}
});
