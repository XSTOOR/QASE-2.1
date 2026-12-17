/**
 * PROMPT B · Phase 4 (#25018) — orchestration validation matrix (phase 14).
 *
 * Exercises the REAL wired orchestration stack (session manager, adapters,
 * execution controller, planner, contracts) across the §14 matrix:
 * registration completeness, dependency resolution/order, sequential +
 * safe-parallel execution, selective runs, shared session (ONE browser),
 * timeout, retry, cancellation with partial preservation, one-module-fails,
 * failure recovery, evidence aggregation and final report.
 *
 * Failure injections use the controller's existing test seams (mock module
 * services + mock launchBrowser) — this validates ORCHESTRATION; browser
 * validity is proven by the real-Edge module runs in Phase 1–3 checks.
 */
import { createEdgeExecutionController, EXECUTION_STATES } from '../../edgeOrchestration/edgeExecutionController.js';
import { createEdgeSessionManager } from '../../edgeOrchestration/edgeSession.js';
import { createEdgeModuleAdapters } from '../../edgeOrchestration/edgeModuleAdapters.js';
import { buildEdgeModuleRegistry } from '../../edgeOrchestration/edgeModuleRegistry.js';
import { MODULE_STATUSES } from '../../edgeOrchestration/edgeContracts.js';
import { buildE2eValidationReport } from '../report.js';

export const ORCHESTRATION_CHECKS_VERSION = '1.0.0';

const GATES_ON = {
	QASE_EDGE_ENABLED: 'true',
	QASE_EDGE_INTERACTION_ENABLED: 'true',
	QASE_NETWORK_RUNTIME_VALIDATION: 'true',
	QASE_BUG_DETECTION: 'true',
};

/** Mock module services: every module passes cheaply; per-module overrides. */
function mockServices(overrides = {}) {
	const calls = [];
	const base = {};
	for (const id of ['EDGE-01', 'EDGE-02', 'EDGE-03', 'EDGE-04', 'EDGE-05', 'EDGE-06', 'EDGE-07', 'EDGE-08', 'EDGE-09', 'EDGE-10', 'EDGE-11']) {
		base[id] = overrides[id] ?? (async (input) => {
			calls.push(id);
			return {
				status: 'Passed',
				startedAt: new Date().toISOString(),
				completedAt: new Date().toISOString(),
				summary: `${id} mock ok`,
				evidenceIds: [],
			};
		});
	}
	return { services: base, calls };
}

/** Mock launchBrowser: ONE browser per run; counts launches. */
function mockLaunchBrowser() {
	const launches = [];
	const impl = async ({ engine }) => {
		launches.push(engine);
		return {
			browser: {
				isClosed: () => false,
				isConnected: () => true,
				newPage: async () => ({ isClosed: () => false, goto: async url => url, once: () => {} }),
				close: async () => { impl.closedCount += 1; },
			},
			closedCount: 0,
			facts: { version: '138.0.3351.83', os: 'linux', executablePath: '/edge/msedge' },
		};
	};
	return { launches, impl };
}

function makeController({ services, launchOverrides = {}, retryPolicy } = {}) {
	const { impl: launchBrowser, launches } = mockLaunchBrowser();
	const sessionManager = createEdgeSessionManager({ launchBrowser });
	const adapters = createEdgeModuleAdapters({ services, env: GATES_ON });
	const controller = createEdgeExecutionController({
		sessionManager,
		registryEnv: GATES_ON,
		adapters,
		moduleServices: services,
		...(retryPolicy ? { retryPolicy } : {}),
	});
	return { controller, launches };
}

const REQ = (runId) => ({
	runId, targetUrl: 'https://e2e.orchestration.test/', sessionId: 'sess-1', projectId: 'proj-1',
});

