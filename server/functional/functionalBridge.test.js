import { test } from 'node:test';
import assert from 'node:assert/strict';
import { attachFunctionalMonitor, functionalEnabled } from './functionalBridge.js';

test('disabled bridge is null — zero behavioral difference', () => {
	assert.equal(attachFunctionalMonitor({ enabled: false }), null);
});

test('flags default OFF for all three run modes', () => {
	assert.equal(functionalEnabled({}, 'qa'), false);
	assert.equal(functionalEnabled({}, 'sqa'), false);
	assert.equal(functionalEnabled({}, 'founder'), false);
	assert.equal(functionalEnabled({ QASE_QA_FUNCTIONAL_TESTS: 'true' }, 'qa'), true);
	assert.equal(functionalEnabled({ QASE_QA_FUNCTIONAL_TESTS: 'true' }, 'sqa'), false, 'QA flag does not enable SQA');
	assert.equal(functionalEnabled({ QASE_SQA_FUNCTIONAL_TESTS: '1' }, 'sqa'), false, 'only the literal true enables');
});

test('enabled bridge never throws into the run loop', async () => {
	const monitor = attachFunctionalMonitor({
		enabled: true,
		session: { id: 'r', projectId: 'P', activities: [] },
		runStore: { commit: async () => true, addActivity: () => {} },
		browser: { interact: async () => { throw new Error('browser gone'); }, settle: async () => {} },
	});
	const result = await monitor.captureFunctional({ page: { url: () => 'https://x.test/', evaluate: async () => { throw new Error('browser gone'); } } });
	assert.ok(result, 'a failure report is still returned');
	assert.ok(['failed', 'blocked'].includes(result.status), 'honest non-success status');
	assert.ok(String(result.error ?? '').includes('browser gone'), 'failure recorded: ' + String(result.error).slice(0, 80));
	assert.deepEqual(result.summary, { total: 0, passed: 0, failed: 0, blocked: 0, skipped: 0, inconclusive: 0, verifiedDefects: 0, syncFailures: 0, findings: 0, observations: 0 });
});

test('missing page → null, no crash', async () => {
	const monitor = attachFunctionalMonitor({ enabled: true, session: { id: 'r' }, runStore: {} });
	assert.equal(await monitor.captureFunctional({}), null);
});

test('stats aggregate across captured reports', async () => {
	const monitor = attachFunctionalMonitor({
		enabled: true,
		session: { id: 'r', projectId: 'P', activities: [] },
		runStore: { commit: async () => true, addActivity: () => {} },
		browser: { interact: async w => w(), settle: async () => {} },
		options: { inspection: { elements: [] } },
	});
	await monitor.captureFunctional({ page: { url: () => 'https://x.test/' } });
	const stats = monitor.stats();
	assert.equal(stats.runs, 1);
	assert.equal(stats.steps, 0);
});

test('dispose clears state and returns final stats', async () => {
	const monitor = attachFunctionalMonitor({ enabled: true, session: { id: 'r' }, runStore: {} });
	const stats = await monitor.dispose();
	assert.equal(stats.runs, 0);
});
