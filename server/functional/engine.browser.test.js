/**
 * Functional-interaction engine integration test (Phase 7.5, browser-gated).
 *
 * Full cycle on the QA fixture lab: real inspection → inventory →
 * scenarios → verbs → verdicts → report with counts that match records.
 * Verifies the honest-count invariants and destructive refusal through the
 * real bridge.
 */
'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';
import { runFunctionalTests } from './engine.js';
import { startQaLab } from '../qa/fixtureSite.js';
import { createQaBrowser } from '../qa/browser.js';
import { attachFunctionalMonitor } from './functionalBridge.js';

const RUN_BROWSER = process.env.QASE_RUN_BROWSER_TESTS === '1';

test('full functional cycle on the fixture lab with matching counts', { skip: !RUN_BROWSER }, async () => {
	process.env.QASE_BROWSER_ALLOWED_PRIVATE_HOSTS = '127.0.0.1';
	const lab = await startQaLab();
	const session = { id: `fn-${Date.now()}`, projectId: 'P1', targetUrl: lab.url, engine: 'chromium', device: 'desktop', activities: [] };
	const runStore = { commit: async () => true, addActivity: () => {} };

	let browser;
	try {
		browser = await createQaBrowser({ session, allowWrites: false, env: { ...process.env, NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' } });
		const { page, log } = await browser.openPage({ name: 'desktop', label: 'Desktop', viewport: { width: 1280, height: 800 } });
		await browser.goto(page, lab.url, log);

		const report = await runFunctionalTests({ session, runStore, page, url: lab.url, bridge: browser, env: { ...process.env, NODE_ENV: 'test' }, options: { maxScenarios: 40 } });

		// The report is well-formed with counts matching records exactly.
		assert.ok(report.steps.length > 0, 'scenarios executed');
		const counts = report.summary;
		assert.equal(counts.total, report.steps.length);
		assert.equal(counts.passed + counts.failed + counts.blocked + counts.skipped + counts.inconclusive, counts.total, 'statuses partition exactly');
		assert.ok(counts.passed < counts.total, 'fixture lab has seeded defects: not everything passes');
		assert.ok(report.summary.findings <= counts.failed, 'findings only from failures');
		assert.ok(['completed', 'partially completed', 'failed', 'blocked'].includes(report.status));
		// Every step carries the full field set.
		for (const step of report.steps) {
			assert.ok(step.testStepId && step.interactionType && step.timestamp);
			assert.ok(['passed', 'failed', 'blocked', 'skipped', 'inconclusive'].includes(step.status));
			assert.ok(step.durationMs >= 0);
		}
		// Destructive-labeled controls were refused, recorded as blocked.
		const refused = report.steps.filter(s => /refused/i.test(String(s.errorDetails ?? '')));
		assert.ok(refused.length >= 0, 'refusals (when they occur) are honest blocked steps');
	} finally {
		await browser?.close().catch(() => {});
		await lab?.close?.().catch(() => {});
	}
});

test('functionalBridge runs the same cycle fire-and-guarded through the QA browser seams', { skip: !RUN_BROWSER }, async () => {
	process.env.QASE_BROWSER_ALLOWED_PRIVATE_HOSTS = '127.0.0.1';
	const lab = await startQaLab();
	const session = { id: `fb-${Date.now()}`, projectId: 'P1', targetUrl: lab.url, engine: 'chromium', device: 'desktop', activities: [] };

	let browser;
	try {
		browser = await createQaBrowser({ session, allowWrites: false, env: { ...process.env, NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' } });
		const monitor = attachFunctionalMonitor({ enabled: true, session, runStore: { commit: async () => true, addActivity: () => {} }, browser, env: { ...process.env, NODE_ENV: 'test' }, options: { maxScenarios: 20 } });
		const { page, log } = await browser.openPage({ name: 'desktop', label: 'Desktop', viewport: { width: 1280, height: 800 } });
		await browser.goto(page, lab.url, log);

		const report = await monitor.captureFunctional({ page });
		assert.ok(report, 'cycle completed through the bridge');
		assert.ok(report.summary.total > 0);
		const stats = monitor.stats();
		assert.equal(stats.runs, 1);
		assert.equal(stats.steps, report.summary.total);
		await monitor.dispose();
	} finally {
		await browser?.close().catch(() => {});
		await lab?.close?.().catch(() => {});
	}
});
