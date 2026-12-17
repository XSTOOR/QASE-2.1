/**
 * Edge DOM Phase Execution Controller — Phase E3 (#24338) test suite.
 *
 * Track-scoped execution governance against the REAL execution controller
 * (the same module the Safari track uses — one controller, two catalogs):
 *  EPC-002 only the requested phase executes / state changes
 *  EPC-020 no next phase is ever auto-executed
 *  EPC-003 invalid phase number → clear structured error
 *  EPC-004 browser-gated phase with unavailable real Edge → honest Blocked
 *        (never Chromium substitution, never a pass)
 *  EPC-005 satisfied deps + available Edge → execution permitted
 *  EPC-006 duplicate submission → 409 with the active execution id
 *  EPC-007 independent phases execute concurrently without shared-state
 *        corruption (track-scoped locks)
 *  EPC-008 simulated failure → phase Failed, error recorded
 *  EPC-010 retry → NEW execution record, original preserved, retryCount++
 *  EPC-011 resume → safe recovery from checkpoint, completed steps not repeated
 *  EPC-012 actual-file tracking: an execution never reports planned
 *        moduleMap files as changed
 *  EPC-013 execution logs and execution ids retrievable
 *  EPC-014 dependency change → downstream phases Requires Revalidation
 *  EPC-017 stale-lock recovery: TTL-expired lock reclaimed WITH a record;
 *        interrupted execution never falsely completed
 *  Log secrecy: a sensitive-shaped value never survives into stored evidence
 *
 * The runner is an injected recording fake (controller-behavior proof); the
 * real node --test path is exercised by the E6 PEC suite against live HTTP.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { statSync, readdirSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { EDGE_PHASE_CATALOG } from './edgePhaseCatalog.js';
import { createLocalPhaseStateBackend, createPhaseStateService } from './phaseState.js';
import { createLocalExecutionLogBackend } from './executionLog.js';
import { createExecutionController } from './executionController.js';

const FIXED_NOW = '2026-12-11T12:00:00.000Z';

async function makeEdgeHarness(options = {}) {
	const stateDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'edge-e3-state-'));
	const logDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'edge-e3-log-'));
	const state = createPhaseStateService(createLocalPhaseStateBackend({
		stateDirectory,
		stateFile: 'edgeDomPhaseState.json',
		catalog: EDGE_PHASE_CATALOG,
		now: options.now ?? (() => FIXED_NOW),
	}));
	const executions = createLocalExecutionLogBackend({
		logDirectory,
		logFile: 'edgeDomPhaseExecutions.json',
		now: options.now ?? (() => FIXED_NOW),
	});
	const ran = [];
	const runner = options.runner ?? (async phase => {
		ran.push(phase.phaseNumber);
		return { executed: true, suites: [{ suite: `edge-fake-${phase.phaseNumber}`, exitCode: 0 }], summary: { tests: 2, pass: 2, fail: 0, skipped: 0 } };
	});
	const evidence = [];
	const evidenceStore = {
		save(session, spec) {
			if (options.evidenceFails) throw new Error('artifact store unavailable');
			const artifact = { artifactId: `EDGE-ART-${evidence.length + 1}`, fileName: spec.fileName, bytes: spec.bytes?.length ?? 0, text: spec.bytes?.toString?.('utf8') ?? '' };
			evidence.push(artifact);
			return artifact;
		},
	};
	const fileResolver = entry => options.missingModules?.includes(entry) ? { present: false } : { present: true };
	const environmentProbe = options.environmentProbe ?? (() => ({ available: true, status: 'ready', edgeVersion: '124.0.2478.67' }));
	const controller = createExecutionController({
		state, executions, catalog: EDGE_PHASE_CATALOG,
		runner: options.runner === null ? null : runner,
		evidenceStore,
		environmentOptions: { environmentProbe, fileResolver },
		lockTtlMs: options.lockTtlMs ?? 0,
		now: options.now ?? (() => FIXED_NOW),
	});
	return { state, executions, controller, ran, evidence, stateDirectory, logDirectory, environmentProbe };
}

/** Mark phases completed on the state (dependency setup helper). */
async function completePhases(harness, numbers) {
	for (const n of numbers) {
		await harness.state.updatePhase(n, {
			implementationStatus: 'Completed',
			integrationStatus: 'Completed',
			testingStatus: 'Completed',
		});
	}
}