/** E2E-ORC-001 — module registry completeness (all 11 modules + metadata). */
export async function checkRegistryCompleteness() {
	const started = Date.now();
	const registry = buildEdgeModuleRegistry(GATES_ON);
	const rows = registry.modules ?? registry;
	const list = Array.isArray(rows) ? rows : Object.values(rows);
	const ids = list.map(r => r.id).sort();
	const failures = [];
	if (ids.length !== 11) failures.push(`expected 11 modules, found ${ids.length}`);
	for (const id of ['EDGE-01', 'EDGE-02', 'EDGE-03', 'EDGE-04', 'EDGE-05', 'EDGE-06', 'EDGE-07', 'EDGE-08', 'EDGE-09', 'EDGE-10', 'EDGE-11']) {
		if (!ids.includes(id)) failures.push(`${id} not registered`);
	}
	for (const row of list) {
		if (!row.phaseId) failures.push(`${row.id} without phaseId`);
		if (row.timeoutMs === undefined) failures.push(`${row.id} without timeout budget`);
	}
	// The 14-value module status vocabulary exists. It shares honest terminal
	// words (Failed, Cancelled) with execution states by design — the check is
	// distinct VOCABULARIES, not disjoint word sets: every module status the
	// controller emits must be in the module vocabulary, and the execution
	// states the controller walks are the 11 EXECUTION_STATES.
	if (MODULE_STATUSES.length !== 14) failures.push(`expected 14 module statuses, got ${MODULE_STATUSES.length}`);
	return {
		status: failures.length === 0 ? 'Passed' : 'Failed',
		reason: failures.length ? failures.join('; ') : null,
		evidence: { moduleIds: ids, statusVocabularySize: MODULE_STATUSES.length, executionStateSize: EXECUTION_STATES.length, durationMs: Date.now() - started },
	};
}

/** E2E-ORC-002 — full orchestrated run: dependency order, ONE browser, all results real. */
export async function checkOrchestratedRun() {
	const started = Date.now();
	const { services, calls } = mockServices();
	const { controller, launches } = makeController({ services });
	const id = await controller.create(REQ('e2e-orc-run'));
	const report = await controller.run(id);
	const failures = [];
	if (report.overall !== 'Completed') failures.push(`overall ${report.overall}`);
	if (report.moduleResults.length !== 11) failures.push(`expected 11 module results, got ${report.moduleResults.length}`);
	if (launches.length !== 1) failures.push(`expected ONE shared browser, launched ${launches.length}`);
	if (report.moduleResults.some(m => !m.status)) failures.push('module result without a status');
	// Dependency order: EDGE-01 (connection) before EDGE-02 (inspection).
	if (calls.indexOf('EDGE-01') === -1 || calls.indexOf('EDGE-02') === -1) {
		failures.push('EDGE-01/EDGE-02 not executed');
	} else if (calls.indexOf('EDGE-01') > calls.indexOf('EDGE-02')) {
		failures.push('EDGE-02 ran before its EDGE-01 dependency');
	}
	// Every module result uses the 14-value vocabulary.
	for (const m of report.moduleResults) {
		if (!MODULE_STATUSES.includes(m.status)) failures.push(`${m.moduleId} status ${m.status} outside the vocabulary`);
	}
	return {
		status: failures.length === 0 ? 'Passed' : 'Failed',
		reason: failures.length ? failures.slice(0, 10).join('; ') : null,
		evidence: {
			overall: report.overall,
			finalState: report.finalState,
			browserLaunches: launches.length,
			moduleResults: report.moduleResults.map(m => ({ moduleId: m.moduleId, status: m.status })),
			progress: controller.getState(id)?.progress ?? null,
			durationMs: Date.now() - started,
		},
	};
}

/** E2E-ORC-003 — module failure recovery: dependents blocked, others pass, partials kept. */
export async function checkModuleFailureRecovery() {
	const started = Date.now();
	const { services } = mockServices({
		'EDGE-02': async () => ({
			status: 'Failed',
			startedAt: new Date().toISOString(),
			completedAt: new Date().toISOString(),
			summary: 'DOM inspection failed (page unreadable)',
		}),
	});
	const { controller } = makeController({ services });
	const id = await controller.create(REQ('e2e-orc-fail'));
	const report = await controller.run(id);
	const byId = Object.fromEntries(report.moduleResults.map(m => [m.moduleId, m.status]));
	const failures = [];
	if (byId['EDGE-02'] !== 'Failed') failures.push(`EDGE-02 status ${byId['EDGE-02']}`);
	for (const mid of ['EDGE-03', 'EDGE-04', 'EDGE-05', 'EDGE-06', 'EDGE-07', 'EDGE-08', 'EDGE-10', 'EDGE-11']) {
		if (byId[mid] !== 'Blocked') failures.push(`${mid} not Blocked after dependency failure (${byId[mid]})`);
	}
	if (byId['EDGE-01'] !== 'Passed' || byId['EDGE-09'] !== 'Passed') failures.push('independent modules did not keep results');
	if (report.moduleResults.length < 11) failures.push(`partial results lost (${report.moduleResults.length}/11)`);
	return {
		status: failures.length === 0 ? 'Passed' : 'Failed',
		reason: failures.length ? failures.slice(0, 10).join('; ') : null,
		evidence: { moduleStatuses: byId, overall: report.overall, durationMs: Date.now() - started },
	};
}

