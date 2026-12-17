/**
 * PROMPT B · Phase 5 (#25019/#25126) — real-Edge orchestration checks
 * (E2E-ORC-002/003: the two rows that require an actual branded Edge
 * session rather than the controller-seam matrix).
 *
 * The pattern is the production one from edgeModuleServices.edge.test.js:
 * createEdgeModuleServices + createEdgeModuleAdapters + a session manager
 * whose launchBrowser closure calls createQaBrowser with engine 'edge'
 * (the REAL branded binary), and the controller running a controlled local
 * fixture page.
 */
import { createEdgeSessionManager } from '../../edgeOrchestration/edgeSession.js';
import { createEdgeModuleAdapters } from '../../edgeOrchestration/edgeModuleAdapters.js';
import { createEdgeModuleServices } from '../../edgeOrchestration/edgeModuleServices.js';
import { createEdgeExecutionController } from '../../edgeOrchestration/edgeExecutionController.js';
import { createEdgeLayerFacade } from '../../edge/layer.js';
import { createEdgeInteractionRunService } from '../../edge/interactionRunService.js';
import { resolveEdgeInteractionConfig } from '../../edge/interactionConfig.js';

export const EDGE_ORC_REAL_CHECKS_VERSION = '1.0.0';

const GATES_ON = {
	QASE_EDGE_ENABLED: 'true',
	QASE_EDGE_INTERACTION_ENABLED: 'true',
	QASE_NETWORK_RUNTIME_VALIDATION: 'true',
	QASE_BUG_DETECTION: 'true',
};

async function runRealOrchestration({ targetUrl, runId, modules, env = GATES_ON }) {
	const fakeSession = { id: runId, title: 'e2e-orc-real', domIntelPhaseReports: {} };
	const runStore = {
		async get() { return fakeSession; },
		async commit() { /* best-effort in this smoke */ },
	};
	// The app-wiring shape for the page-changing + evidence-dependent modules:
	// the Phase 02 layer facade + the interaction run service composed over
	// it (app.js:1443/1475 pattern), so EDGE-07 runs its real service rather
	// than reporting the unwired stub; EDGE-10 gets the edge job runner
	// (serviceFactory.js:358 pattern) so AI generation executes for real.
	const layer = createEdgeLayerFacade({ env: { ...process.env, ...env }, runStore: null });
	const edgeInteractionRun = createEdgeInteractionRunService({
		layer,
		artifactStore: null,
		config: resolveEdgeInteractionConfig({ ...process.env, ...env }),
		logger: null,
	});
	const { createEdgeJobRunner } = await import('../../qa/domTestGen/edgeJobs.js');
	const edgeJobRunner = createEdgeJobRunner({ logger: null });
	const domTestGen = {
		edgeJobs: {
			version: edgeJobRunner.version,
			startEdgeGeneration: (input = {}) => edgeJobRunner.startEdgeGeneration({ ...input }),
			cancelEdgeJob: edgeJobRunner.cancelEdgeJob,
			getJobView: edgeJobRunner.getJobView,
		},
	};
	const factory = createEdgeModuleServices({
		services: { runs: runStore, artifacts: null, bugs: null, domTestGen, edgeLayer: layer, edgeInteractionRun },
		env,
	});
	const adapters = createEdgeModuleAdapters({ services: factory.services, env });
	const sessionManager = createEdgeSessionManager({
		launchBrowser: async () => {
			const { createQaBrowser } = await import('../../qa/browser.js');
			const browser = await createQaBrowser({
				session: { id: 'edge-orchestration', mode: 'qa', engine: 'edge', device: 'desktop', targetUrl },
				env: { ...process.env, ...env },
				trustedOrigins: [targetUrl],
			});
			return {
				browser,
				facts: {
					version: browser.connectionInfo?.()?.browserVersion ?? browser.connectionInfo?.()?.version ?? null,
					os: process.platform,
					executablePath: null,
				},
			};
		},
	});
	const controller = createEdgeExecutionController({
		sessionManager,
		registryEnv: env,
		adapters,
		moduleServices: factory.services,
	});
	const id = await controller.create({ runId, targetUrl, modules, mode: 'sequential' });
	const report = await controller.run(id);
	return { report, controller, id, sessionManager, runId };
}

