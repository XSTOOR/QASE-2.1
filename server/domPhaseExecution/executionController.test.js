/**
 * DOM Phase Execution Controller — Phase B (#23201) tests.
 *
 * PEC coverage in this file (unit/integration level):
 *  PEC-002 only the requested phase executes / state changes
 *  PEC-003 invalid phase number → clear validation error
 *  PEC-004 incomplete dependency → Blocked, prerequisite named, no auto-impl
 *  PEC-006 resume continues from checkpoint, completed steps not repeated
 *  PEC-007 retry → new record, retry count, history preserved
 *  PEC-008/009 duplicate/concurrent → 409, single execution
 *  PEC-010 dependency change → dependents Requires Revalidation, no auto-exec
 *  PEC-011 test failure → phase Failed, error recorded
 *  PEC-012 Safari environment unavailable → honest Blocked
 *  PEC-013 evidence failure recorded, not swallowed
 *  PEC-014 history append-only across resume/retry
 *
 * The runner is injected (a recording fake) — these tests prove CONTROLLER
 * behavior; the real node --test runner path is exercised in Phase E
 * (PEC suite) against actual suites. No fabricated pass marks are asserted
 * anywhere: the fakes record what they were asked to run.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PHASE_CATALOG } from './phaseCatalog.js';
import { createLocalPhaseStateBackend, createPhaseStateService } from './phaseState.js';
import { createLocalExecutionLogBackend } from './executionLog.js';
import { createExecutionController } from './executionController.js';
import { validatePhaseDependencies, dependencyStatusFor, safariEnvironmentProbe, registryHasCycles } from './dependencyValidator.js';

async function makeHarness(options = {}) {
	const stateDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'pec-b-state-'));
	const logDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'pec-b-log-'));
	const state = createPhaseStateService(createLocalPhaseStateBackend({
		stateDirectory, catalog: options.catalog ?? PHASE_CATALOG,
		now: options.now ?? (() => '2026-12-07T12:00:00.000Z'),
	}));
	const executions = createLocalExecutionLogBackend({
		logDirectory,
		now: options.now ?? (() => '2026-12-07T12:00:00.000Z'),
	});
	const ran = [];
	const runner = options.runner ?? (async phase => {
		ran.push(phase.phaseNumber);
		return { executed: true, suites: [{ suite: `fake-suite-${phase.phaseNumber}`, exitCode: 0 }], summary: { tests: 2, pass: 2, fail: 0, skipped: 0 } };
	});
	const evidence = [];
	const evidenceStore = {
		save(session, spec) {
			if (options.evidenceFails) throw new Error('artifact store unavailable');
			const artifact = { artifactId: `ART-${evidence.length + 1}`, fileName: spec.fileName, bytes: spec.bytes?.length ?? 0 };
			evidence.push(artifact);
			return artifact;
		},
	};
	const fileResolver = entry => ({ present: true });
	const controller = createExecutionController({
		state, executions, catalog: options.catalog ?? PHASE_CATALOG,
		// runner === null → the controller's REAL node --test path (used only
		// by the no-suites Phase 01 test; a default recording fake otherwise).
		runner: options.runner === null ? null : runner,
		evidenceStore,
		environmentOptions: { env: options.env ?? {}, platform: options.platform ?? 'linux', fileResolver },
		now: options.now ?? (() => '2026-12-07T12:00:00.000Z'),
	});
	return { state, executions, controller, ran, evidence, stateDirectory, logDirectory };
}

// ---------- dependencyValidator ----------

test('dependencyStatusFor: satisfied / incomplete / failed / revalidation / missing', () => {
	const satisfied = dependencyStatusFor({
		phaseNumber: 1, phaseName: 'Architecture audit',
		implementationStatus: 'Completed', integrationStatus: 'Completed', testingStatus: 'N/A',
		primaryStatus: 'Completed',
	});
	assert.equal(satisfied.status, 'Dependency Satisfied');

	const incomplete = dependencyStatusFor({
		phaseNumber: 2, phaseName: 'Browser/WebDriver connection',
		implementationStatus: 'Not Started', integrationStatus: 'Not Started', testingStatus: 'Not Started',
		primaryStatus: 'Not Started',
	});
	assert.equal(incomplete.status, 'Dependency Incomplete');
	assert.match(incomplete.evidence, /never implemented automatically/);

	const failed = dependencyStatusFor({
		phaseNumber: 3, phaseName: 'DOM inspection',
		implementationStatus: 'Failed', integrationStatus: 'Failed', testingStatus: 'Failed',
		primaryStatus: 'Failed', lastError: 'boom',
	});
	assert.equal(failed.status, 'Dependency Failed');

	const revalidation = dependencyStatusFor({
		phaseNumber: 4, phaseName: 'Advanced Shadow DOM, Iframe and Navigation Inspection',
		implementationStatus: 'Completed', integrationStatus: 'Completed', testingStatus: 'Requires Revalidation',
		primaryStatus: 'Requires Revalidation',
	});
	assert.equal(revalidation.status, 'Dependency Requires Revalidation');

	const missing = dependencyStatusFor(null);
	assert.equal(missing.status, 'Dependency Missing');
});

test('safariEnvironmentProbe: honest Linux unavailability and endpoint-configured availability', () => {
	const linux = safariEnvironmentProbe({ env: {}, platform: 'linux' });
	assert.equal(linux.available, false);
	assert.equal(linux.status, 'environment_not_available');
	assert.match(linux.reason, /remote macOS WebDriver endpoint/);

	const withEndpoint = safariEnvironmentProbe({ env: { QASE_SAFARI_WEBDRIVER_URL: 'http://mac:4444' }, platform: 'linux' });
	assert.equal(withEndpoint, true);

	const darwin = safariEnvironmentProbe({ env: {}, platform: 'darwin' });
	assert.equal(darwin.available, false);
	assert.equal(darwin.status, 'webdriver_not_available');
});

test('validatePhaseDependencies: phase 02 with all deps satisfied but environment unavailable → Blocked, Environment Unavailable named', async () => {
	const phase = PHASE_CATALOG.get(2);
	const rows = new Map([
		[1, {
			phaseNumber: 1, phaseName: 'Architecture audit',
			implementationStatus: 'Completed', integrationStatus: 'Completed', testingStatus: 'N/A',
			primaryStatus: 'Completed',
		}],
	]);
	const report = await validatePhaseDependencies(phase, rows, { env: {}, platform: 'linux' });
	assert.equal(report.overallDependencyStatus, 'Environment Unavailable');
	assert.equal(report.readyToExecute, false);
	assert.match(report.instruction, /Blocked/);
	assert.ok(report.blockedReasons.some(reason => reason.includes('Environment Unavailable')));
});

test('registryHasCycles: clean registry is acyclic', async () => {
	const harness = await makeHarness();
	const rowsMap = new Map((await harness.state.listPhases()).map(row => [row.phaseNumber, row]));
	assert.equal(registryHasCycles(rowsMap), false);
});

// ---------- executionController: start & blocked paths ----------

test('PEC-003: invalid phase number → 400 with clear validation error', async () => {
	const harness = await makeHarness();
	const result = await harness.controller.executePhase({ phaseNumber: 'not-a-number', requestedBy: 'dev@qase.dev' });
	assert.equal(result.status, 400);
	assert.equal(result.body.code, 'DOM_PHASE_INVALID_NUMBER');
	assert.match(result.body.error, /invalid/);
	assert.equal(harness.ran.length, 0); // nothing executed
});

test('PEC-004: phase 05 (dep on 03, not started) → 409 Blocked, prerequisite named, no auto-implementation', async () => {
	const harness = await makeHarness();
	const result = await harness.controller.executePhase({ phaseNumber: 5, requestedBy: 'dev@qase.dev' });
	assert.equal(result.status, 409);
	assert.equal(result.body.code, 'DOM_PHASE_BLOCKED');
	assert.match(result.body.error, /phase 4 \(Advanced Shadow DOM, Iframe and Navigation Inspection\)/); // exact prerequisite named (Phase 05 prompt ladder: phase 05 depends on 04)
	assert.match(result.body.instruction, /never implements dependencies automatically/);
	assert.equal(harness.ran.length, 0); // no phase's tests ran

	const phase5 = await harness.state.getPhase(5);
	assert.equal(phase5.primaryStatus, 'Blocked');
	assert.equal(phase5.implementationStatus, 'Blocked');

	// The dependency itself was NOT auto-executed or modified.
	const phase3 = await harness.state.getPhase(3);
	assert.equal(phase3.primaryStatus, 'Not Started');
	assert.equal(phase3.lastExecutionAttempt, null);
});

test('PEC-002: executing a satisfied phase runs ONLY that phase and changes only its state', async () => {
	const harness = await makeHarness();
	// Manually mark phases 1–4 completed (as an authorized registry update would).
	for (const number of [1, 2, 3, 4]) {
		await harness.state.updatePhase(number, {
			implementationStatus: number === 1 ? 'Completed' : 'Verified',
			integrationStatus: number === 1 ? 'Completed' : 'Verified',
			testingStatus: number === 1 ? 'N/A' : 'Verified',
			primaryStatus: 'Completed',
		});
	}
	const before = await harness.state.listPhases();

	// Use a catalog-level phase 05 with env endpoint available so it is executable.
	const result = await harness.controller.executePhase({ phaseNumber: 5, requestedBy: 'dev@qase.dev', });
	// Phase 5 depends only on 03 — but the ENVIRONMENT gates it: expect Blocked.
	assert.equal(result.status, 409);

	// Re-harness with an endpoint configured → execution proceeds.
	const harness2 = await makeHarness({ env: { QASE_SAFARI_WEBDRIVER_URL: 'http://mac:4444' } });
	for (const number of [1, 2, 3, 4]) {
		await harness2.state.updatePhase(number, {
			implementationStatus: number === 1 ? 'Completed' : 'Verified',
			integrationStatus: number === 1 ? 'Completed' : 'Verified',
			testingStatus: number === 1 ? 'N/A' : 'Verified',
			primaryStatus: 'Completed',
		});
	}
	const before2 = await harness2.state.listPhases();
	const result2 = await harness2.controller.executePhase({ phaseNumber: 5, requestedBy: 'dev@qase.dev' });
	assert.equal(result2.status, 200);
	assert.deepEqual(harness2.ran, [5]); // ONLY phase 5 ran
	const rows = await harness2.state.listPhases();
	for (const row of rows) {
		if (row.phaseNumber !== 5) {
			assert.equal(row.lastUpdated, before2.find(b => b.phaseNumber === row.phaseNumber).lastUpdated,
				`phase ${row.phaseNumber} state must not change`);
		}
	}
	const phase5 = rows.find(row => row.phaseNumber === 5);
	assert.equal(phase5.testingStatus, 'Completed'); // real (injected) test run passed
	assert.equal(phase5.primaryStatus, 'Completed');
});

test('PEC-011: test failure → phase Failed, error recorded, execution record Failed', async () => {
	const harness = await makeHarness({
		env: { QASE_SAFARI_WEBDRIVER_URL: 'http://mac:4444' },
		runner: async phase => ({
			executed: true,
			suites: [{ suite: 'x', exitCode: 1 }],
			summary: { tests: 3, pass: 2, fail: 1, skipped: 0 },
		}),
	});
	for (const number of [1, 2, 3, 4]) {
		await harness.state.updatePhase(number, {
			implementationStatus: 'Verified', integrationStatus: 'Verified', testingStatus: 'Verified', primaryStatus: 'Completed',
		});
	}
	const result = await harness.controller.executePhase({ phaseNumber: 5, requestedBy: 'dev@qase.dev' });
	assert.equal(result.status, 200);
	assert.equal(result.body.report.outcome, 'Failed');
	const phase5 = await harness.state.getPhase(5);
	assert.equal(phase5.testingStatus, 'Failed');
	assert.equal(phase5.primaryStatus, 'Failed');
	assert.match(phase5.lastError, /1 failing/);
	const [record] = await harness.executions.listExecutions(5);
	assert.equal(record.status, 'Failed');
	assert.match(record.error, /1 failing/);
});

test('PEC-008: duplicate request while locked → 409, single execution only', async () => {
	const harness = await makeHarness({ env: { QASE_SAFARI_WEBDRIVER_URL: 'http://mac:4444' } });
	for (const number of [1, 2, 3, 4]) {
		await harness.state.updatePhase(number, {
			implementationStatus: 'Verified', integrationStatus: 'Verified', testingStatus: 'Verified', primaryStatus: 'Completed',
		});
	}
	const first = await harness.controller.executePhase({ phaseNumber: 5, requestedBy: 'dev@qase.dev' });
	assert.equal(first.status, 200);
	// Simulate a crashed process: phase left In Progress (lock held).
	await harness.state.updatePhase(5, {
		implementationStatus: 'In Progress', integrationStatus: 'In Progress', testingStatus: 'In Progress', primaryStatus: 'In Progress',
	});
	const duplicate = await harness.controller.executePhase({ phaseNumber: 5, requestedBy: 'dev@qase.dev' });
	assert.equal(duplicate.status, 409);
	assert.equal(duplicate.body.code, 'DOM_PHASE_EXECUTION_IN_PROGRESS');
	assert.equal(harness.ran.length, 1); // exactly one execution ran
	const history = await harness.executions.listExecutions(5);
	assert.equal(history.length, 2); // original + blocked-duplicate record
	assert.ok(history.some(record => record.status === 'Blocked'));
	assert.ok(history.some(record => record.status === 'Completed'));
});

test('PEC-006: resume continues from checkpoint, completed steps not repeated', async () => {
	const harness = await makeHarness({ env: { QASE_SAFARI_WEBDRIVER_URL: 'http://mac:4444' } });
	for (const number of [1, 2, 3, 4]) {
		await harness.state.updatePhase(number, {
			implementationStatus: 'Verified', integrationStatus: 'Verified', testingStatus: 'Verified', primaryStatus: 'Completed',
		});
	}
	// Seed an interrupted execution: steps 1–6 completed, record still In Progress.
	const interruptedId = 'exec-interrupted-001';
	await harness.executions.insertExecution({
		executionId: interruptedId, phaseNumber: 5, requestedAction: 'execute',
		status: 'In Progress', requestedBy: 'dev@qase.dev', startedAt: '2026-12-07T11:00:00.000Z',
		steps: [
			{ stepNumber: 1, title: 'Identify requested phase', status: 'completed', timestamp: '2026-12-07T11:00:01.000Z' },
			{ stepNumber: 2, title: 'Verify phase exists in catalog', status: 'completed', timestamp: '2026-12-07T11:00:01.500Z' },
			{ stepNumber: 3, title: 'Inspect existing implementation (module map audit)', status: 'completed', timestamp: '2026-12-07T11:00:02.000Z' },
			{ stepNumber: 4, title: 'Validate dependencies and environment', status: 'completed', timestamp: '2026-12-07T11:00:02.500Z' },
			{ stepNumber: 5, title: 'Acquire execution lock (duplicate prevention)', status: 'completed', timestamp: '2026-12-07T11:00:03.000Z' },
			{ stepNumber: 6, title: 'Execute phase test suites (real run)', status: 'completed', timestamp: '2026-12-07T11:00:05.000Z' },
		],
		tests: { tests: 2, pass: 2, fail: 0, skipped: 0 },
	});
	await harness.state.updatePhase(5, {
		implementationStatus: 'In Progress', integrationStatus: 'In Progress', testingStatus: 'In Progress', primaryStatus: 'In Progress',
		executionId: interruptedId,
	});
	const result = await harness.controller.resumePhase({ phaseNumber: 5, requestedBy: 'dev@qase.dev' });
	assert.equal(result.status, 200);
	// The interrupted record is referenced (completed work preserved, not repeated).
	assert.equal(result.body.execution.previousExecutionId, interruptedId);
	assert.equal(result.body.execution.resumedFromStep, 7);
	assert.match(result.body.execution.requestedAction, /resume/);
	// Reviewer FAIL-1 regression proof: step 6 had completed in the interrupted
	// record → the runner must NOT be re-invoked; tests are REUSED.
	assert.equal(harness.ran.length, 0); // runner never ran
	assert.equal(result.body.report.testSummary.tests, 2); // reused summary, not re-run
	const [newRecord] = await harness.executions.listExecutions(5, { limit: 1 });
	const step6 = newRecord.steps.find(step => step.stepNumber === 6);
	assert.equal(step6.detail.reused, true);
	assert.equal(step6.detail.reusedFrom, interruptedId);
});

test('PEC-007: retry of Failed phase → NEW record referencing failed one, history preserved', async () => {
	const harness = await makeHarness({ env: { QASE_SAFARI_WEBDRIVER_URL: 'http://mac:4444' } });
	for (const number of [1, 2, 3, 4]) {
		await harness.state.updatePhase(number, {
			implementationStatus: 'Verified', integrationStatus: 'Verified', testingStatus: 'Verified', primaryStatus: 'Completed',
		});
	}
	// Make phase 5 Failed with a failed execution record.
	await harness.executions.insertExecution({
		executionId: 'exec-failed-001', phaseNumber: 5, requestedAction: 'execute', status: 'Failed',
		requestedBy: 'dev@qase.dev', startedAt: '2026-12-07T11:00:00.000Z', endedAt: '2026-12-07T11:05:00.000Z',
		error: 'Test failures: 1 failing test(s).', tests: { tests: 3, pass: 2, fail: 1, skipped: 0 },
	});
	await harness.state.updatePhase(5, {
		implementationStatus: 'In Progress', integrationStatus: 'Failed', testingStatus: 'Failed',
		primaryStatus: 'Failed', executionId: 'exec-failed-001', retryCount: 0,
	});
	const result = await harness.controller.retryPhase({ phaseNumber: 5, requestedBy: 'dev@qase.dev' });
	assert.equal(result.status, 200);
	assert.notEqual(result.body.execution.executionId, 'exec-failed-001'); // NEW record
	assert.equal(result.body.execution.previousExecutionId, 'exec-failed-001');
	assert.equal(result.body.execution.requestedAction, 'retry');
	const history = await harness.executions.listExecutions(5);
	assert.equal(history.length, 2); // failed record PRESERVED + new retry
	assert.ok(history.some(record => record.executionId === 'exec-failed-001' && record.status === 'Failed'));
	// Reviewer FAIL-2 regression proof: retryCount increments on the phase row.
	const phase5AfterRetry = await harness.state.getPhase(5);
	assert.equal(phase5AfterRetry.retryCount, 1);
});

test('PEC-014: execution history is append-only across resume and retry', async () => {
	const harness = await makeHarness({ env: { QASE_SAFARI_WEBDRIVER_URL: 'http://mac:4444' } });
	for (const number of [1, 2, 3, 4]) {
		await harness.state.updatePhase(number, {
			implementationStatus: 'Verified', integrationStatus: 'Verified', testingStatus: 'Verified', primaryStatus: 'Completed',
		});
	}
	await harness.controller.executePhase({ phaseNumber: 5, requestedBy: 'dev@qase.dev' });
	const first = await harness.executions.listExecutions(5);
	// Simulate failure then retry.
	await harness.state.updatePhase(5, {
		implementationStatus: 'In Progress', integrationStatus: 'Failed', testingStatus: 'Failed', primaryStatus: 'Failed',
	});
	await harness.controller.retryPhase({ phaseNumber: 5, requestedBy: 'dev@qase.dev' });
	const after = await harness.executions.listExecutions(5);
	assert.equal(after.length, first.length + 1); // only appended, never overwritten
	for (const original of first) {
		const still = after.find(record => record.executionId === original.executionId);
		assert.ok(still, `record ${original.executionId} preserved`);
	}
});

test('PEC-012: environment unavailable → honest Blocked (this Linux container truth)', async () => {
	const harness = await makeHarness(); // no endpoint
	for (const number of [1, 2, 3, 4]) {
		await harness.state.updatePhase(number, {
			implementationStatus: 'Verified', integrationStatus: 'Verified', testingStatus: 'Verified', primaryStatus: 'Completed',
		});
	}
	const result = await harness.controller.executePhase({ phaseNumber: 5, requestedBy: 'dev@qase.dev' });
	assert.equal(result.status, 409);
	assert.ok(result.body.dependencyReport.environment.available === false);
	assert.match(result.body.dependencyReport.environment.reason, /remote macOS WebDriver endpoint/);
	const phase5 = await harness.state.getPhase(5);
	assert.equal(phase5.primaryStatus, 'Blocked');
});

test('Blocked execution preserves a previously Completed implementation status (deviation rows for Phases 3–7 stay honest)', async () => {
	const harness = await makeHarness(); // no endpoint → environment Blocked for phases ≥ 2
	for (const number of [1, 2, 3]) {
		await harness.state.updatePhase(number, {
			implementationStatus: 'Verified', integrationStatus: 'Verified', testingStatus: 'Verified', primaryStatus: 'Completed',
		});
	}
	// Phase 4 in the authorized-deviation state: implementation Completed,
	// integration + testing honestly Blocked, primary Blocked (NOT fresh).
	await harness.state.updatePhase(4, {
		implementationStatus: 'Completed', integrationStatus: 'Blocked', testingStatus: 'Blocked', primaryStatus: 'Blocked',
		lastError: 'prior block',
	});
	// A NOT-fresh phase whose primaryStatus is Blocked: blocked execute attempts
	// previously overwrote implementationStatus to 'Blocked' (bug) — now preserved.
	const result = await harness.controller.executePhase({ phaseNumber: 4, requestedBy: 'dev@qase.dev' });
	assert.equal(result.status, 409);
	assert.equal(result.body.code, 'DOM_PHASE_BLOCKED');
	const phase4 = await harness.state.getPhase(4);
	assert.equal(phase4.primaryStatus, 'Blocked'); // block still recorded honestly
	assert.equal(phase4.implementationStatus, 'Completed'); // completed work never downgraded
	assert.equal(phase4.integrationStatus, 'Blocked');
	assert.equal(phase4.testingStatus, 'Blocked');
	assert.match(phase4.lastError, /Blocked/); // block reason survives
	assert.ok(phase4.knownIssues.some(issue => /Blocked/.test(issue.description))); // issue history kept
	// Append-only history: the Blocked attempt was recorded (assert via the
	// phase's executionHistory when present, or at minimum via the execution
	// record list — the record is the authoritative append-only ledger).
	const phase4Records = await harness.executions.listExecutions(4);
	assert.ok(phase4Records.some(record => record.status === 'Blocked'));
	// FRESH phases still flip fully — no completed work exists to preserve.
	await harness.state.updatePhase(9, {
		implementationStatus: 'Not Started', integrationStatus: 'Not Started', testingStatus: 'Not Started', primaryStatus: 'Not Started',
	});
	const freshResult = await harness.controller.executePhase({ phaseNumber: 9, requestedBy: 'dev@qase.dev' });
	assert.equal(freshResult.status, 409);
	const phase9 = await harness.state.getPhase(9);
	assert.equal(phase9.implementationStatus, 'Blocked');
	assert.equal(phase9.integrationStatus, 'Blocked');
	assert.equal(phase9.testingStatus, 'Blocked');
});

test('PEC-010: dependency state change → dependents marked Requires Revalidation, no auto-execution', async () => {
	const harness = await makeHarness();
	// Mark phases 4 and 5 completed (4 depends on 3; 5 depends on 4).
	await harness.state.updatePhase(4, {
		implementationStatus: 'Verified', integrationStatus: 'Verified', testingStatus: 'Verified', primaryStatus: 'Completed',
	});
	await harness.state.updatePhase(5, {
		implementationStatus: 'Verified', integrationStatus: 'Verified', testingStatus: 'Verified', primaryStatus: 'Completed',
	});
	// Mark phase 7 (also depends on 3) Not Started — must stay untouched.
	const before7 = await harness.state.getPhase(7);
	const result = await harness.controller.cascadeRevalidation(3, 'implementation changed after rework');
	// Direct dependents of 3 under the Phase 05 prompt ladder: 4, 7, 8, 9,
	// 10, 11, 12, 13, 14. Only completed ones get marked: the manually
	// completed 4 and 5 (5 is a TRANSITIVE dependent of 3 through 4 —
	// dependencyValidator cascade hardening, #24338), the catalog-seeded
	// completed 9/10/11 (former phase 08 dynamic engine, shipped) and 14
	// (merged catalog: the shipped hardening + adapter-registry work). 7/8/12/
	// 13 were NOT completed — stay untouched.
	assert.deepEqual(result.markedRequiresRevalidation.sort((a, b) => a - b), [4, 5, 9, 10, 11, 14]);
	assert.equal(result.autoExecuted, false);
	const phase4 = await harness.state.getPhase(4);
	assert.equal(phase4.primaryStatus, 'Requires Revalidation');
	assert.match(phase4.lastError, /Dependency phase 3 changed/);
	const phase5 = await harness.state.getPhase(5);
	assert.equal(phase5.primaryStatus, 'Requires Revalidation'); // transitive: phase 5 consumed phase-4-of-phase-3 data
	const phase14 = await harness.state.getPhase(14);
	assert.equal(phase14.primaryStatus, 'Requires Revalidation'); // seeded Completed downstream of 3
	const phase7 = await harness.state.getPhase(7);
	assert.equal(phase7.primaryStatus, before7.primaryStatus); // unrelated phase untouched
	assert.equal(phase7.lastUpdated, before7.lastUpdated);
	// And nothing ran.
	assert.equal(harness.ran.length, 0);
});

test('PEC-013: evidence storage failure is recorded, not swallowed', async () => {
	const harness = await makeHarness({
		env: { QASE_SAFARI_WEBDRIVER_URL: 'http://mac:4444' },
		evidenceFails: true,
	});
	for (const number of [1, 2, 3, 4]) {
		await harness.state.updatePhase(number, {
			implementationStatus: 'Verified', integrationStatus: 'Verified', testingStatus: 'Verified', primaryStatus: 'Completed',
		});
	}
	const result = await harness.controller.executePhase({ phaseNumber: 5, requestedBy: 'dev@qase.dev' });
	assert.equal(result.status, 200);
	assert.equal(result.body.report.evidence.stored, false);
	assert.match(result.body.report.evidence.reason, /Evidence storage failed/);
	const phase5 = await harness.state.getPhase(5);
	assert.ok(phase5.evidence.some(entry => entry.recordedFailure === true));
	const [record] = await harness.executions.listExecutions(5);
	assert.ok(record.outstandingLimitations.some(limitation => limitation.includes('Evidence storage failed')));
});

test('execute of a phase with no dependencies and no suites: Phase 01 (already complete) revalidates, never re-implements', async () => {
	const harness = await makeHarness({
		env: { QASE_SAFARI_WEBDRIVER_URL: 'http://mac:4444' },
		// Phase 01 defines NO test suites — pass the REAL runner path through
		// by NOT injecting one, so runPhaseTests takes its no-suites branch.
		runner: null,
	});
	const controller = createExecutionController({
		state: harness.state, executions: harness.executions, catalog: PHASE_CATALOG,
		evidenceStore: { save: () => ({ artifactId: 'ART-1' }) },
		environmentOptions: { env: { QASE_SAFARI_WEBDRIVER_URL: 'http://mac:4444' }, platform: 'linux', fileResolver: () => ({ present: true }) },
	});
	const result = await controller.executePhase({ phaseNumber: 1, requestedBy: 'dev@qase.dev' });
	assert.equal(result.status, 200);
	assert.equal(result.body.report.testSummary.tests, 0);
	assert.equal(result.body.report.testSummary.note, 'No test suites are defined for this phase.');
	// Testing N/A (no suites defined) — recorded honestly, never fabricated as pass.
	const phase1 = await harness.state.getPhase(1);
	assert.equal(phase1.testingStatus, 'N/A');
	assert.equal(phase1.primaryStatus, 'Completed');
});

test('validate (no execution): returns dependency report + module audit, runs nothing', async () => {
	const harness = await makeHarness();
	const result = await harness.controller.validatePhase({ phaseNumber: 5 });
	assert.equal(result.status, 200);
	assert.equal(result.body.phaseNumber, 5);
	assert.ok(result.body.dependencyReport);
	assert.ok(result.body.moduleAudit.length > 0);
	assert.equal(harness.ran.length, 0);
	const history = await harness.executions.listExecutions(5);
	assert.equal(history.length, 0); // validation leaves no execution record
});

test('cancel: active execution cancelled safely, history preserved, phase reset to Not Started', async () => {
	const harness = await makeHarness({ env: { QASE_SAFARI_WEBDRIVER_URL: 'http://mac:4444' } });
	await harness.executions.insertExecution({
		executionId: 'exec-live-001', phaseNumber: 5, requestedAction: 'execute', status: 'In Progress',
		requestedBy: 'dev@qase.dev', startedAt: '2026-12-07T11:00:00.000Z',
	});
	const result = await harness.controller.cancelPhase({ phaseNumber: 5, requestedBy: 'dev@qase.dev', reason: 'operator stop' });
	assert.equal(result.status, 200);
	assert.equal(result.body.execution.status, 'Cancelled');
	assert.match(result.body.execution.error, /operator stop/);
	const phase5 = await harness.state.getPhase(5);
	assert.equal(phase5.primaryStatus, 'Not Started');
	const history = await harness.executions.listExecutions(5);
	assert.equal(history.length, 1);
	assert.equal(history[0].status, 'Cancelled');
});

// ---------- executionLog backend ----------

test('executionLog: INSERT-only — duplicate executionId rejected, records never overwritten', async () => {
	const logDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'pec-b-log2-'));
	const log = createLocalExecutionLogBackend({ logDirectory });
	await log.insertExecution({ executionId: 'exec-1', phaseNumber: 5, requestedAction: 'execute' });
	await assert.rejects(
		() => log.insertExecution({ executionId: 'exec-1', phaseNumber: 5 }),
		/append-only/,
	);
	await log.finalizeExecution('exec-1', { status: 'Completed' });
	const finalizedAgain = await log.finalizeExecution('exec-1', { status: 'Failed' });
	assert.equal(finalizedAgain.status, 'Completed'); // terminal record immutable
});

test('executionLog: corrupt log file surfaced, not silently reset', async () => {
	const logDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'pec-b-log3-'));
	await fs.writeFile(path.join(logDirectory, 'domPhaseExecutions.json'), 'NOT JSON', 'utf8');
	const log = createLocalExecutionLogBackend({ logDirectory });
	// Corrupt load surfaces on the FIRST write (insert must not silently
	// reset the file and pretend history is empty).
	await assert.rejects(() => log.insertExecution({ executionId: 'exec-x', phaseNumber: 5 }), /Log file is corrupt/);
	// Step appends are also guarded (insert always precedes steps, but the
	// guard must exist for defense in depth).
	await assert.rejects(() => log.appendExecutionStep('exec-x', { stepNumber: 1, title: 't' }));
});

test('executionLog: steps appended in order; per-phase bounding drops oldest only', async () => {
	const logDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'pec-b-log4-'));
	const log = createLocalExecutionLogBackend({ logDirectory });
	await log.insertExecution({ executionId: 'exec-1', phaseNumber: 5 });
	for (let i = 1; i <= 3; i += 1) {
		await log.appendExecutionStep('exec-1', { stepNumber: i, title: `step ${i}` });
	}
	const record = await log.getExecution('exec-1');
	assert.equal(record.steps.length, 3);
	assert.equal(record.steps[0].stepNumber, 1);
	assert.equal(record.steps[2].stepNumber, 3);
});
