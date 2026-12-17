// Phase 6.3 (#24941): regression test — one finding, one publish.
// The merge-era defect pushed each finding into `published` TWICE (a
// withTraceability copy before classification AND the plain object after),
// so buildReport counted 2 findings for 1 real defect and the Plan/Results
// counts could not reconcile. This test runs a minimal scoped navigation run
// with the seeded Contact→/about defect and asserts:
//   1. exactly ONE finding row in session.findings
//   2. the report's findings count equals that row count
//   3. the finding carries the UCB-03 traceability block (runId, browser)
//      — proving the fix kept the decoration, just single-published.
import test from 'node:test';
import assert from 'node:assert/strict';
import { runQaEngine } from './engine.js';
import { qaModelSettings } from './models.js';
import { startQaLab } from './fixtureSite.js';
import { createArtifactStore } from '../artifactStore.js';
import { rmSync } from 'node:fs';

test('one finding publishes once — report counts reconcile (#24941)', { timeout: 180000 }, async () => {
	const ENV = { ...process.env, NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1',
		QASE_QA_MAX_MINUTES: '3', QASE_QA_MAX_PAGES: '12', QASE_QA_VIEWPORT_PAGES: '1',
		QASE_QA_INTERACTION_PAGES: '0', QASE_QA_EXPLORE_STEPS: '2', QASE_QA_ASK_CREDENTIALS: 'false',
		QASE_QA_JOURNEYS: '0', QASE_QA_UI_SCREENS: '2', QASE_QA_VISUAL_SHOTS: '0',
		QASE_QA_NAVIGATION_PAGES: '2', QASE_QA_NAVIGATION_LINKS_PER_PAGE: '6' };
	const lab = await startQaLab();
	try {
		const session = { id: 'qa-once-' + Math.random().toString(16).slice(2), mode: 'qa', targetUrl: lab.url + 'navlab', engine: 'chromium', device: 'desktop',
			messages: [], activities: [], findings: [], todos: [],
			qaAuth: { authorized: true }, selectedTests: ['navigation'], scopeSelection: ['navigation'] };
		const runStore = { async commit() {}, async addMessage(s, m) { s.messages.push(m); }, async addActivity(s, a) { s.activities.push(a); return a; }, async updateActivity(s, id, p) { Object.assign(s.activities.find(i => i.id === id) ?? {}, p); }, async setStatus(s, st) { s.status = st; }, publish() {} };
		rmSync(new URL('./.qase-once-art', import.meta.url).pathname, { recursive: true, force: true });
		const artifactStore = createArtifactStore({ root: new URL('./.qase-once-art', import.meta.url).pathname });
		await runQaEngine({ session, runStore, record: {}, signal: new AbortController().signal, env: ENV, settings: qaModelSettings({}, {}), artifactStore });
		const findings = session.findings ?? [];
		const report = session.report ?? {};
		assert.ok(findings.length > 0, 'the scoped run must publish findings');
		// 1. counts reconcile — the merge-era double-publish made report.findings
		//    count 2 for every 1 real finding row.
		assert.equal(report.findings, findings.length, `report.findings (${report.findings}) must equal session.findings (${findings.length})`);
		assert.equal(Object.values(report.bySeverity ?? {}).reduce((a, b) => a + b, 0), findings.length, 'bySeverity totals must equal the finding row count');
		// 1b. no duplicate finding rows (double-publish symptom)
		const ids = findings.map(f => f.id ?? f.title);
		assert.equal(new Set(ids).size, ids.length, 'every finding row is unique');
		// 2. the seeded defect appears EXACTLY once
		const mismatches = findings.filter(f => f.detector === 'navigation.destination_mismatch');
		assert.equal(mismatches.length, 1, `exactly one destination_mismatch finding (got ${mismatches.length})`);
		// 3. the traceability block survived the single publish
		const trace = mismatches[0].traceability;
		assert.ok(trace?.runId === session.id, 'finding carries traceability.runId');
		assert.ok(trace?.browser, 'finding carries traceability.browser');
	} finally {
		await lab.close();
		rmSync(new URL('./.qase-once-art', import.meta.url).pathname, { recursive: true, force: true });
	}
});
