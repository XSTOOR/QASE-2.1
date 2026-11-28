/**
 * Phase 12 T8 — engine-level bug filing wiring: opt-in default off, filing
 * when on, audit trail, no auto-Fixed.
 * The duplicate-guard scenario (two full engine runs) lives in
 * bugFilingDup.integration.test.js — each file gets its own process/browser
 * lifecycle.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { runQaEngine } from './engine.js';
import { startQaLab } from './fixtureSite.js';
import { ENV, SETTINGS, harness, fakeBugService, simulatedModels } from './bugFilingHarness.js';

test('default off: no fileDomFindings hook → no bug service called, runs unchanged', { timeout: 600_000 }, async () => {
	const lab = await startQaLab();
	try {
		const { session, runStore, artifactStore } = harness(lab.url);
		const bugsService = fakeBugService();
		const models = simulatedModels();
		await runQaEngine({ session, runStore, record: {}, env: ENV, settings: SETTINGS, modelFetch: models.fetchImpl, artifactStore, fileDomFindings: undefined });
		assert.equal(bugsService.bugs.length, 0, 'nothing filed — default off');
		assert.equal(session.status, 'done');
		assert.equal(session.hybrid.bugFiling, undefined, 'no filing state recorded');
	} finally { await lab.close(); }
});

test('opt-in: verified findings file into the existing bug service with audit trail', { timeout: 600_000 }, async () => {
	const lab = await startQaLab();
	try {
		const { session, runStore, artifactStore } = harness(lab.url);
		const bugsService = fakeBugService();
		const models = simulatedModels();
		const provideBugs = async () => bugsService;
		await runQaEngine({ session, runStore, record: {}, env: ENV, settings: SETTINGS, modelFetch: models.fetchImpl, artifactStore,
			fileDomFindings: provideBugs, priorBugs: async () => [] });
		assert.equal(session.status, 'done');
		// The filing outcome is recorded on the run state.
		assert.ok(session.hybrid.bugFiling, 'filing state present');
		assert.ok(bugsService.bugs.length >= 1, `at least one verified finding filed (got ${bugsService.bugs.length})`);
		// Findings that filed carry the bug reference (audit trail).
		const withBugRef = (session.findings ?? []).filter(f => f.bugRef);
		assert.equal(withBugRef.length, session.hybrid.bugFiling.filed, 'every filed finding carries bugRef');
		for (const finding of withBugRef) {
			assert.ok(finding.bugRef.bugNumber.startsWith('BUG-'));
			assert.equal(finding.bugRef.runId, session.id, 'run id on the reference');
			// Every filed finding is verified: classification verified_violation
			// OR a triage verification probability at/above the filing floor.
			const cls = finding.classification ?? finding.data?.classification;
			const vp = finding.verification?.probability ?? finding.data?.verification?.probability;
			assert.ok(cls === 'verified_violation' || (Number.isFinite(vp) && vp >= 0.85), `filed finding is verified (cls=${cls}, p=${vp})`);
		}
		// Unfiled findings must not be fileable: a finding is fileable only
		// when it is BOTH a DOM/a11y finding AND verified (classification
		// verified_violation or verification probability >= 0.85). A
		// model-verified detector/visual finding is NOT fileable — the
		// Phase 12 brief scopes filing to DOM/a11y findings.
		const unfiled = (session.findings ?? []).filter(f => !f.bugRef);
		for (const finding of unfiled) {
			const cls = finding.classification ?? finding.data?.classification;
			const vp = finding.verification?.probability ?? finding.data?.verification?.probability;
			const verified = cls === 'verified_violation' || (Number.isFinite(vp) && vp >= 0.85);
			const domOrA11y = ['a11y', 'dom'].includes(String(finding.source ?? ''));
			assert.ok(!(verified && domOrA11y && finding.fingerprint), `fileable finding "${finding.title}" (source ${finding.source}) was not filed`);
		}
		// Every created bug has the run link and the fingerprint.
		for (const bug of bugsService.bugs) {
			assert.equal(bug.linkedRunId, session.id);
			assert.ok(bug.fingerprint, 'fingerprint on the bug');
			assert.equal(bug.status, 'open', 'filing never sets resolution — default open');
		}
	} finally { await lab.close(); }
});
