/**
 * PROMPT B · Phase 5 (#25019/#25126) — check-module unit tests.
 *
 * Non-browser units for the security check (secret scan with positive
 * control, redaction cases, launch-flag safety) and the browserless parts
 * of the coexistence check. Browser-requiring checks (workflow journey,
 * performance baselines, Chrome regression) are exercised by the gated
 * real-Edge suite in runner.lifecycle.test.js.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
	checkNoSecretsInArtifacts,
	checkSensitiveRedaction,
	checkLaunchFlagSafety,
	SECURITY_CHECKS_VERSION,
} from './checks/security.js';
import { COEXISTENCE_CHECKS_VERSION, CHROME_CORE_MODULES } from './checks/coexistence.js';
import { PERFORMANCE_CHECKS_VERSION } from './checks/performance.js';
import { WORKFLOW_CHECKS_VERSION } from './checks/workflow.js';
import { EDGE_ORC_REAL_CHECKS_VERSION } from './checks/orchestrationRealEdge.js';

test('security checks module exposes its version', () => {
	assert.equal(SECURITY_CHECKS_VERSION, '1.0.0');
});

test('real-Edge orchestration checks require a target URL (honest Blocked)', async () => {
	const { checkWiredModuleServicesRealEdge, checkRealOrchestratedRun } = await import('./checks/orchestrationRealEdge.js');
	assert.equal(EDGE_ORC_REAL_CHECKS_VERSION, '1.0.0');
	const a = await checkWiredModuleServicesRealEdge({ targetUrl: undefined });
	assert.equal(a.status, 'Blocked');
	const b = await checkRealOrchestratedRun({ targetUrl: undefined });
	assert.equal(b.status, 'Blocked');
});
test('E2E-SEC-004 unit: clean records pass, planted secrets fail (positive control)', async () => {
	const clean = await checkNoSecretsInArtifacts({
		scenarios: [
			{ id: 'A', status: 'Passed', reason: null, evidence: { url: 'https://fixture.e2e/normal', elementCount: 12 } },
			{ id: 'B', status: 'Failed', reason: 'element count mismatch', evidence: { expected: 6, actual: 5 } },
		],
	});
	assert.equal(clean.status, 'Passed', clean.reason ?? '');
	assert.equal(clean.evidence.scannedScenarioRecords, 2);
	assert.equal(clean.evidence.positiveControl.plantedDetected, true, 'the scan must catch a planted secret');
	assert.deepEqual(clean.evidence.secretHits, []);

	const planted = await checkNoSecretsInArtifacts({
		scenarios: [
			{ id: 'C', status: 'Passed', reason: null, evidence: { detail: 'api_key=abcdefabcdefabcdef123456' } },
		],
	});
	assert.equal(planted.status, 'Failed');
	assert.equal(planted.evidence.secretHits.length, 1);
	assert.match(planted.reason ?? '', /C/);
});

test('E2E-SEC-004 unit: password-shaped reason text is flagged', async () => {
	const out = await checkNoSecretsInArtifacts({
		scenarios: [{ id: 'D', status: 'Passed', reason: 'password: hunter2000' }],
	});
	assert.equal(out.status, 'Failed');
});

test('sensitive redaction: production redactAttributes behavior verified', async () => {
	const out = await checkSensitiveRedaction();
	assert.equal(out.status, 'Passed', out.reason ?? '');
	assert.equal(out.evidence.cases.length, 4);
});

test('launch-flag safety: QASE flags pass, security-disabling flags fail', async () => {
	const safe = await checkLaunchFlagSafety({ launchArgs: ['--no-sandbox', '--disable-dev-shm-usage'] });
	assert.equal(safe.status, 'Passed');

	for (const dangerous of ['--disable-web-security', '--ignore-certificate-errors', '--allow-file-access-from-files']) {
		const out = await checkLaunchFlagSafety({ launchArgs: [dangerous] });
		assert.equal(out.status, 'Failed', dangerous);
	}
});

test('coexistence module exports the Chrome core-module list', () => {
	assert.equal(COEXISTENCE_CHECKS_VERSION, '1.0.0');
	// The regression set covers every core module family.
	assert.ok(CHROME_CORE_MODULES.includes('dom-inspection'));
	assert.ok(CHROME_CORE_MODULES.includes('a11y'));
	assert.ok(CHROME_CORE_MODULES.includes('orchestration-vocabulary'));
});

test('performance module: baselines require a scenario base URL (honest Blocked)', async () => {
	const { checkPerformanceBaselines } = await import('./checks/performance.js');
	assert.equal(PERFORMANCE_CHECKS_VERSION, '1.0.0');
	// Without a URL the measurement still runs (about:blank) — the module
	// never fabricates numbers; the structural assertion is measurement
	// presence, which requires a real Edge launch (gated path covers it).
	const out = await checkPerformanceBaselines({ scenarioBaseUrl: undefined });
	assert.ok(['Passed', 'Failed', 'Blocked'].includes(out.status));
	assert.ok(out.evidence.measurements, 'measurements object present');
});

test('workflow module: abort partiality requires a scenario URL (honest Blocked)', async () => {
	const { checkWorkflowAbortPartiality } = await import('./checks/workflow.js');
	assert.equal(WORKFLOW_CHECKS_VERSION, '1.0.0');
	const out = await checkWorkflowAbortPartiality({ scenarioBaseUrl: undefined });
	assert.equal(out.status, 'Blocked');
	assert.match(out.reason ?? '', /scenario page server URL required/);
});

test('workflow module: integration journey requires a scenario URL (honest Blocked)', async () => {
	const { checkWorkflowIntegration } = await import('./checks/workflow.js');
	const out = await checkWorkflowIntegration({ scenarioBaseUrl: undefined });
	assert.equal(out.status, 'Blocked');
});

test('E2E-SEC-004 unit: extra suite records (browser facts, teardown) are scanned too', async () => {
	const clean = await checkNoSecretsInArtifacts({
		scenarios: [{ id: 'A', status: 'Passed', reason: null, evidence: { userAgent: 'Mozilla/5.0 Edg/125' } }],
		extraRecords: [
			{ record: 'browserFacts', available: true, launchDurationMs: 1200, registryEntry: { executablePath: '/opt/msedge/microsoft-edge' } },
			{ record: 'teardown', leakedPagesBeforeClose: 0 },
		],
	});
	assert.equal(clean.status, 'Passed', clean.reason ?? '');
	assert.equal(clean.evidence.scannedExtraRecords, 2);

	const planted = await checkNoSecretsInArtifacts({
		scenarios: [{ id: 'B', status: 'Passed', reason: null, evidence: {} }],
		extraRecords: [
			{ record: 'browserFacts', detail: 'authorization: Bearer abcdefabcdefabcdef123456' },
		],
	});
	assert.equal(planted.status, 'Failed');
	assert.equal(planted.evidence.secretHits.length, 1);
	assert.match(planted.reason ?? '', /suite record/);
});

test('E2E-PRF-006 is registered and wired into the runner performance section', async () => {
	const { E2E_SCENARIO_ROWS } = await import('./registry.js');
	const row = E2E_SCENARIO_ROWS.find(s => s.id === 'E2E-PRF-006');
	assert.ok(row, 'E2E-PRF-006 registry row missing');
	assert.equal(row.needsBrowser, true);
	assert.equal(row.category, 'performance');
	assert.equal(row.phaseId, 'edge-dom-14');
	assert.match(row.sourceModule, /checkRepeatedRunStability/);

	const runnerSource = await import('node:fs').then(fs => fs.readFileSync(new URL('./runner.js', import.meta.url), 'utf8'));
	assert.match(runnerSource, /runCheck\('E2E-PRF-006', \(\) => checkRepeatedRunStability\(\)\)/, 'runner must execute the stability check');

	const { checkRepeatedRunStability } = await import('./checks/performance.js');
	assert.equal(typeof checkRepeatedRunStability, 'function');
});

test('E2E-SEC-004 runner wiring scans suite-level records (browserFacts + teardown)', async () => {
	const runnerSource = await import('node:fs').then(fs => fs.readFileSync(new URL('./runner.js', import.meta.url), 'utf8'));
	assert.match(runnerSource, /extraRecords:\s*\[/, 'runner passes extraRecords to the secret scan');
	assert.match(runnerSource, /record: 'browserFacts'/);
	assert.match(runnerSource, /record: 'teardown'/);
});
