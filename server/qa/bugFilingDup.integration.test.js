/**
 * Phase 12 T8 — duplicate guard through the publish loop: a prior open bug
 * with the same fingerprint LINKS instead of filing a duplicate.
 * Kept in its own file (separate process) from bugFiling.integration.test.js
 * because it performs TWO full engine runs and a third browser lifecycle in
 * one process stalls at browser init.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { runQaEngine } from './engine.js';
import { startQaLab } from './fixtureSite.js';
import { ENV, SETTINGS, harness, fakeBugService, simulatedModels } from './bugFilingHarness.js';

test('duplicate guard: prior open bug with the same fingerprint links instead of filing', { timeout: 600_000 }, async () => {
	const lab = await startQaLab();
	try {
		const { session, runStore, artifactStore } = harness(lab.url);
		const bugsService = fakeBugService();
		const models = simulatedModels();
		const prior = await (async () => {
			// Discover the fingerprints this run will produce by running once,
			// then expose those bugs as priors for a second run.
			await runQaEngine({ session, runStore, record: {}, env: ENV, settings: SETTINGS, modelFetch: models.fetchImpl, artifactStore,
				fileDomFindings: async () => bugsService, priorBugs: async () => [] });
			return bugsService.bugs.map(b => ({ ...b }));
		})();
		assert.ok(prior.length >= 1, 'first run filed at least one bug');
		// Second run: the prior bugs are visible → same fingerprints LINK.
		const session2 = harness(lab.url);
		const bugsService2 = fakeBugService();
		const models2 = simulatedModels();
		await runQaEngine({ session: session2.session, runStore: session2.runStore, record: {}, env: ENV, settings: SETTINGS, modelFetch: models2.fetchImpl, artifactStore: session2.artifactStore,
			fileDomFindings: async () => bugsService2, priorBugs: async () => prior });
		assert.equal(bugsService2.bugs.length, 0, 'no duplicate bugs created');
		assert.ok(session2.session.hybrid.bugFiling.linked >= 1, 'linked to existing bugs');
		const linked = (session2.session.findings ?? []).filter(f => f.bugRef?.linkedAt);
		for (const finding of linked) assert.ok(finding.bugRef.bugNumber.startsWith('BUG-'), 'linked to a real bug number');
	} finally { await lab.close(); }
});
