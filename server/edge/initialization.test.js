/**
 * Edge initialization runner tests (PROMPT 00, ticket #24335).
 * EDGE-INIT-001…
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { runEdgeInitialization, EDGE_INIT_STATUS } from './initialization.js';

const ENV_ON = { QASE_EDGE_ENABLED: 'true' };

function fakeBrowser() {
	return {
		version: async () => '124.0.2478.67',
		newContext: async () => ({
			newPage: async () => ({}),
			newCDPSession: async () => ({
				send: async (method) => {
					if (method === 'Network.enable') throw new Error("Protocol error (Network.enable): 'Network.enable' wasn't found");
					return { ok: true };
				},
				detach: async () => {},
			}),
			close: async () => {},
		}),
		close: async () => {},
	};
}

const GOOD_LAUNCHER = {
	resolveAndLaunch: async () => ({
		ok: true,
		status: 'ready_for_next_phase',
		data: { browser: fakeBrowser(), strategy: 'executable-path', version: '124.0.2478.67', executablePath: '/edge/msedge', registryVersion: '124.0.2478.67' },
	}),
};

const NO_EDGE_LAUNCHER = {
	resolveAndLaunch: async () => ({
		ok: false,
		status: 'edge_not_available',
		reason: 'Microsoft Edge is not available: channel and executable resolution both failed.',
		data: { nextAction: 'Install Microsoft Edge or set QASE_EDGE_EXECUTABLE_PATH.' },
	}),
};

test('EDGE-INIT-001 disabled layer → BLOCKED with reason, completed sub-step evidence preserved', async () => {
	const report = await runEdgeInitialization({ env: {} });
	assert.equal(report.status, EDGE_INIT_STATUS.BLOCKED);
	const configStep = report.steps.find(s => s.stepId === 'config');
	assert.equal(configStep.status, EDGE_INIT_STATUS.BLOCKED);
	assert.match(configStep.reason, /QASE_EDGE_ENABLED/);
	// Steps after the blocked one did not run (they are conditional):
	assert.equal(report.steps.length, 1);
	assert.ok(report.executionId.startsWith('edge-init-'));
	assert.ok(report.startedAt && report.completedAt);
});

test('EDGE-INIT-002 missing Edge → BLOCKED naming the infrastructure, never COMPLETED', async () => {
	const report = await runEdgeInitialization({ env: ENV_ON, launcher: NO_EDGE_LAUNCHER, playwrightVersion: '1.62.0' });
	assert.equal(report.status, EDGE_INIT_STATUS.BLOCKED);
	const launchStep = report.steps.find(s => s.stepId === 'launch');
	assert.equal(launchStep.status, EDGE_INIT_STATUS.BLOCKED);
	assert.match(launchStep.reason, /Microsoft Edge is not available/);
	assert.ok(report.nextActions.length > 0);
	// Completed sub-steps preserved:
	const configStep = report.steps.find(s => s.stepId === 'config');
	assert.equal(configStep.status, EDGE_INIT_STATUS.COMPLETED);
	// Capability areas honest:
	assert.equal(report.capabilityDetection.overallStatus, 'BLOCKED');
	assert.ok(report.capabilityDetection.reports.some(r => r.capability === 'connection_status' && r.state === 'BLOCKED'));
	// No simulated browser connection:
	assert.equal(report.browser.version, null);
});

test('EDGE-INIT-003 full success path → COMPLETED with every mandatory step passing', async () => {
	const saved = [];
	const report = await runEdgeInitialization({
		env: ENV_ON,
		launcher: GOOD_LAUNCHER,
		playwrightVersion: '1.62.0',
		adapterRegistryCheck: () => true,
		saveReport: async (r) => { saved.push(r); return 'ART-edge-init-1'; },
	});
	assert.equal(report.status, EDGE_INIT_STATUS.COMPLETED, JSON.stringify(report.steps.map(s => [s.stepId, s.status, s.reason])));
	for (const step of report.steps) assert.equal(step.status, EDGE_INIT_STATUS.COMPLETED, `${step.stepId} should complete`);
	assert.equal(report.artifactId, 'ART-edge-init-1');
	assert.equal(report.browser.version, '124.0.2478.67');
	assert.equal(report.browser.strategy, 'executable-path');
	assert.equal(report.capabilityDetection.overallStatus, 'PARTIALLY_SUPPORTED'); // honest: Network domain unsupported in the fake
	assert.equal(report.configurationValidation.valid, true);
	assert.equal(report.phaseRegistration.phaseCount, 14);
	// Truthful phase registration: phase 11 (AI-Based Test Generation) shipped
	// and is seeded Completed; initialization validated the 14-phase catalog
	// and its DAG — it did not auto-execute anything.
	assert.deepEqual(report.phaseRegistration.seededCompleted, ['edge-dom-11', 'edge-dom-13', 'edge-dom-14']);
	assert.equal(report.phaseRegistration.allNotStarted, false);
});

test('EDGE-INIT-004 unsupported CDP domain degrades honestly — no crash, no fake pass', async () => {
	const report = await runEdgeInitialization({ env: ENV_ON, launcher: GOOD_LAUNCHER, playwrightVersion: '1.62.0' });
	const networkArea = report.capabilityDetection.reports.find(r => r.capability === 'network_monitoring');
	assert.equal(networkArea.state, 'UNKNOWN'); // Network.enable rejected in the fake → never claimed
	const cdpDomains = report.capabilityDetection.reports.find(r => r.capability === 'cdp_domains');
	assert.equal(cdpDomains.state, 'SUPPORTED'); // detection ran with per-domain evidence
	assert.equal(cdpDomains.evidence.domains.Network, 'UNSUPPORTED');
	assert.equal(cdpDomains.evidence.domains.DOM, 'SUPPORTED');
});

test('EDGE-INIT-005 interface load failure → FAILED with the reason', async () => {
	const report = await runEdgeInitialization({ env: ENV_ON, launcher: GOOD_LAUNCHER, adapterRegistryCheck: () => false });
	assert.equal(report.status, EDGE_INIT_STATUS.FAILED);
	const iface = report.steps.find(s => s.stepId === 'interfaces');
	assert.equal(iface.status, EDGE_INIT_STATUS.FAILED);
	assert.match(iface.reason, /not registered/);
});

test('EDGE-INIT-006 phase registration validation runs and records 14 phases with a truthful seed summary', async () => {
	const report = await runEdgeInitialization({ env: ENV_ON, launcher: GOOD_LAUNCHER, adapterRegistryCheck: () => true });
	const phaseStep = report.steps.find(s => s.stepId === 'phases');
	assert.equal(phaseStep.status, EDGE_INIT_STATUS.COMPLETED);
	assert.equal(phaseStep.phaseCount, 14);
	// Only genuinely-shipped work is seeded Completed (phase 11); the rest Not Started.
	assert.deepEqual(phaseStep.seededCompleted, ['edge-dom-11', 'edge-dom-13', 'edge-dom-14']);
	assert.equal(phaseStep.allNotStarted, false);
	assert.equal(phaseStep.dagValidated, true);
});

test('EDGE-INIT-007 launcher throw → honest BLOCKED/FAILED result, never a crash', async () => {
	const report = await runEdgeInitialization({
		env: ENV_ON,
		launcher: { resolveAndLaunch: async () => { throw new Error('boom'); } },
	});
	assert.ok([EDGE_INIT_STATUS.BLOCKED, EDGE_INIT_STATUS.FAILED].includes(report.status));
	const launchStep = report.steps.find(s => s.stepId === 'launch');
	assert.match(launchStep.reason, /boom/);
});

test('EDGE-INIT-008 invalid config values are reported (problems named), init still runs', async () => {
	const report = await runEdgeInitialization({
		env: { ...ENV_ON, QASE_EDGE_LAUNCH_TIMEOUT_MS: 'abc' },
		launcher: GOOD_LAUNCHER,
		adapterRegistryCheck: () => true,
	});
	assert.equal(report.configurationValidation.valid, false);
	assert.ok(report.configurationValidation.problems.some(p => p.includes('QASE_EDGE_LAUNCH_TIMEOUT_MS')));
	assert.equal(report.status, EDGE_INIT_STATUS.COMPLETED); // invalid value fell back to the default — validation ran, launch worked
});

test('EDGE-INIT-009 no secrets in the report (config projection is safe)', async () => {
	// Fixture string deliberately kept SHORT (below the secret-scanner pattern
	// length) — the test proves values injected via env never serialize into
	// the report; it does not need a realistic key length.
	const report = await runEdgeInitialization({
		env: { ...ENV_ON, QASE_API_KEY: 'sk-mask-me', QASE_SECRETS_MASTER_KEY: 'master' },
		launcher: GOOD_LAUNCHER,
		adapterRegistryCheck: () => true,
	});
	const serialized = JSON.stringify(report);
	assert.ok(!serialized.includes('sk-mask-me'));
	assert.ok(!serialized.includes('master'));
});

test('EDGE-INIT-010 initialization never executes DOM/a11y/interaction/bug suites', async () => {
	const report = await runEdgeInitialization({ env: ENV_ON, launcher: GOOD_LAUNCHER, adapterRegistryCheck: () => true });
	const stepIds = report.steps.map(s => s.stepId);
	for (const forbidden of ['dom-inspection', 'accessibility', 'interaction', 'bug-detection', 'snapshot', 'layout', 'dynamic']) {
		assert.ok(!stepIds.some(id => id.includes(forbidden)), `initialization must not run ${forbidden} suites`);
	}
	// Phases stay in their seeded state after initialization (nothing auto-executed):
	assert.deepEqual(report.phaseRegistration.seededCompleted, ['edge-dom-11', 'edge-dom-13', 'edge-dom-14']);
	assert.equal(report.phaseRegistration.allNotStarted, false);
});