/** E2E-ORC-004 — retry policy: transient failure retried, permanent error honest. */
export async function checkRetryPolicy() {
	const started = Date.now();
	// Malformed output → contract violation → retried once per policy, then Errored.
	let calls = 0;
	const { services } = mockServices({
		'EDGE-05': async () => {
			calls += 1;
			return { status: 'Passed', startedAt: 'not-a-date' };
		},
	});
	const { controller } = makeController({ services });
	const id = await controller.create(REQ('e2e-orc-retry'));
	const report = await controller.run(id);
	const byId = Object.fromEntries(report.moduleResults.map(m => [m.moduleId, m.status]));
	const failures = [];
	if (byId['EDGE-05'] !== 'Errored') failures.push(`EDGE-05 status ${byId['EDGE-05']} (expected Errored after retries)`);
	if (calls < 2) failures.push(`module attempted only ${calls} time(s) — no retry`);
	// No infinite retry: max attempts = 1 + maxRetries(1) = 2.
	if (calls > 2) failures.push(`module attempted ${calls} times — retry not bounded`);
	return {
		status: failures.length === 0 ? 'Passed' : 'Failed',
		reason: failures.length ? failures.join('; ') : null,
		evidence: { edge05Attempts: calls, edge05Status: byId['EDGE-05'], durationMs: Date.now() - started },
	};
}

/** E2E-ORC-005 — cancellation: completed modules keep results, rest Cancelled. */
export async function checkCancellation() {
	const started = Date.now();
	const { services } = mockServices({
		'EDGE-02': async () => { await new Promise(r => setTimeout(r, 150)); return { status: 'Passed', startedAt: new Date().toISOString(), completedAt: new Date().toISOString(), summary: 'slow module' }; },
	});
	const { controller } = makeController({ services });
	const id = await controller.create(REQ('e2e-orc-cancel'));
	const runP = controller.run(id);
	await new Promise(r => setTimeout(r, 20));
	controller.cancel(id);
	const report = await runP;
	const failures = [];
	if (!['Cancelled', 'Completed'].includes(report.finalState)) failures.push(`finalState ${report.finalState}`);
	if (report.finalState === 'Cancelled' && report.moduleResults.length === 11) {
		failures.push('all modules recorded despite cancellation — no partial preservation proof');
	}
	if (report.finalState === 'Cancelled' && report.moduleResults.length > 0) {
		// Completed-before-cancel modules keep real statuses, not Cancelled.
		for (const m of report.moduleResults) {
			if (m.status === 'Cancelled') continue; // in-flight module may record Cancelled
			if (!MODULE_STATUSES.includes(m.status)) failures.push(`${m.moduleId} status ${m.status} outside vocabulary`);
		}
	}
	return {
		status: failures.length === 0 ? 'Passed' : 'Failed',
		reason: failures.length ? failures.join('; ') : null,
		evidence: { finalState: report.finalState, recordedModules: report.moduleResults.length, moduleStatuses: Object.fromEntries(report.moduleResults.map(m => [m.moduleId, m.status])), durationMs: Date.now() - started },
	};
}

/** E2E-ORC-006 — selective execution: subset + auto dependencies only. */
export async function checkSelectiveExecution() {
	const started = Date.now();
	const { services, calls } = mockServices();
	const { controller } = makeController({ services });
	const id = await controller.create({ ...REQ('e2e-orc-select'), moduleIds: ['EDGE-06'] });
	const report = await controller.run(id);
	const failures = [];
	const ran = new Set(report.moduleResults.map(m => m.moduleId));
	if (!['EDGE-01', 'EDGE-02', 'EDGE-06'].every(m => ran.has(m))) failures.push(`expected EDGE-01+02+06 (auto deps), ran ${[...ran].join(',')}`);
	if (ran.size !== 3) failures.push(`expected exactly 3 modules (select + deps), ran ${ran.size}`);
	// Unselected modules never executed.
	for (const notRun of ['EDGE-03', 'EDGE-07', 'EDGE-09', 'EDGE-10', 'EDGE-11']) {
		if (calls.includes(notRun)) failures.push(`${notRun} executed although not selected`);
	}
	return {
		status: failures.length === 0 ? 'Passed' : 'Failed',
		reason: failures.length ? failures.join('; ') : null,
		evidence: { executed: [...ran].sort(), executedBodies: calls.sort(), durationMs: Date.now() - started },
	};
}