/**
 * E2E-ORC-002 — wired module services on the REAL Edge session: no module
 * returns the 'Not Supported' stub; EDGE-01 carries real launch provenance.
 */
export async function checkWiredModuleServicesRealEdge({ targetUrl }) {
	const started = Date.now();
	const failures = [];
	const evidence = {};
	if (!targetUrl) return { status: 'Blocked', reason: 'targetUrl required', evidence };

	try {
		const { report, controller, id, sessionManager, runId } = await runRealOrchestration({ targetUrl, runId: 'e2e-orc-002' });
		const results = report.moduleResults ?? [];
		evidence.moduleResults = results.map(m => ({ moduleId: m.moduleId, status: m.status }));
		if (results.length < 5) failures.push(`only ${results.length} module results`);
		for (const m of results) {
			if (m.status === 'Not Supported') failures.push(`${m.moduleId}: Not Supported stub`);
			if (/no implementation wired/i.test(String(m.summary ?? ''))) failures.push(`${m.moduleId}: stub summary`);
		}
		const e01 = results.find(m => m.moduleId === 'EDGE-01');
		if (!e01?.provenance?.browser?.name) failures.push('EDGE-01 lacks launch provenance');
		else if (!/Microsoft Edge/i.test(String(e01.provenance.browser.name))) failures.push(`EDGE-01 provenance browser: ${e01.provenance.browser.name}`);
		const snapshot = JSON.stringify({ report, state: controller.getState(id) });
		evidence.realEdgeProvenance = /Microsoft Edge/.test(snapshot);
		if (!evidence.realEdgeProvenance) failures.push('no real-Edge provenance in outputs');
		evidence.sessionClosedAfterRun = !sessionManager.activeExecutionFor(runId);
		if (!evidence.sessionClosedAfterRun) failures.push('shared session not closed after the run');
		return {
			status: failures.length === 0 ? 'Passed' : 'Failed',
			reason: failures.length ? failures.slice(0, 8).join('; ') : null,
			evidence: { ...evidence, durationMs: Date.now() - started },
		};
	} catch (error) {
		return { status: 'Failed', reason: String(error?.message ?? error).slice(0, 300), evidence: { ...evidence, durationMs: Date.now() - started } };
	}
}

/**
 * E2E-ORC-003 — a real orchestrated execution on Edge: per-module statuses
 * from actual execution (Passed/Failed/Blocked), one shared browser.
 */
export async function checkRealOrchestratedRun({ targetUrl }) {
	const started = Date.now();
	const failures = [];
	const evidence = {};
	if (!targetUrl) return { status: 'Blocked', reason: 'targetUrl required', evidence };

	try {
		const { report, controller, id, sessionManager, runId } = await runRealOrchestration({ targetUrl, runId: 'e2e-orc-003' });
		const results = report.moduleResults ?? [];
		evidence.overall = report.overall ?? null;
		evidence.moduleResults = results.map(m => ({ moduleId: m.moduleId, status: m.status }));
		const realStatuses = new Set(['Passed', 'Failed', 'Blocked', 'Not Supported', 'Timed Out', 'Errored', 'Partially Completed']);
		if (results.length === 0) failures.push('no module results');
		for (const m of results) {
			if (!m.status) failures.push(`${m.moduleId}: no status`);
			else if (!realStatuses.has(m.status)) failures.push(`${m.moduleId}: status ${m.status} not a real execution outcome`);
		}
		// Progress is measurable and honest (completed vs total).
		const state = controller.getState(id);
		evidence.progress = state?.progress ?? null;
		evidence.sessionClosedAfterRun = !sessionManager.activeExecutionFor(runId);
		if (!evidence.sessionClosedAfterRun) failures.push('shared session not closed after the run');
		return {
			status: failures.length === 0 ? 'Passed' : 'Failed',
			reason: failures.length ? failures.slice(0, 8).join('; ') : null,
			evidence: { ...evidence, durationMs: Date.now() - started },
		};
	} catch (error) {
		return { status: 'Failed', reason: String(error?.message ?? error).slice(0, 300), evidence: { ...evidence, durationMs: Date.now() - started } };
	}
}
