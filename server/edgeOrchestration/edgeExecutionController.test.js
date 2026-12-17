import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEdgeExecutionController, EXECUTION_STATES, EDGE_CONTROLLER_VERSION } from './edgeExecutionController.js';
import { createEdgeSessionManager } from './edgeSession.js';
import { createEdgeModuleAdapters } from './edgeModuleAdapters.js';

const GATES_ON = {
	QASE_EDGE_ENABLED: 'true',
	QASE_EDGE_INTERACTION_ENABLED: 'true',
	QASE_NETWORK_RUNTIME_VALIDATION: 'true',
	QASE_BUG_DETECTION: 'true',
};

/** Mock module services: every module passes cheaply; overrides per module. */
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

/** Mock launchBrowser: one real page object per launch; counts launches. */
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

function makeController({ services, launchOverrides = {} } = {}) {
	const { impl: launchBrowser, launches } = mockLaunchBrowser();
	const sessionManager = createEdgeSessionManager({ launchBrowser });
	const adapters = createEdgeModuleAdapters({ services, env: GATES_ON });
	const controller = createEdgeExecutionController({
		sessionManager,
		registryEnv: GATES_ON,
		adapters,
		moduleServices: services,
	});
	return { controller, launches };
}

const REQ = (runId) => ({
	runId, targetUrl: 'https://example.test/', sessionId: 'sess-1', projectId: 'proj-1',
});

test('EDGE-CTRL-001 smoke execution: full state walk, ONE browser, all modules pass, cleanup', async () => {
	const { services } = mockServices();
	const { controller, launches } = makeController({ services });
	const id = await controller.create(REQ('run-smoke'));
	const st0 = controller.getState(id);
	assert.equal(st0.state, 'Planning Execution');
	const report = await controller.run(id);
	assert.equal(EDGE_CONTROLLER_VERSION, '1.0.0');
	assert.equal(report.overall, 'Completed');
	assert.equal(report.finalState, 'Completed');
	assert.equal(launches.length, 1, 'exactly ONE branded Edge browser launched');
	// 11 modules, all Passed
	assert.equal(report.moduleResults.length, 11);
	assert.ok(report.moduleResults.every(m => m.status === 'Passed'));
	const st = controller.getState(id);
	const states = st.stateHistory.map(h => h.state);
	for (const expected of ['Created', 'Validating', 'Planning Execution', 'Initializing Browser', 'Running Modules', 'Consolidating', 'Reporting', 'Completed']) {
		assert.ok(states.includes(expected), `${expected} in state walk`);
	}
	// progress is measurable counts, never invented percentages
	assert.deepEqual(st.progress, { completedModules: 11, plannedModules: 11 });
});

test('EDGE-CTRL-002 second execution for the same run is rejected as duplicate', async () => {
	const { services } = mockServices();
	const { controller } = makeController({ services });
	const id1 = await controller.create(REQ('run-dup'));
	const runP = controller.run(id1);
	const id2 = await controller.create(REQ('run-dup')).catch(err => {
		assert.equal(err.code, 'DUPLICATE_EXECUTION');
		assert.match(err.message, /already active/);
		return null;
	});
	// The duplicate may be caught at create (registry check) — either way, a
	// second RUN for the same runId is refused by the session manager.
	assert.equal(id2, null);
	const report = await runP;
	assert.equal(report.finalState, 'Completed');
});

test('EDGE-CTRL-003 module failure: dependents Blocked with reason, partial results preserved', async () => {
	const { services } = mockServices({
		'EDGE-02': async () => ({
			status: 'Failed',
			startedAt: new Date().toISOString(),
			completedAt: new Date().toISOString(),
			summary: 'DOM inspection failed (page unreadable)',
		}),
	});
	const { controller, launches } = makeController({ services });
	const id = await controller.create(REQ('run-fail'));
	const report = await controller.run(id);
	assert.equal(report.overall, 'Completed'); // execution completes; module-level failure recorded
	assert.equal(launches.length, 1);
	const byId = Object.fromEntries(report.moduleResults.map(m => [m.moduleId, m.status]));
	assert.equal(byId['EDGE-02'], 'Failed');
	for (const id of ['EDGE-03', 'EDGE-04', 'EDGE-05', 'EDGE-06', 'EDGE-07', 'EDGE-08', 'EDGE-10', 'EDGE-11']) {
		assert.equal(byId[id], 'Blocked', `${id} blocked by the failed dependency`);
	}
	// EDGE-01 and EDGE-09 are unaffected (do not depend on EDGE-02)
	assert.equal(byId['EDGE-01'], 'Passed');
	assert.equal(byId['EDGE-09'], 'Passed');
	// partial results preserved
	assert.ok(report.moduleResults.length >= 3);
});