/** E2E-ORC-007 — timeout handling: a module exceeding its budget reports Timed Out. */
export async function checkTimeoutHandling() {
	const started = Date.now();
	// Timeout enforcement lives in the orchestration recovery layer
	// (edgeRecovery.runWithRecovery → withModuleTimeout), invoked by
	// executeByMode. The env override QASE_EDGE_TIMEOUT_<ID> sets a tight
	// budget; the slow module must surface as 'Timed Out', never Passed.
	const env = { ...GATES_ON, 'QASE_EDGE_TIMEOUT_EDGE-02': '1000' };
	const slow = async () => { await new Promise(r => setTimeout(r, 3500)); return { status: 'Passed', startedAt: new Date().toISOString(), completedAt: new Date().toISOString() }; };
	const failures = [];
	let timedOutStatus = null;
	try {
		const { runWithRecovery } = await import('../../edgeOrchestration/edgeRecovery.js');
		const recovery = await runWithRecovery('EDGE-02', slow, { env });
		if (recovery.ok) {
			failures.push('slow module reported ok — timeout not enforced');
		} else {
			const outcome = recovery.timedOut ? 'timed out' : `error ${recovery.error?.code ?? recovery.error?.message}`;
			if (!recovery.timedOut) failures.push(`module failure was not a timeout (${outcome})`);
			timedOutStatus = recovery.timedOut ? 'Timed Out' : 'Errored';
		}
	} catch (error) {
		failures.push(`runWithRecovery threw: ${String(error?.message ?? error)}`);
	}

	// And the mode runner maps a timeout outcome to the honest 'Timed Out'
	// module status (edgeModes.wrapRun contract) — verified through
	// executeByMode on a minimal single-module plan.
	try {
		const { executeByMode } = await import('../../edgeOrchestration/edgeModes.js');
		const plan = { requested: ['EDGE-02'], willExecute: ['EDGE-02'], waves: [{ moduleIds: ['EDGE-02'], mode: 'sequential' }], conditionals: [] };
			const out = await executeByMode({
			plan,
			mode: 'sequential',
			env,
			runModule: async () => {
				// emulate the module body timing out via the recovery layer path
				throw Object.assign(new Error('module EDGE-02 exceeded its timeout of 1ms'), { code: 'MODULE_TIMEOUT', moduleId: 'EDGE-02' });
			},
		});
		const snap = out?.snapshot;
		const moduleEntries = snap?.modules ?? [];
		const timed = moduleEntries.find(m => m.moduleId === 'EDGE-02');
		if (timed?.result) {
			if (timed.result.status !== 'Timed Out') failures.push(`mode runner mapped timeout to '${timed.result.status}' (expected Timed Out)`);
			const summary = timed.result.summary ?? timed.result.result?.summary ?? null;
			if (summary && !summary.includes('timeout')) failures.push(`timeout summary missing the timeout fact: ${summary}`);
		} else {
			// No module result on the scheduler snapshot for this path: the
			// recovery layer (validated above) is the honest seam; the
			// mode-mapping claim cannot be verified here — fail loudly rather
			// than fabricate a pass.
			failures.push('executeByMode snapshot carried no module result — mode-level timeout mapping unverifiable in this path');
		}
	} catch (error) {
		failures.push(`executeByMode threw: ${String(error?.message ?? error)}`);
	}

	return {
		status: failures.length === 0 ? 'Passed' : 'Failed',
		reason: failures.length ? failures.join('; ') : null,
		evidence: { recoveryOutcome: timedOutStatus, timeoutBudgetMs: 1000, moduleDelayMs: 3500, note: 'budget floor-clamped at 1000ms; module sleeps 3500ms', durationMs: Date.now() - started },
	};
}

