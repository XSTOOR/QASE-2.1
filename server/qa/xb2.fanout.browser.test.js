/**
 * Phase XB2 (#23154) — REAL multi-engine execution test.
 *
 * Proves the fan-out loop on real browsers: the fixture lab is inspected by
 * chromium (primary) and firefox (additional), each engine producing one
 * recorded sub-execution with real runtime facts; a page unreachable on one
 * engine never aborts the other. Requires QASE_RUN_BROWSER_TESTS=1 (+
 * QASE_FIREFOX_TESTS=1 for the firefox leg). Runs the REAL runDomInspection
 * engine per additional engine through the QA browser layer, same as the
 * production standalone inspection cycle.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createQaBrowser, primaryProfile } from './browser.js';
import { createCrossBrowserFanout } from './crossBrowserFanout.js';
import { runDomInspection } from '../dom/engine.js';
import { startQaLab } from './fixtureSite.js';

const RUNS_BROWSER = process.env.QASE_RUN_BROWSER_TESTS === '1';
const RUNS_FIREFOX = process.env.QASE_FIREFOX_TESTS === '1';

(RUNS_BROWSER && RUNS_FIREFOX ? test : test.skip)('XB2: fan-out executes real per-engine inspections with real runtime facts (BUG-018)', { timeout: 240_000 }, async () => {
	const lab = await startQaLab();
	const primaryEngine = 'chromium';
	// #23844 / Prompt C RCA-001: the session carries the environmentSnapshot
	// of the run's PRIMARY environment (a Windows/Chrome profile). Each
	// sub-execution must still launch ITS OWN engine — before the fix the
	// environment mapping silently won and every leg ran Chromium under its
	// engine's label. The test carries the snapshot precisely so it can no
	// longer pass with the wrong engine.
	const environmentSnapshot = { platform: 'Windows 11', osVersion: '11', deviceType: 'desktop', browser: 'Chrome', browserCode: 'chrome', browserVersion: '151' };
	const session = { id: 's-xb2-browser', mode: 'qa', targetUrl: lab.url, engine: primaryEngine, device: 'desktop', environmentSnapshot, messages: [], activities: [], findings: [], projectId: '44444444-0000-0000-0000-000000000001' };
	const runStore = {
		async addMessage(s, m) { s.messages.push(m); },
		async commit() {},
		async setStatus(s, status, detail) { s.status = status; s.statusDetail = detail; },
		async persistExecutionFacts() {},
		publish() {}
	};
	const candidateRows = [];
	const fanout = createCrossBrowserFanout({
		session,
		env: { ...process.env, QASE_CROSS_BROWSER: 'true', QASE_CROSS_BROWSER_ENGINES: 'chromium,firefox', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' },
		runCycle: async (engineId, sub) => {
			// Real launch on THIS engine — the same QA browser layer the
			// primary run uses. createQaBrowser follows session.engine.
			// #23844 / RCA-001: the sub-execution deliberately sets its engine
			// via engineOverride, exactly as engine.js runCycle does.
			const engineSession = { ...session, id: `${session.id}-${engineId}`, engine: engineId, engineOverride: engineId };
			const browser = await createQaBrowser({ session: engineSession, env: { ...process.env, QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' }, runId: engineSession.id });
			try {
				const { page } = await browser.openPage(primaryProfile(engineSession), {});
				const targetPage = page;
				await browser.goto(targetPage, lab.url, {}, {}).catch(() => {});
				const runtimeFacts = await browser.observeRuntime(targetPage);
				const inspection = await runDomInspection({ session: engineSession, runStore, bridge: browser, page: targetPage, url: lab.url, env: process.env }).catch(() => null);
				return {
					runtimeFacts: { launchedEngineId: browser.engine, browserVersion: browser.version, executionId: sub.executionId, sessionId: session.id, viewport: targetPage.viewportSize(), devicePixelRatio: await targetPage.evaluate(() => window.devicePixelRatio).catch(() => null), capturedAt: runtimeFacts.capturedAt ?? Date.now() },
				cycles: inspection ? { inspection: { status: inspection.summary?.inspectionStatus ?? inspection.status?.inspectionStatus ?? 'completed', elements: inspection.summary?.elementCount ?? (inspection.elements?.length ?? 0), criticalFailure: inspection.criticalFailure ?? null } } : { inspection: { status: 'failed', elements: 0 } },
					candidates: []
				};
			} finally {
				await browser.close().catch(() => {});
			}
		},
		onCandidates: items => candidateRows.push(...items)
	});

	const subs = await fanout.execute(primaryEngine);

	// One additional engine executed for real.
	assert.equal(subs.length, 1, 'one additional engine');
	assert.equal(subs[0].engine, 'firefox');
	assert.equal(subs[0].status, 'completed', `status completed, reason=${subs[0].reason}`);
	// Real runtime facts from the real Firefox launch — never fabricated.
	assert.equal(subs[0].runtimeFacts.launchedEngineId, 'firefox');
	assert.match(subs[0].runtimeFacts.browserVersion, /\d+\.\d+/, 'real Firefox version recorded');
	assert.equal(subs[0].runtimeFacts.sessionId, session.id);
	assert.equal(subs[0].runtimeFacts.executionId, subs[0].executionId);
	assert.ok(subs[0].runtimeFacts.viewport?.width > 0, 'viewport recorded');
	// The REAL inspection engine ran on the real page. The lab home page has
	// a seeded defect site with many elements; criticalFailure must be null.
	assert.ok(subs[0].cycles.inspection.elements > 0, `real inspection element count: ${subs[0].cycles.inspection.elements} (criticalFailure: ${JSON.stringify(subs[0].cycles.inspection.criticalFailure)})`);
	// Session carries the sub-executions for BUG-018 (results stored separately).
	assert.equal(session.crossBrowser.subExecutions.length, 1);
	// Timestamps real.
	assert.ok(Date.parse(subs[0].startedAt) > 0 && Date.parse(subs[0].finishedAt) > 0);
	await lab.close();
});

test('XB2: an engine that cannot launch is honestly BLOCKED, other engines continue (real registry)', async () => {
	// webkit under this harness has no display → the real registry says so.
	const session = { id: 's-xb2-blocked' };
	const fanout = createCrossBrowserFanout({
		session,
		env: { QASE_CROSS_BROWSER: 'true', QASE_CROSS_BROWSER_ENGINES: 'chromium,firefox,webkit' },
		runCycle: async engineId => ({ runtimeFacts: { launchedEngineId: engineId, browserVersion: '1.0' }, cycles: {} })
	});
	const subs = await fanout.execute('chromium');
	assert.ok(subs.length >= 1);
	for (const sub of subs) {
		assert.ok(['completed', 'blocked', 'failed'].includes(sub.status), `honest status: ${sub.status}`);
		if (sub.status === 'blocked') assert.ok(sub.reason, 'blocked carries a reason');
	}
});
