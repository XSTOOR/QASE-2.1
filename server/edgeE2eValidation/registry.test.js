/**
 * PROMPT B · Phase 2 (#25016) — scenario registry unit tests.
 * Registry is data-only: completeness, stable ids, no hardcoded statuses.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	E2E_SCENARIO_ROWS, E2E_SCENARIO_STATUSES, getScenario,
	scenariosByCategory, scenariosByPhase,
} from './registry.js';

test('registry: ids are unique and stable-shaped', () => {
	const ids = E2E_SCENARIO_ROWS.map(r => r.id);
	assert.equal(new Set(ids).size, ids.length, 'duplicate scenario ids');
	for (const row of E2E_SCENARIO_ROWS) {
		assert.match(row.id, /^E2E-(SLC|P\d+|COV|ORC|WFL|CXE|PRF|SEC)-\d{3}$/, `${row.id} malformed`);
		assert.equal(typeof row.title, 'string');
		assert.equal(typeof row.validationGoal, 'string');
		assert.equal(typeof row.phaseId, 'string');
		assert.match(row.phaseId, /^edge-dom-\d{2}$/, `${row.id} phaseId malformed`);
		assert.equal(typeof row.sourceModule, 'string');
		assert.equal(typeof row.needsBrowser, 'boolean');
	}
});

test('registry: statuses vocabulary is the honest 10-status set, no scenario carries a status', () => {
	assert.equal(E2E_SCENARIO_STATUSES.length, 10);
	assert.ok(E2E_SCENARIO_STATUSES.includes('Blocked'));
	assert.ok(E2E_SCENARIO_STATUSES.includes('Not Supported'));
	assert.ok(E2E_SCENARIO_STATUSES.includes('Inconclusive'));
	for (const row of E2E_SCENARIO_ROWS) {
		assert.equal(row.status, undefined, `${row.id} must not carry a pre-baked status`);
	}
});

test('registry: PROMPT B coverage areas are all present', () => {
	const categories = new Set(E2E_SCENARIO_ROWS.map(r => r.category));
	for (const expected of ['session-lifecycle', 'phase-validation', 'coverage', 'orchestration', 'workflow', 'coexistence', 'performance', 'security']) {
		assert.ok(categories.has(expected), `missing category: ${expected}`);
	}
	// §2's 12 session-lifecycle scenarios
	assert.equal(scenariosByCategory('session-lifecycle').length, 12);
	// phase matrix covers every analysis phase 03–10
	for (const pid of ['edge-dom-03','edge-dom-04','edge-dom-05','edge-dom-06','edge-dom-07','edge-dom-08','edge-dom-09','edge-dom-10']) {
		assert.ok(scenariosByPhase(pid).length >= 1, `no phase-validation scenario for ${pid}`);
	}
	// §11 real-world coverage rows
	assert.ok(scenariosByCategory('coverage').length >= 19, 'coverage scenario count');
});

test('registry: lookups', () => {
	assert.ok(getScenario('E2E-SLC-001'));
	assert.equal(getScenario('E2E-NOPE-999'), null);
});

test('scenarioPages: every coverage route resolves to a served path', async () => {
	const { COVERAGE_ROUTES, startScenarioPages } = await import('./scenarioPages.js');
	const server = await startScenarioPages();
	try {
		for (const path of Object.values(COVERAGE_ROUTES)) {
			const res = await fetch(server.baseUrl + path);
			assert.equal(res.status, 200, `coverage route ${path} not served`);
			await res.text();
		}
	} finally {
		await server.close();
	}
});

test('report: honest classification from records only', async () => {
	const { buildE2eValidationReport, classifyProductionReadiness } = await import('./report.js');
	// All-pass report → Production Ready
	const allPass = { durationMs: 1000, startedAt: 'x', finishedAt: 'y', gate: { browserTestsEnabled: true },
		browser: { available: true, registryEntry: { executablePath: '/x', version: '1' }, userAgent: 'Mozilla (Linux) Edg/120.0.0.0' },
		scenarios: [
			{ id: 'E2E-P03-001', title: 't', phaseId: 'edge-dom-03', status: 'Passed', reason: null, evidence: {}, startedAt: 'x', durationMs: 5, validationGoal: 'g', sourceModule: 'm', category: 'phase-validation' },
			{ id: 'E2E-ORC-003', title: 't', phaseId: 'edge-dom-14', status: 'Passed', reason: null, evidence: {}, startedAt: 'x', durationMs: 5, validationGoal: 'g', sourceModule: 'm', category: 'orchestration' },
		] };
	const r1 = buildE2eValidationReport(allPass);
	assert.equal(r1.summary.totalScenarios, 2);
	assert.equal(classifyProductionReadiness(r1).classification, 'Production Ready');

	// Blocked scenario → Ready with Limitations
	const withBlocked = { ...allPass, scenarios: [...allPass.scenarios, { id: 'E2E-SEC-001', title: 't', phaseId: 'edge-dom-14', status: 'Blocked', reason: 'gate', evidence: null, startedAt: 'x', durationMs: 5, validationGoal: 'g', sourceModule: 'm', category: 'security' }] };
	const r2 = buildE2eValidationReport(withBlocked);
	assert.equal(classifyProductionReadiness(r2).classification, 'Ready with Limitations');

	// Failed non-critical → Partially Ready
	const withFailed = { ...allPass, scenarios: [...allPass.scenarios, { id: 'E2E-P07-001', title: 't', phaseId: 'edge-dom-07', status: 'Failed', reason: 'boom', evidence: null, startedAt: 'x', durationMs: 5, validationGoal: 'g', sourceModule: 'm', category: 'phase-validation' }] };
	const r3 = buildE2eValidationReport(withFailed);
	assert.equal(classifyProductionReadiness(r3).classification, 'Partially Ready');
	assert.equal(r3.failedScenarios.length, 1);

	// No browser → Not Ready
	const noBrowser = { ...allPass, browser: { available: false } };
	const r4 = buildE2eValidationReport(noBrowser);
	assert.equal(classifyProductionReadiness(r4).classification, 'Not Ready');

	// Unexecuted phases are never "Passed"
	const emptyPhase = { ...allPass, scenarios: [allPass.scenarios[0]] };
	const r5 = buildE2eValidationReport(emptyPhase);
	const p14 = r5.phases.find(p => p.phaseId === 'edge-dom-14');
	assert.equal(p14.validationStatus, 'No Scenarios Registered');
	const p03 = r5.phases.find(p => p.phaseId === 'edge-dom-03');
	assert.equal(p03.validationStatus, 'Passed');
});
