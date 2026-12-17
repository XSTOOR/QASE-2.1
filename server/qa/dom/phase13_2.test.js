import test from 'node:test';
import assert from 'node:assert/strict';
import { attachDomIntelligenceMonitor, moduleOutcomeFromReport } from '../../domIntelligence/domIntelligenceBridge.js';

/** Test seam: build a monitor whose orchestrator is enabled for one module. */
function buildMonitor({ modules = ['accessibility'], commit } = {}) {
	const env = { QASE_DOM_ENGINE: 'true', QASE_QA_ACCESSIBILITY_ANALYSIS: 'true' };
	if (modules.includes('inspection')) env.QASE_QA_DOM_INSPECTION = 'true';
	const session = { id: 'run-test' };
	const runStore = {
		commit: commit ?? (() => Promise.resolve()),
	};
	const monitor = attachDomIntelligenceMonitor({ mode: 'qa', session, runStore, browser: null, env });
	return { monitor, session, runStore };
}

test('phaseCompleted streams the module summary through runStore.commit (live SSE channel)', async () => {
	const commits = [];
	const { monitor, session } = buildMonitor({
		commit: (s, kind, payload) => { commits.push({ s, kind, payload }); return Promise.resolve(); }
	});
	await monitor.init();
	await monitor.phaseCompleted('accessibility', {
		status: 'completed',
		summary: { violations: 2, incomplete: 1, passes: 20, custom: 1 },
		findings: [{ id: 'f1' }, { id: 'f2' }],
		evidenceIds: []
	});
	assert.equal(commits.length, 1);
	assert.equal(commits[0].kind, 'hybrid.state');
	const streamed = commits[0].payload.domIntelligence;
	assert.ok(streamed, 'domIntelligence projection present in the streamed state');
	const a11y = streamed.modules.find(m => m.id === 'accessibility');
	assert.ok(a11y, 'accessibility module row present');
	assert.equal(a11y.status, 'completed');
	// The streamed row carries the real reason when the orchestrator has one.
	assert.ok(typeof a11y.reason === 'string' || a11y.reason === null);
	// session.domIntelligence is populated live (not only at finish()).
	assert.ok(session.domIntelligence.modules.some(m => m.id === 'accessibility' && m.status === 'completed'));
});

test('phaseCompleted never throws when runStore.commit fails (live status is best-effort)', async () => {
	const { monitor, session } = buildMonitor({
		commit: () => Promise.reject(new Error('store down'))
	});
	await monitor.init();
	await monitor.phaseCompleted('accessibility', { status: 'completed', summary: {}, findings: [] });
	// No rejection: the module outcome itself still recorded.
	assert.ok(session.domIntelligence.modules.some(m => m.id === 'accessibility'));
});

test('phaseCompleted is deduplicated per module (no duplicate progress events)', async () => {
	const commits = [];
	const { monitor } = buildMonitor({
		commit: (s, kind, payload) => { commits.push({ kind, payload }); return Promise.resolve(); }
	});
	await monitor.init();
	await monitor.phaseCompleted('accessibility', { status: 'completed', summary: {}, findings: [] });
	await monitor.phaseCompleted('accessibility', { status: 'completed', summary: {}, findings: [] });
	assert.equal(commits.length, 1, 'second phaseCompleted for the same module is a no-op');
});

test('phaseCompleted ignores modules not enabled in the orchestrator config', async () => {
	const commits = [];
	const { monitor } = buildMonitor({
		commit: (s, kind, payload) => { commits.push({ kind, payload }); return Promise.resolve(); }
	});
	await monitor.init();
	await monitor.phaseCompleted('dynamic', { status: 'completed', summary: {}, findings: [] });
	assert.equal(commits.length, 0);
});

test('moduleOutcomeFromReport maps phase summaries to honest check counts', () => {
	const outcome = moduleOutcomeFromReport('accessibility', {
		status: 'completed',
		summary: { violations: 3, incomplete: 2, passes: 10, custom: 0 },
		findings: [1, 2, 3]
	});
	assert.deepEqual(outcome.checks, { total: 15, passed: 10, failed: 5, skipped: 0 });
	assert.equal(outcome.status, 'completed');
	// No report → honest skipped, never invented counts.
	const empty = moduleOutcomeFromReport('accessibility', null);
	assert.equal(empty.status, 'skipped');
	assert.deepEqual(empty.checks, { total: 0, passed: 0, failed: 0, skipped: 0 });
	assert.match(empty.limitations[0], /no report produced/);
});