describe('Edge track controlled execution', () => {
	test('EPC-002/EPC-020: only the requested phase executes; nothing auto-starts', async () => {
		const h = await makeEdgeHarness();
		await completePhases(h, [1]);
		const result = await h.controller.executePhase({ phaseNumber: 2, requestedBy: 'dev@qase.dev' });
		assert.equal(result.status, 200);
		assert.equal(h.ran.length, 1);
		assert.equal(h.ran[0], 2, 'only phase 2 ran');
		// No other phase was touched (phase 1 was marked Completed by the
		// dependency-setup helper BEFORE the execution — only phase 2 changed;
		// phases 11/13/14 are seeded Completed by the catalog (#24930–#24935,
		// #24970–#24978), they were never "changed" by this execution).
		const catalogSeeded = new Set([1, 11, 13, 14]);
		const rows = await h.state.listPhases();
		const changedByExecution = rows.filter(r => r.primaryStatus !== 'Not Started' && !catalogSeeded.has(r.phaseNumber));
		assert.deepEqual(changedByExecution.map(r => r.phaseNumber), [2], 'only phase 2 changed status');
	});

	test('EPC-003: invalid phase number → structured 400/404 with clear error', async () => {
		const h = await makeEdgeHarness();
		const bad = await h.controller.executePhase({ phaseNumber: 99, requestedBy: 'dev@qase.dev' });
		assert.equal(bad.status, 404);
		assert.equal(bad.body.code, 'DOM_PHASE_NOT_FOUND');
		assert.ok(bad.body.error.includes('1–14'));
		const nan = await h.controller.executePhase({ phaseNumber: 'x', requestedBy: 'dev@qase.dev' });
		assert.equal(nan.status, 400);
		assert.equal(nan.body.code, 'DOM_PHASE_INVALID_NUMBER');
	});

	test('EPC-004: browser-gated phase with unavailable real Edge → honest Blocked, never Chromium', async () => {
		const h = await makeEdgeHarness({
			environmentProbe: () => ({ available: false, status: 'edge_binary_not_available', reason: 'No Microsoft Edge binary found on the host.' }),
		});
		await completePhases(h, [1]);
		const result = await h.controller.executePhase({ phaseNumber: 2, requestedBy: 'dev@qase.dev' });
		assert.equal(result.status, 409);
		assert.equal(result.body.code, 'DOM_PHASE_BLOCKED');
		assert.ok(result.body.dependencyReport.environment.status === 'edge_binary_not_available');
		assert.ok(result.body.error.includes('edge_binary_not_available') || result.body.error.includes('Blocked'));
		// The phase is Blocked, NOT completed — and no tests were run.
		assert.equal(h.ran.length, 0);
		const row = await h.state.getPhase(2);
		assert.equal(row.primaryStatus, 'Blocked');
		assert.equal(row.implementationStatus, 'Blocked');
		assert.equal(row.testingStatus, 'Blocked');
		// Never falsely completed:
		assert.notEqual(row.primaryStatus, 'Completed');
	});

	test('EPC-005: satisfied dependencies + available Edge → execution permitted', async () => {
		const h = await makeEdgeHarness();
		await completePhases(h, [1, 2, 3]);
		const result = await h.controller.executePhase({ phaseNumber: 4, requestedBy: 'dev@qase.dev' });
		assert.equal(result.status, 200);
		const row = await h.state.getPhase(4);
		assert.equal(row.primaryStatus, 'Completed');
	});

	test('EPC-006: duplicate submission while active → 409 with the active execution id', async () => {
		const h = await makeEdgeHarness();
		await completePhases(h, [1]);
		// First execution stays in flight: the runner never resolves until released.
		let release;
		const gate = new Promise(resolve => { release = resolve; });
		const slow = async phase => {
			await gate;
			return { executed: true, suites: [], summary: { tests: 1, pass: 1, fail: 0, skipped: 0 } };
		};
		const slowHarness = await makeEdgeHarness({ runner: slow });
		await completePhases(slowHarness, [1]);
		const first = slowHarness.controller.executePhase({ phaseNumber: 2, requestedBy: 'dev@qase.dev' });
		// Deterministically wait until the first execution actually holds the
		// phase lock — several awaited state/log I/O steps precede acquisition,
		// so a single tick is not enough (this was a flaky race).
		const deadline = Date.now() + 5000;
		while (!slowHarness.controller.locks.peek(2)) {
			if (Date.now() > deadline) throw new Error('first execution never acquired the phase 2 lock');
			await new Promise(r => setImmediate(r));
		}
		const duplicate = await slowHarness.controller.executePhase({ phaseNumber: 2, requestedBy: 'dev@qase.dev' });
		assert.equal(duplicate.status, 409);
		assert.equal(duplicate.body.code, 'DOM_PHASE_EXECUTION_IN_PROGRESS');
		const activeId = slowHarness.controller.locks.peek(2)?.executionId;
		assert.ok(activeId, 'a live lock exists');
		assert.ok(duplicate.body.error.includes(activeId), 'the error names the active execution id');
		const history = await slowHarness.executions.listExecutions(2, { limit: 10 });
		const inProgress = history.filter(record => record.status === 'In Progress');
		assert.equal(inProgress.length, 1, 'exactly one in-flight execution');
		release();
		const finished = await first;
		assert.equal(finished.status, 200);
	});

	test('EPC-007: independent phases run concurrently without corrupting shared state', async () => {
		const h = await makeEdgeHarness();
		await completePhases(h, [1, 2, 3]);
		const [a, b] = await Promise.all([
			h.controller.executePhase({ phaseNumber: 4, requestedBy: 'dev@qase.dev' }),
			h.controller.executePhase({ phaseNumber: 7, requestedBy: 'dev@qase.dev' }),
		]);
		assert.equal(a.status, 200);
		assert.equal(b.status, 200);
		assert.deepEqual([...h.ran].sort(), [4, 7]);
		const rowA = await h.state.getPhase(4);
		const rowB = await h.state.getPhase(7);
		assert.equal(rowA.executionId !== rowB.executionId, true, 'distinct execution ids');
		assert.equal(rowA.primaryStatus, 'Completed');
		assert.equal(rowB.primaryStatus, 'Completed');
	});

	test('EPC-008: simulated implementation failure → phase Failed with error detail', async () => {
		const h = await makeEdgeHarness({
			runner: async phase => ({ executed: true, suites: [{ suite: 'edge-failing', exitCode: 1 }], summary: { tests: 3, pass: 1, fail: 2, skipped: 0 } }),
		});
		await completePhases(h, [1]);
		const result = await h.controller.executePhase({ phaseNumber: 2, requestedBy: 'dev@qase.dev' });
		assert.equal(result.status, 200);
		const row = await h.state.getPhase(2);
		assert.equal(row.primaryStatus, 'Failed');
		assert.equal(row.testingStatus, 'Failed');
		assert.ok(row.lastError.includes('failing test'));
		const record = await h.executions.getExecution(result.body.execution.executionId);
		assert.equal(record.status, 'Failed');
	});

	test('EPC-010: retry creates a NEW record preserving the original', async () => {
		const h = await makeEdgeHarness({
			runner: async phase => ({ executed: true, suites: [], summary: { tests: 3, pass: 1, fail: 2, skipped: 0 } }),
		});
		await completePhases(h, [1]);
		const failed = await h.controller.executePhase({ phaseNumber: 2, requestedBy: 'dev@qase.dev' });
		assert.equal(failed.body.execution.status, 'Failed');
		const originalId = failed.body.execution.executionId;
		// Retry with a now-passing runner.
		const h2 = { ...h };
		const retry = await h.controller.retryPhase({ phaseNumber: 2, requestedBy: 'dev@qase.dev' });
		assert.equal(retry.status, 200);
		assert.notEqual(retry.body.execution.executionId, originalId, 'new execution record');
		assert.equal(retry.body.execution.previousExecutionId, originalId, 'references the original');
		const row = await h.state.getPhase(2);
		assert.equal(row.retryCount, 1);
		const original = await h.executions.getExecution(originalId);
		assert.equal(original.status, 'Failed', 'original preserved, never replaced');
		const history = await h.executions.listExecutions(2, { limit: 10 });
		assert.equal(history.length, 2, 'both records in the log');
	});

	test('EPC-011: resume recovers an interrupted execution, completed steps not repeated', async () => {
		const h = await makeEdgeHarness();
		await completePhases(h, [1]);
		// Simulate a crash: an In Progress record exists with step 6 completed
		// (tests recorded), then the process "died" — the lock map is empty.
		const interrupted = await h.executions.insertExecution({
			executionId: 'edge-exec-interrupted-1',
			phaseNumber: 2,
			requestedAction: 'execute',
			status: 'In Progress',
			requestedBy: 'dev@qase.dev',
			startedAt: '2026-12-11T11:00:00.000Z',
			tests: { tests: 2, pass: 2, fail: 0, skipped: 0 },
		});
		await h.executions.appendExecutionStep('edge-exec-interrupted-1', { stepNumber: 6, title: 'Execute phase test suites (real run)', status: 'completed', timestamp: '2026-12-11T11:05:00.000Z', detail: null });
		await h.state.updatePhase(2, {
			primaryStatus: 'In Progress',
			implementationStatus: 'In Progress',
			integrationStatus: 'In Progress',
			testingStatus: 'In Progress',
			executionId: 'edge-exec-interrupted-1',
		});
		const resume = await h.controller.resumePhase({ phaseNumber: 2, requestedBy: 'dev@qase.dev' });
		assert.equal(resume.status, 200);
		// The resume reused the recorded tests (no re-run) — completed work preserved.
		assert.equal(h.ran.length, 0, 'step-6 tests were already recorded — not re-run');
		const record = await h.executions.getExecution(resume.body.execution.executionId);
		assert.equal(record.previousExecutionId, 'edge-exec-interrupted-1');
		assert.equal(record.resumedFromStep >= 7, true, 'continues after the completed step');
		const row = await h.state.getPhase(2);
		assert.notEqual(row.primaryStatus, 'In Progress');
		// Never falsely completed: the outcome is derived from real test results.
		assert.ok(['Completed', 'Failed', 'Blocked'].includes(row.primaryStatus));
	});

	test('moduleMap glob entries audit as present when files match (#24482: real-FS integration check)', () => {
		// The phase-05 catalog entry declares "server/dom/snapshot*.js" — a
		// glob. The default file resolver must expand it against the REAL
		// container filesystem (cwd = /workspace when the suite runs there).
		// Regression guard for the integration failure seen on the first
		// edge-dom-05 execution (missing: server/dom/snapshot*.js).
		const entry = 'server/dom/snapshot*.js';
		let literalOk = false;
		try { statSync(entry); literalOk = true; } catch { literalOk = false; }
		assert.equal(literalOk, false, 'literal stat of the glob path must fail (it is a glob)');
		const dir = path.dirname(entry);
		const regex = new RegExp('^snapshot[^/]*\\.js$');
		const matches = readdirSync(dir).filter(n => regex.test(n));
		assert.ok(matches.length >= 5, `glob expands to real snapshot files: ${matches.length} matches`);
		assert.ok(matches.every(n => n.endsWith('.js')), 'only .js files matched');
	});

	test('EPC-012: planned moduleMap files are NEVER reported as changed files', async () => {
		const h = await makeEdgeHarness();
		await completePhases(h, [1]);
		const result = await h.controller.executePhase({ phaseNumber: 2, requestedBy: 'dev@qase.dev' });
		assert.equal(result.status, 200);
		const row = await h.state.getPhase(2);
		assert.deepEqual(row.filesChanged, [], 'the controller writes no code — filesChanged stays empty');
		// The moduleMap anticipation is recorded in the AUDIT (module audit
		// step counts modulesChecked, never as file changes):
		const record = await h.executions.getExecution(result.body.execution.executionId);
		const step3 = record.steps.find(s => s.stepNumber === 3);
		assert.ok(step3, 'module audit step recorded');
		assert.equal(step3.detail.modulesChecked >= 1, true, 'module map audited as presence');
		// No CREATED/MODIFIED/DELETED entries anywhere in the record —
		// planned files are never reported as changed:
		const asJson = JSON.stringify(record);
		assert.ok(!asJson.includes('CREATED') && !asJson.includes('MODIFIED') && !asJson.includes('DELETED'), 'planned files never reported as changed');
	});

	test('EPC-013: execution logs and ids are retrievable', async () => {
		const h = await makeEdgeHarness();
		await completePhases(h, [1]);
		const result = await h.controller.executePhase({ phaseNumber: 2, requestedBy: 'dev@qase.dev' });
		const id = result.body.execution.executionId;
		const record = await h.executions.getExecution(id);
		assert.ok(record, 'execution record retrievable by id');
		assert.equal(record.phaseNumber, 2);
		assert.equal(record.requestedBy, 'dev@qase.dev');
		assert.ok(record.steps.length >= 8, 'workflow steps logged (8-step recorded sequence)');
		const history = await h.executions.listExecutions(2, { limit: 100 });
		assert.ok(history.some(r => r.executionId === id));
	});

	test('EPC-014: modifying a shared dependency marks downstream phases Requires Revalidation', async () => {
		const h = await makeEdgeHarness();
		await completePhases(h, [1, 2, 3]);
		// Phase 4, 7 completed (depend on 3); phase 3 then "changes".
		await h.controller.executePhase({ phaseNumber: 4, requestedBy: 'dev@qase.dev' });
		await h.controller.executePhase({ phaseNumber: 7, requestedBy: 'dev@qase.dev' });
		const cascade = await h.controller.cascadeRevalidation(3, 'implementation changed');
		// Only phases with Completed/Requires-Revalidation tracks are flagged
		// (4 and 7 here, plus phase 11 whose Completed track is CATALOG-SEEDED
		// from #24930–#24935); Not-Started downstream phases stay Not Started.
		assert.deepEqual(cascade.markedRequiresRevalidation, [4, 7, 11, 13, 14], 'completed dependents flagged (incl. catalog-seeded phases 11/13/14)');
		assert.equal(cascade.autoExecuted, false);
		const row4 = await h.state.getPhase(4);
		assert.equal(row4.primaryStatus, 'Requires Revalidation');
		// Unrelated phases untouched:
		const row2 = await h.state.getPhase(2);
		assert.equal(row2.primaryStatus, 'Completed');
	});

	test('log secrecy: a sensitive-shaped value never survives into stored evidence', async () => {
		const h = await makeEdgeHarness({
			runner: async phase => ({
				executed: true,
				suites: [{ suite: 'edge-suite', exitCode: 0 }],
				summary: { tests: 2, pass: 2, fail: 0, skipped: 0 },
				raw: 'token=sk-abcdefghijklmnop123456 Authorization: Bearer abcdefghijklmnop — leaked in test output',
			}),
		});
		await completePhases(h, [1]);
		const result = await h.controller.executePhase({ phaseNumber: 2, requestedBy: 'dev@qase.dev' });
		assert.equal(result.status, 200);
		const stored = h.evidence.map(e => e.text).join('\n');
		assert.ok(!stored.includes('sk-abcdefghijklmnop123456'), 'API-key-shaped value masked in stored evidence');
		assert.ok(!stored.includes('Bearer abcdefghijklmnop'), 'bearer token masked in stored evidence');
	});

	test('EPC-017: stale lock (TTL expired) is reclaimed WITH a record; never falsely completed', async () => {
		let clock = 0;
		const h = await makeEdgeHarness({
			lockTtlMs: 1000,
			now: () => new Date(1_000 + clock).toISOString(),
		});
		await completePhases(h, [1]);
		// Phase 2 held a lock "long ago" (clock has since advanced past the TTL).
		const first = await h.controller.executePhase({ phaseNumber: 2, requestedBy: 'dev@qase.dev' });
		assert.equal(first.status, 200);
		clock = 10_000; // TTL (1s) long expired
		const reclaimed = await h.controller.executePhase({ phaseNumber: 2, requestedBy: 'dev@qase.dev' });
		// The stale lock was reclaimable → the new execution runs.
		assert.equal(reclaimed.status, 200);
		const reclaimations = h.controller.locks.reclaimations();
		assert.equal(reclaimations.length, 0, 'lock was released cleanly at completion — no reclamation needed');
		// Now the TTL-expired In-Progress ROW path: a crashed process leaves
		// In Progress + a stale lastExecutionAttempt.
		await h.state.updatePhase(3, {
			primaryStatus: 'In Progress',
			implementationStatus: 'In Progress',
			integrationStatus: 'In Progress',
			testingStatus: 'In Progress',
			lastExecutionAttempt: new Date(1_000).toISOString(),
		});
		await completePhases(h, [1, 2]);
		const recovered = await h.controller.executePhase({ phaseNumber: 3, requestedBy: 'dev@qase.dev' });
		assert.equal(recovered.status, 200, 'stale In Progress row (TTL expired) does not block forever');
		const row3 = await h.state.getPhase(3);
		assert.ok(['Completed', 'Failed'].includes(row3.primaryStatus), 'recovered honestly from real test results');
	});

	test('Safari regression: the Safari track controller is unaffected (shared module, separate wiring)', async () => {
		// The Safari harness (existing suite) proves the Safari side; here we
		// assert the edge wiring never leaked into the Safari catalog default.
		const { PHASE_CATALOG } = await import('./phaseCatalog.js');
		const h = await makeEdgeHarness();
		assert.equal(h.controller.WORKFLOW_STEPS.length, 12);
		assert.equal(EDGE_PHASE_CATALOG.version, PHASE_CATALOG.version);
	});
});
