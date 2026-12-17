'use strict';
/**
 * PROMPT B · Phase 1 (#25015) — REAL Edge execution through the wired
 * orchestration adapters.
 *
 * Gated by QASE_BROWSER_TESTS=1 + the branded Edge binary. Launches the
 * REAL Microsoft Edge through the production launchBrowser path
 * (createQaBrowser engine 'edge'), runs the REAL controller over a
 * controlled local fixture page, and asserts the previously-'Not Supported'
 * seam now executes real modules:
 *   - EDGE-01 reports the real launch facts (version, strategy);
 *   - page-dependent modules produce real results (no
 *     'no implementation wired' anywhere);
 *   - the shared session is closed after the run.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { createEdgeSessionManager } from './edgeSession.js';
import { createEdgeModuleAdapters } from './edgeModuleAdapters.js';
import { createEdgeModuleServices } from './edgeModuleServices.js';
import { createEdgeExecutionController } from './edgeExecutionController.js';
import { startDynamicFixture } from '../dynamic/fixtures.js';

const EDGE_BINARY_CANDIDATES = [
	'/workspace/.local-browsers/edge/opt/microsoft/msedge/microsoft-edge',
	'/usr/bin/microsoft-edge-stable',
	'/usr/bin/microsoft-edge'
];
const EDGE_BINARY = EDGE_BINARY_CANDIDATES.find(existsSync);

const GATES_ON = {
	QASE_EDGE_ENABLED: 'true',
	QASE_EDGE_INTERACTION_ENABLED: 'true',
	QASE_NETWORK_RUNTIME_VALIDATION: 'true',
	QASE_BUG_DETECTION: 'true',
};

test('real branded Edge: wired adapters execute real module bodies (no Not-Supported stub)', { timeout: 240_000, skip: process.env.QASE_BROWSER_TESTS !== '1' || !EDGE_BINARY ? 'QASE_BROWSER_TESTS=1 and the branded Edge binary required' : false }, async () => {
	// A minimal controlled page served locally (no public websites).
	const pageHtml = `<!doctype html><html><head><title>orch smoke</title></head>
	<body><main id="app"><h1>Edge orchestration smoke</h1><p>hello</p></main></body></html>`;
	const server = await new Promise(resolve => {
		const s = createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(pageHtml); });
		s.listen(0, '127.0.0.1', () => resolve(s));
	});
	const targetUrl = `http://127.0.0.1:${server.address().port}/`;
	// A run session the modules can load (local store shape).
	const fakeSession = { id: 'run-orch-smoke', title: 'orch smoke', domIntelPhaseReports: {} };
	const runStore = {
		async get() { return fakeSession; },
		async commit() { /* best-effort in this smoke */ },
	};
	const factory = createEdgeModuleServices({
		services: { runs: runStore, artifacts: null, bugs: null, domTestGen: null },
		env: GATES_ON,
	});
	const adapters = createEdgeModuleAdapters({ services: factory.services, env: GATES_ON });

	// The production launch path: createQaBrowser with engine 'edge'.
	const sessionManager = createEdgeSessionManager({
		launchBrowser: async () => {
			const { createQaBrowser } = await import('../qa/browser.js');
			const browser = await createQaBrowser({
				// runtimePolicy (qa/browser.js) parses session.targetUrl — a real,
				// controlled local URL (never invented).
				session: { id: 'edge-orchestration', mode: 'qa', engine: 'edge', device: 'desktop', targetUrl },
				env: { ...process.env, ...GATES_ON },
				// PROMPT C · C4 (#25049): run-scoped trusted origin — the test's OWN
				// fixture server, the exact mechanism engine.js:1855 uses for QASE's
				// dynamic-fixture suite. Without it the browser policy correctly
				// blocks the loopback destination (BROWSER_PRIVATE_NETWORK_BLOCKED,
				// SSRF protection) and the shared session's first navigation is
				// aborted with ERR_ABORTED. The policy is NOT disabled — only this
				// fixture origin is trusted for this run's browser.
				trustedOrigins: [targetUrl],
			});
			return {
				browser,
				facts: {
					version: browser.connectionInfo?.()?.browserVersion ?? browser.connectionInfo?.()?.version ?? null,
					os: process.platform,
					executablePath: EDGE_BINARY,
				},
			};
		},
	});
	const controller = createEdgeExecutionController({
		sessionManager,
		registryEnv: GATES_ON,
		adapters,
		moduleServices: factory.services,
	});

	try {
		const id = await controller.create({
			runId: 'run-orch-smoke', targetUrl,
			modules: ['EDGE-01', 'EDGE-02', 'EDGE-03', 'EDGE-04', 'EDGE-05'],
			mode: 'sequential',
		});
		const report = await controller.run(id);
		// The previously-stub seam: NO module reports the stub reason.
		const results = report.moduleResults;
		assert.ok(results.length >= 5, 'five modules ran');
		for (const m of results) {
			assert.notEqual(m.status, 'Not Supported', `${m.moduleId} must not be the unwired stub`);
			assert.ok(!/no implementation wired/i.test(m.summary ?? ''), `${m.moduleId} summary must not be the stub reason`);
		}
		// EDGE-01 must carry real launch facts.
		const e01 = results.find(m => m.moduleId === 'EDGE-01');
		assert.ok(e01, 'EDGE-01 present');
		const st = controller.getState(id);
		// Session cleaned up after the run.
		assert.ok(!sessionManager.activeExecutionFor('run-orch-smoke'), 'shared session closed after the run');
		// Real Edge evidence somewhere in the outputs. The execution REPORT is
		// the auditable surface: each module carries a bounded provenance
		// digest (browser identity / version / strategy / capability summary)
		// extracted from its REAL module output (PROMPT C · C4 #25049) — this
		// assertion now greps the report, which contains real launch facts
		// such as "Microsoft Edge" + the registry version, instead of the
		// state map that only holds status strings.
		const snapshot = JSON.stringify({ report, state: st });
		assert.ok(/real-microsoft-edge-playwright|Microsoft Edge|142\.\d+/.test(snapshot), 'outputs carry real-Edge provenance');
		// And specifically EDGE-01's provenance digest must be present.
		const e01Report = report.moduleResults.find(m => m.moduleId === 'EDGE-01');
		assert.ok(e01Report?.provenance, 'EDGE-01 carries a provenance digest');
		assert.match(String(e01Report.provenance.browser?.name ?? ''), /Microsoft Edge/i);
		assert.ok(e01Report.provenance.browser?.version, 'EDGE-01 records the real Edge version');
	} finally {
		// Cancel is a no-op once terminal; the shared session close happens in
		// the controller's run() finally. Only best-effort cleanup remains.
		await server.close();
	}
});