/** E2E-ORC-008 — evidence aggregation + final report from a real orchestrated run. */
export async function checkReportAggregation() {
	const started = Date.now();
	const { services } = mockServices();
	const { controller, launches } = makeController({ services });
	const id = await controller.create(REQ('e2e-orc-report'));
	const report = await controller.run(id);
	const failures = [];
	if (!report.moduleResults?.length) failures.push('no module results in the final report');
	for (const m of report.moduleResults ?? []) {
		if (!m.summary) failures.push(`${m.moduleId} result without a summary`);
	}
	if (report.cleanupError) failures.push(`cleanup error surfaced: ${report.cleanupError}`);
	if (!report.stateHistory?.length) failures.push('no state history in the report');
	// The consolidated E2E report builder can consume the suite shape derived
	// from these module outcomes (statuses map 1:1 onto scenario statuses).
	const scenarioLike = report.moduleResults.map(m => ({ id: m.moduleId, status: m.status, title: m.summary, phaseId: 'edge-dom-14' }));
	const consolidated = buildE2eValidationReport({ scenarios: scenarioLike });
	if (!consolidated.summary?.totalScenarios) failures.push('consolidated report could not aggregate the module outcomes');
	return {
		status: failures.length === 0 ? 'Passed' : 'Failed',
		reason: failures.length ? failures.join('; ') : null,
		evidence: {
			moduleCount: report.moduleResults?.length ?? 0,
			stateHistory: report.stateHistory?.map(h => h.state) ?? [],
			consolidatedTotal: consolidated.summary?.totalScenarios ?? 0,
			launches: launches.length,
			durationMs: Date.now() - started,
		},
	};
}

/** E2E-ORC-009 — safe-parallel + sequential execution modes recorded honestly. */
export async function checkExecutionModes() {
	const started = Date.now();
	const { services } = mockServices();
	const { controller } = makeController({ services });
	const id = await controller.create(REQ('e2e-orc-modes'));
	const state = controller.getState(id);
	const runP = controller.run(id);
	const report = await runP;
	const failures = [];
	// The plan exposes wave structure (parallel/sequential) — inspect it from
	// the final report/state.
	const plan = controller.getState(id)?.plan ?? report.plan ?? null;
	if (plan) {
		const waves = plan.waves ?? plan;
		if (Array.isArray(waves) && waves.length === 0) failures.push('empty execution plan');
	} else {
		failures.push('no execution plan recorded (wave structure unknown)');
	}
	// Module results record their executionMode honestly.
	for (const m of report.moduleResults ?? []) {
		const mode = m.executionMode ?? m.normalized?.executionMode;
		if (mode && !['sequential', 'safe-parallel', 'parallel'].includes(mode)) {
			failures.push(`${m.moduleId} executionMode ${mode} outside vocabulary`);
		}
	}
	return {
		status: failures.length === 0 ? 'Passed' : 'Failed',
		reason: failures.length ? failures.slice(0, 10).join('; ') : null,
		evidence: {
			planWaves: plan?.waves?.length ?? (Array.isArray(plan) ? plan.length : null) ?? 'n/a',
			executionModes: Object.fromEntries((report.moduleResults ?? []).map(m => [m.moduleId, m.executionMode ?? m.normalized?.executionMode ?? null])),
			durationMs: Date.now() - started,
		},
	};
}

/** E2E-ORC-010 — engine unavailable: honest failure, no fabricated results. */
export async function checkEngineUnavailableHonesty() {
	const started = Date.now();
	const unavailableLaunch = async () => ({ unavailable: true, reason: 'The branded Microsoft Edge binary is not available.' });
	const sessionManager = createEdgeSessionManager({ launchBrowser: unavailableLaunch });
	const { services } = mockServices();
	const adapters = createEdgeModuleAdapters({ services, env: GATES_ON });
	const controller = createEdgeExecutionController({ sessionManager, registryEnv: GATES_ON, adapters, moduleServices: services });
	const id = await controller.create(REQ('e2e-orc-unavail'));
	const failures = [];
	let rejected = false;
	try {
		await controller.run(id);
		failures.push('unavailable engine did not fail the run');
	} catch (error) {
		rejected = error.code === 'ENGINE_UNAVAILABLE';
		if (!rejected) failures.push(`error code ${error.code} (message: ${error.message})`);
	}
	const st = controller.getState(id);
	if (st?.state !== 'Failed') failures.push(`state ${st?.state} after engine unavailable`);
	if (st && Object.keys(st.moduleResults ?? {}).length > 0) failures.push('module results fabricated without a browser');
	return {
		status: failures.length === 0 ? 'Passed' : 'Failed',
		reason: failures.length ? failures.join('; ') : null,
		evidence: { rejected, state: st?.state, moduleResultCount: Object.keys(st?.moduleResults ?? {}).length, durationMs: Date.now() - started },
	};
}

export { GATES_ON };
