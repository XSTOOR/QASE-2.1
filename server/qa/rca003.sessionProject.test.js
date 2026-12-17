/**
 * #23846 / Prompt C RCA-003 — regression test.
 *
 * Live QA matrix run fa92562a recorded the domIntelligence 'functional'
 * module as failed with reason "DOM inspection needs a session with
 * projectId and id." (runDomInspection, server/dom/engine.js:52–56, code
 * DOM_INSPECTION_NO_SESSION): no production path stamped session.projectId
 * on QA/matrix sessions, so the DOM modules' persistence contract failed
 * every run.
 *
 * The fix stamps the run's tenant project (createTenantContext(env).projectId
 * — the same precedent the engine uses for runtimeDiagnostics/domCaseEvidence)
 * in runQaEngine. This test asserts, at unit level and at engine level:
 *  1. runQaEngine stamps session.projectId on a project-less session and
 *     never overrides a caller-supplied value;
 *  2. runDomInspection's contract is NOT weakened — it still rejects a
 *     session without projectId;
 *  3. the functional module executes against a project-less session
 *     without the DOM_INSPECTION_NO_SESSION reason appearing anywhere.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { runQaEngine } from './engine.js';
import { runDomInspection } from '../dom/engine.js';
import { startQaLab } from './fixtureSite.js';
import { qaModelSettings } from './models.js';
import { ENV, harness, simulatedModels } from './bugFilingHarness.js';

const RCA_ENV = { ...ENV, QASE_QA_EXPLORE_STEPS: '2' };

test('runDomInspection still enforces the projectId contract (R2, #23846)', async () => {
	await assert.rejects(
		() => runDomInspection({ id: 'run-x' }, { url: 'https://example.test/' }),
		error => error.code === 'DOM_INSPECTION_NO_SESSION'
	);
});

test('runQaEngine stamps the tenant projectId on a project-less session (#23846)', async t => {
	const lab = await startQaLab();
	try {
		const { session, runStore, artifactStore } = harness(lab.url);
		assert.equal(session.projectId, undefined, 'session starts without projectId');
		const models = simulatedModels();
		await runQaEngine({ session, runStore, record: {}, env: RCA_ENV, settings: qaModelSettings({ QASE_API_KEY: 'test-key' }, {}), modelFetch: models.fetchImpl, artifactStore });
		assert.equal(session.status, 'done', `engine finished (status=${session.status})`);
		assert.ok(session.projectId, `tenant project stamped (got ${session.projectId})`);
		assert.doesNotMatch(JSON.stringify(session.domIntelligence ?? {}), /DOM_INSPECTION_NO_SESSION/,
			'no DOM_INSPECTION_NO_SESSION failure recorded by any DOM module');

		// A caller-supplied projectId is never overridden.
		const { session: custom, runStore: rs2, artifactStore: as2 } = harness(lab.url);
		custom.projectId = 'custom-project-1';
		const models2 = simulatedModels();
		await runQaEngine({ session: custom, runStore: rs2, record: {}, env: RCA_ENV, settings: qaModelSettings({ QASE_API_KEY: 'test-key' }, {}), modelFetch: models2.fetchImpl, artifactStore: as2 });
		assert.equal(custom.projectId, 'custom-project-1', 'caller-supplied projectId preserved');
	} finally {
		await lab.close();
	}
});