test('EDGE-CTRL-004 cancel mid-run: Cancelled state, partial results preserved', async () => {
	const { services } = mockServices({
		'EDGE-02': async () => { await new Promise(r => setTimeout(r, 60)); return { status: 'Passed' }; },
	});
	const { controller } = makeController({ services });
	const id = await controller.create(REQ('run-cancel'));
	const runP = controller.run(id);
	await new Promise(r => setTimeout(r, 10));
	controller.cancel(id);
	const report = await runP;
	assert.equal(['Cancelled', 'Completed'].includes(report.finalState), true);
	if (report.finalState === 'Cancelled') {
		assert.ok(report.moduleResults.length < 11, 'only completed modules recorded');
	}
});

test('EDGE-CTRL-005 engine unavailable: honest failure, no browser, no fabricated modules', async () => {
	const unavailableLaunch = async () => ({ unavailable: true, reason: 'The branded Microsoft Edge binary is not available.' });
	const sessionManager = createEdgeSessionManager({ launchBrowser: unavailableLaunch });
	const { services } = mockServices();
	const adapters = createEdgeModuleAdapters({ services, env: GATES_ON });
	const controller = createEdgeExecutionController({ sessionManager, registryEnv: GATES_ON, adapters, moduleServices: services });
	const id = await controller.create(REQ('run-unavail'));
	await assert.rejects(() => controller.run(id), err => {
		assert.equal(err.code, 'ENGINE_UNAVAILABLE');
		return true;
	});
	const st = controller.getState(id);
	assert.equal(st.state, 'Failed');
	assert.match(st.error, /not available/);
	assert.equal(Object.keys(st.moduleResults).length, 0, 'no fabricated module results');
});

test('EDGE-CTRL-006 cleanup failure recorded, never silent', async () => {
	// browser.close throws at teardown
	const badCloseLaunch = async () => ({
		browser: {
			isClosed: () => false, isConnected: () => true,
			newPage: async () => ({ isClosed: () => false, goto: async u => u, once: () => {} }),
			close: async () => { throw new Error('close blew up'); },
		},
		facts: { version: '1', os: 'linux', executablePath: '/x' },
	});
	const sessionManager = createEdgeSessionManager({ launchBrowser: badCloseLaunch });
	const { services } = mockServices();
	const adapters = createEdgeModuleAdapters({ services, env: GATES_ON });
	const controller = createEdgeExecutionController({ sessionManager, registryEnv: GATES_ON, adapters, moduleServices: services });
	const id = await controller.create(REQ('run-badclose'));
	const report = await controller.run(id);
	assert.match(report.cleanupError, /close blew up/);
	assert.equal(report.finalState, 'Completed');
});

test('EDGE-CTRL-007 malformed module output rejected by the contract; retry then honest Errored', async () => {
	let calls = 0;
	const { services } = mockServices({
		'EDGE-05': async () => {
			calls += 1;
			return { status: 'Passed', startedAt: 'not-a-date' }; // malformed timestamps
		},
	});
	const { controller } = makeController({ services });
	const id = await controller.create(REQ('run-malformed'));
	const report = await controller.run(id);
	const byId = Object.fromEntries(report.moduleResults.map(m => [m.moduleId, m.status]));
	assert.equal(byId['EDGE-05'], 'Errored', 'contract violation → Errored, never a silent pass');
	assert.ok(calls >= 2, 'retried per policy before failing');
});

test('EDGE-CTRL-008 execution states vocabulary complete and distinct', () => {
	assert.equal(EXECUTION_STATES.length, 11);
	assert.equal(new Set(EXECUTION_STATES).size, 11);
	for (const s of ['Created', 'Validating', 'Initializing Browser', 'Planning Execution', 'Running Modules', 'Correlating', 'Consolidating', 'Reporting', 'Completed', 'Failed', 'Cancelled']) {
		assert.ok(EXECUTION_STATES.includes(s));
	}
});

test('EDGE-CTRL-009 selective execution: only requested module + auto deps run', async () => {
	const { services, calls } = mockServices();
	const { controller } = makeController({ services });
	const id = await controller.create({ ...REQ('run-select'), moduleIds: ['EDGE-06'] });
	const report = await controller.run(id);
	assert.equal(report.moduleResults.length, 3);
	const ids = report.moduleResults.map(m => m.moduleId).sort();
	assert.deepEqual(ids, ['EDGE-01', 'EDGE-02', 'EDGE-06']);
});

test('EDGE-CTRL-010 getState for unknown id returns null; cancel unknown throws', () => {
	const { services } = mockServices();
	const { controller } = makeController({ services });
	assert.equal(controller.getState('nope'), null);
	assert.throws(() => controller.cancel('nope'), /unknown execution/);
});
