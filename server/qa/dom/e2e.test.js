/**
 * Phase 12 T11 — E2E validation, part 1 (DOM-covered runs).
 * Own process/browser lifecycle per the T8 lesson (max two full engine
 * runs per process). Run with QASE_RUN_BROWSER_TESTS=1.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { runQaEngine } from '../engine.js';
import { startQaLab } from '../fixtureSite.js';
import { ENV, SETTINGS, harness, simulatedModels } from '../bugFilingHarness.js';

const RUNS_BROWSER = process.env.QASE_RUN_BROWSER_TESTS === '1';

(RUNS_BROWSER ? test : test.skip)('E2E: DOM-covered run produces an honest domSummary from stored records', { timeout: 600_000 }, async () => {
	const lab = await startQaLab();
	try {
		const { session, runStore, artifactStore } = harness(lab.url);
		const models = simulatedModels();
		await runQaEngine({ session, runStore, record: {}, env: ENV, settings: SETTINGS, modelFetch: models.fetchImpl, artifactStore });
		assert.equal(session.status, 'done', 'run completed');
		const summary = session.report?.qaEngine?.domSummary;
		assert.ok(summary, 'domSummary present for a full-sweep run');
		assert.ok(summary.pages >= 1, `pages: ${summary.pages}`);
		assert.ok(summary.structure.elements > 0, `elements: ${summary.structure.elements}`);
		assert.ok(Array.isArray(summary.moduleIds) && summary.moduleIds.length > 0, 'module ids present');
		for (const row of summary.rows) {
			assert.ok(['completed', 'partially-completed', 'failed', 'skipped', 'cancelled'].includes(row.status), `honest status: ${row.status}`);
			for (const status of Object.values(row.modules ?? {})) {
				assert.ok(['completed', 'partially-completed', 'failed', 'skipped', 'cancelled'].includes(status), `honest module status: ${status}`);
			}
		}
		const artifactIds = summary.rows.map(row => row.artifactId).filter(Boolean);
		assert.ok(artifactIds.length >= 1, 'at least one persisted audit record');
		// Security: the fixture's credential value never lands in stored state.
		const json = JSON.stringify(session) + JSON.stringify(summary);
		assert.ok(!/lab-pass|qa@lab\.test/i.test(json), 'no credential values in session or summary');
		// Isolation (metadata-level): rows belong to THIS session's run —
		// verified via the record construction in the same process.
	} finally {
		await lab.close();
	}
});

(RUNS_BROWSER ? test : test.skip)('E2E: autogen fallback emits the DOM case from the real run summary', { timeout: 600_000 }, async () => {
	const lab = await startQaLab();
	try {
		const { session, runStore, artifactStore } = harness(lab.url);
		const models = simulatedModels();
		await runQaEngine({ session, runStore, record: {}, env: ENV, settings: SETTINGS, modelFetch: models.fetchImpl, artifactStore });
		const { buildGenerationContext, buildFallbackCases } = await import('../../testCaseAutogen.js');
		const context = buildGenerationContext(session);
		assert.ok(context.domObservation, 'generation context sees the real DOM observation');
		assert.equal(context.domObservation.elements, session.report.qaEngine.domSummary.structure.elements, 'counts identical to the stored summary');
		const cases = buildFallbackCases(context, 20);
		const domCase = cases.find(c => c.tags.includes('dom'));
		assert.ok(domCase, 'DOM structure-regression case emitted');
		assert.ok(domCase.steps.some(step => /observed|structure|interactive/i.test(step)), 'steps grounded in observation');
	} finally {
		await lab.close();
	}
});
