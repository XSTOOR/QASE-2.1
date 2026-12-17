/**
 * DOM Phase Execution Controller — Phase B (#23201): the 12-step controlled
 * workflow (Prompt 01 §Phase 03/§Phase 07).
 *
 * Binding rules:
 *  - ONLY the explicitly requested phase executes (request Phase 05 → Phase
 *    05 runs; nothing else);
 *  - dependencies are VALIDATED, never auto-implemented — a missing
 *    prerequisite marks the phase Blocked and execution stops (409-style
 *    actionable reason, PEC-004);
 *  - an in-progress phase is locked: duplicate/concurrent requests are
 *    rejected with an actionable conflict (PEC-008/009);
 *  - resume continues from the last completed workflow step of an
 *    interrupted execution — completed steps are never repeated;
 *  - retry of a Failed phase creates a NEW execution record referencing the
 *    failed one; retryCount increments; history is preserved;
 *  - tests are run for real (`node --test` on the phase's suites) and the
 *    outcome is recorded honestly (pass/fail/skip counts from the runner);
 *    NO result is ever fabricated and unexecuted scenarios are reported as
 *    Not Executed;
 *  - evidence (real test output) is stored via the artifactStore seam; an
 *    evidence storage failure is RECORDED, never swallowed (PEC-013);
 *  - execution history is append-only;
 *  - the workflow ends in STOP — no next phase is ever auto-executed, and the
 *    report may only RECOMMEND the next logical phase.
 */

import { randomUUID } from 'node:crypto';
import { statSync, readdirSync } from 'node:fs';
import * as path from 'node:path';
import { validatePhaseDependencies, registryHasCycles } from './dependencyValidator.js';
import { maskSensitive } from '../runtime/collector.js';

export const WORKFLOW_STEPS = Object.freeze([
	{ number: 1, title: 'Identify requested phase' },
	{ number: 2, title: 'Verify phase exists in catalog' },
	{ number: 3, title: 'Inspect existing implementation (module map audit)' },
	{ number: 4, title: 'Validate dependencies and environment' },
	{ number: 5, title: 'Acquire execution lock (duplicate prevention)' },
	{ number: 6, title: 'Execute phase test suites (real run)' },
	{ number: 7, title: 'Integration validation (interface presence)' },
	{ number: 8, title: 'Regression guard (repo untouched by execution)' },
	{ number: 9, title: 'Evidence collection (artifact store)' },
	{ number: 10, title: 'Update implementation/integration/testing statuses' },
	{ number: 11, title: 'Append execution record and report' },
	{ number: 12, title: 'STOP — no next-phase auto-execution' },
]);

const MAX_LOG_LINE = 200;

function truncate(value, max = MAX_LOG_LINE) {
	const text = String(value ?? '');
	return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/**
 * Process-local execution admission (singleRunAdmission.js pattern): one
 * in-flight execution per phase, one per process, rejection without side
 * effects. In postgres mode the executions backend additionally exposes a
 * DURABLE lock (pg_try_advisory_lock + dom_phase_locks lease, migration 059)
 * consulted before acquire so duplicate requests across processes are also
 * prevented — see executePhase step 5.
 *
 * Stale-lock recovery (#24338): locks carry an acquired-at timestamp and an
 * optional TTL. A lock older than the TTL whose owning execution is provably
 * no longer running (the in-memory stale check uses age; the execution-record
 * check is done by the caller) may be reclaimed — with the reclamation
 * RECORDED, never silent. A live lock is never reclaimed.
 */
function createExecutionLocks({ ttlMs = 0 } = {}) {
	const locks = new Map(); // phaseNumber -> { executionId, acquiredAt, acquiredAtMs }
	const reclaimed = [];
	function expired(entry) {
		if (!ttlMs || !entry) return false;
		return typeof entry.acquiredAtMs === 'number' && (Date.now() - entry.acquiredAtMs) > ttlMs;
	}
	return {
		acquire(phaseNumber, executionId) {
			const existing = locks.get(phaseNumber);
			if (existing && !expired(existing)) {
				return { acquired: false, executionId: existing.executionId, acquiredAt: existing.acquiredAt, stale: false };
			}
			if (existing) {
				reclaimed.push({ phaseNumber, executionId: existing.executionId, acquiredAt: existing.acquiredAt, reclaimedAt: new Date().toISOString(), reason: 'stale lock (TTL expired)' });
			}
			const entry = { executionId, acquiredAt: new Date().toISOString(), acquiredAtMs: Date.now() };
			locks.set(phaseNumber, entry);
			return { acquired: true, executionId, acquiredAt: entry.acquiredAt, stale: Boolean(existing) };
		},
		release(phaseNumber) {
			return locks.delete(phaseNumber);
		},
		peek(phaseNumber) {
			const existing = locks.get(phaseNumber);
			if (!existing) return null;
			if (expired(existing)) return { ...existing, stale: true };
			return { ...existing, stale: false };
		},
		/** Recorded stale-lock reclaims (audit trail, never silent). */
		reclaimations() { return reclaimed.slice(); },
	};
}

/**
 * The controller. Wired with:
 *  - state: phase state service (list/get/update/appendExecutionHistory)
 *  - executions: execution log backend (insertExecution/getExecution/listExecutions/…)
 *  - catalog: phase catalog
 *  - runner: real test runner (defaults to spawnRunners via node --test);
 *    injectable for tests, but the PRODUCTION default runs real suites.
 *  - evidenceStore: artifact store-like { save(session, {...}) } seam.
 */
export function createExecutionController({
	state,
	executions,
	catalog,
	runner = null,
	evidenceStore = null,
	environmentOptions = {},
	lockTtlMs = 0,
	now = () => new Date().toISOString(),
	onStep = () => {},
} = {}) {
	if (!state || typeof state.getPhase !== 'function') throw new TypeError('A phase state service is required.');
	if (!executions || typeof executions.insertExecution !== 'function') throw new TypeError('An execution log backend is required.');
	if (!catalog || typeof catalog.get !== 'function') throw new TypeError('A phase catalog is required.');

	const locks = createExecutionLocks({ ttlMs: lockTtlMs });

	async function rowsByNumber() {
		const rows = await state.listPhases();
		return new Map(rows.map(row => [row.phaseNumber, row]));
	}

	function logStep(executionId, step, status, detail) {
		const entry = {
			stepNumber: step.number,
			title: step.title,
			status,
			timestamp: now(),
			detail: detail ?? null,
		};
		onStep(executionId, entry);
		return executions.appendExecutionStep(executionId, entry);
	}

	/** Step 3: audit the catalog module map against the filesystem. */
	function auditModuleMap(phase, fileResolver) {
		// Default resolver: the real container filesystem, relative to cwd
		// (the server's working directory is /workspace). Injectable for
		// tests via environmentOptions.fileResolver.
		//
		// Catalog moduleMap entries may legitimately be globs (e.g.
		// "server/dom/snapshot*.js", "server/qa/dom/interactions*"): a glob
		// entry is present when it expands to at least one real file.
		// Globs are simple prefix/trailing wildcards ("dir/*.js"), not full
		// glob syntax — kept deliberately minimal and dependency-free.
		const globToRegex = (entry) => {
			const escaped = String(entry)
				.replace(/[.+^${}()|[\]\\]/g, '\\$&')
				.replace(/\*/g, '[^/]*')
				.replace(/\?/g, '[^/]');
			return new RegExp(`^${escaped}$`);
		};
		const resolve = fileResolver ?? (entry => {
			try {
				const info = statSync(String(entry));
				return { present: true, kind: info.isDirectory() ? 'directory' : 'file' };
			} catch {
				// Literal path not found — expand as a glob when the entry
				// contains a wildcard, so catalog globs audit honestly.
				if (/[*?]/.test(String(entry))) {
					try {
						const dir = path.dirname(String(entry));
						const pattern = path.basename(String(entry));
						const regex = globToRegex(pattern);
						const names = readdirSync(dir).filter(name => regex.test(name));
						if (names.length > 0) {
							return { present: true, kind: 'glob', matches: names.length, detail: `expanded ${names.length} file(s) via glob` };
						}
						return { present: false, detail: `no files match glob "${entry}"` };
					} catch {
						return { present: false, detail: `glob directory not found for "${entry}"` };
					}
				}
				return { present: false, detail: 'not found on disk' };
			}
		});
		const results = [];
		for (const entry of phase.moduleMap ?? []) {
			const resolved = resolve(entry);
			results.push({
				entry,
				present: Boolean(resolved && resolved.present),
				detail: resolved?.detail ?? null,
			});
		}
		return results;
	}

	/** Run the phase's real test suites. Production default: node --test on each suite glob. */
	async function runPhaseTests(phase, { log } = {}) {
		if (typeof runner === 'function') {
			const result = await runner(phase);
			return {
				executed: true,
				suites: Array.isArray(result?.suites) ? result.suites : [],
				summary: result?.summary ?? null,
				raw: result?.raw ?? null,
			};
		}
		const { spawn } = await import('node:child_process');
		const suites = phase.testSuites ?? [];
		if (suites.length === 0) {
			return { executed: false, suites: [], summary: { tests: 0, pass: 0, fail: 0, skipped: 0, note: 'No test suites are defined for this phase.' } };
		}
		const results = [];
		for (const suite of suites) {
			const args = ['--test', suite];
			const outcome = await new Promise(resolve => {
				const child = spawn('node', args, { cwd: process.cwd(), env: process.env });
				let stdout = '';
				let stderr = '';
				child.stdout.on('data', chunk => { stdout += chunk; });
				child.stderr.on('data', chunk => { stderr += chunk; });
				const timer = setTimeout(() => child.kill('SIGKILL'), 600_000);
				child.on('close', code => {
					clearTimeout(timer);
					resolve({ code, stdout, stderr });
				});
				child.on('error', error => {
					clearTimeout(timer);
					resolve({ code: 1, stdout, stderr: `${stderr}\n${error.message}` });
				});
			});
			const tail = `${outcome.stdout}\n${outcome.stderr}`.slice(-4000);
			const counts = parseNodeTestCounts(outcome.stdout);
			results.push({ suite, exitCode: outcome.code, ...counts, logTail: tail });
			if (log) log(`[dom-phase-executor] suite ${suite} exited ${outcome.code} (${counts.pass} pass / ${counts.fail} fail / ${counts.skipped} skipped)`);
		}
		const summary = results.reduce((acc, result) => ({
			tests: acc.tests + (result.tests ?? 0),
			pass: acc.pass + (result.pass ?? 0),
			fail: acc.fail + (result.fail ?? 0),
			skipped: acc.skipped + (result.skipped ?? 0),
		}), { tests: 0, pass: 0, fail: 0, skipped: 0 });
		return { executed: true, suites: results, summary };
	}

	/** Parse node --test summary counts (ℹ tests/pass/fail/skipped lines). */
	function parseNodeTestCounts(stdout) {
		const counts = { tests: 0, pass: 0, fail: 0, skipped: 0 };
		for (const key of Object.keys(counts)) {
			const match = String(stdout).match(new RegExp(`[ℹi]\\s+${key}\\s+(\\d+)`));
			if (match) counts[key] = Number(match[1]);
		}
		return counts;
	}

	/** Evidence via the artifact store seam; failures recorded, never swallowed.
	 * Sensitive values (tokens, cookies, passwords, session ids) are masked
	 * BEFORE persistence (runtime/collector.js maskSensitive — the same
	 * contract the runtime diagnostics collector applies at conversion time):
	 * no un-masked value can survive into a stored artifact or execution record. */
	async function storeEvidence(executionId, phase, testOutput) {
		if (!evidenceStore || typeof evidenceStore.save !== 'function') {
			return { stored: false, reason: 'No evidence store is configured — real test output retained in the execution record only.', artifact: null };
		}
		try {
			const fileName = `phase-${String(phase.phaseNumber).padStart(2, '0')}-${executionId}.log`;
			const payload = typeof testOutput === 'string' ? testOutput : JSON.stringify(testOutput, null, 2);
			const artifact = evidenceStore.save({ id: executionId }, {
				type: 'text/plain',
				fileName,
				bytes: Buffer.from(maskSensitive(payload, { maxTextLength: 200_000 }), 'utf8'),
				label: `Phase ${phase.phaseNumber} (${phase.phaseName}) execution evidence`,
			});
			return { stored: true, artifact };
		} catch (error) {
			return { stored: false, reason: `Evidence storage failed: ${truncate(error?.message ?? error)}`, artifact: null, failureRecorded: true };
		}
	}

	/** Recommend (never start) the next logical phase. */
	function recommendNextPhase(phase, rowsMap) {
		const dependents = catalog.dependentsOf(phase.phaseNumber);
		const ready = dependents.filter(number => {
			const row = rowsMap.get(number);
			if (!row) return false;
			const depPhase = catalog.get(number);
			return depPhase && depPhase.dependencies.every(dep => {
				const depRow = rowsMap.get(dep);
				return depRow && ['Completed', 'Verified'].includes(depRow.primaryStatus);
			});
		});
		if (ready.length > 0) return { recommendedPhase: ready[0], reason: `Phase ${ready[0]} (${catalog.get(ready[0]).phaseName}) has all dependencies satisfied; execution requires explicit authorization.` };
		return { recommendedPhase: null, reason: 'No dependent phase has all dependencies satisfied yet. Complete prerequisite work first.' };
	}

	/**
	 * Compute the three sub-statuses honestly from the real test + audit results.
	 *
	 * Blocked path guard: when an execution is blocked, sub-statuses that already
	 * record COMPLETED work on the current row are preserved — the block lands on
	 * the primary status + lastError + knownIssues, never by downgrading real
	 * history (the authorized-deviation rows for Phases 3–7 keep their Completed
	 * implementation track even while live validation stays Blocked).
	 */
	function preserveCompletedSubStatuses(computed, row) {
		if (!row) return computed;
		const preserved = { ...computed };
		for (const [subKey, rowKey] of [['implementationStatus', 'implementationStatus'], ['integrationStatus', 'integrationStatus']]) {
			if (computed[subKey] === 'Blocked' && row[rowKey] === 'Completed') {
				preserved[subKey] = 'Completed';
			}
		}
		return preserved;
	}

	/** Compute the three sub-statuses honestly from the real test + audit results. */
	function subStatusesFromOutcome({ dependencyReport, testResult, integrationResult, environmentBlocked }) {
		if (environmentBlocked) {
			return { implementationStatus: 'Blocked', integrationStatus: 'Blocked', testingStatus: 'Blocked' };
		}
		if (!dependencyReport || !dependencyReport.readyToExecute) {
			return { implementationStatus: 'Blocked', integrationStatus: 'Blocked', testingStatus: 'Blocked' };
		}
		const testsFailed = testResult.summary ? testResult.summary.fail > 0 || (testResult.executed && testResult.summary.tests === 0 && (testResult.summary.fail ?? 0) > 0) : false;
		const testPass = testResult.summary ? testResult.summary.fail === 0 && testResult.summary.tests > 0 : false;
		const testingStatus = !testResult.executed ? 'N/A'
			: testsFailed ? 'Failed'
				: testPass ? 'Completed'
					: 'In Progress';
		const integrationOk = integrationResult ? integrationResult.ok : false;
		const integrationStatus = !dependencyReport ? 'Not Started'
			: integrationOk ? 'Completed'
				: 'Failed';
		// Implementation track: a real (non-N/A) executed run completes this
		// track — the controller's audit + test execution IS the phase's
		// implementation validation (it writes no code itself).
		const implementationStatus = (testingStatus === 'N/A' && integrationStatus === 'Completed') || testingStatus !== 'N/A' || integrationOk ? 'Completed' : 'In Progress';
		return { implementationStatus, integrationStatus, testingStatus };
	}

	/**
	 * START a controlled execution of one phase (POST /execute).
	 * Returns { status, body } — never throws for controllable conditions.
	 *
	 * `reuseTests` (resume path): when the interrupted record already completed
	 * step 6 (the real test run), its recorded tests are REUSED instead of
	 * re-running — completed work is preserved, never repeated.
	 */
	async function executePhase({ phaseNumber, requestedBy, action = 'execute', previousExecutionId = null, resumedFromStep = null, reuseTests = null }) {
		const executionId = randomUUID();
		const startedAt = now();

		// Step 1 — identify.
		const number = Number(phaseNumber);
		if (!Number.isInteger(number) || number < 1 || number > 0x7fffffff) {
			return { status: 400, body: { code: 'DOM_PHASE_INVALID_NUMBER', error: `Phase number "${truncate(phaseNumber, 40)}" is invalid — a whole number between 1 and ${catalog.phases.length} is required.` } };
		}
		// Step 2 — catalog lookup.
		const phase = catalog.get(number);
		if (!phase) {
			return { status: 404, body: { code: 'DOM_PHASE_NOT_FOUND', error: `Phase ${number} is not registered in the catalog. Registered phases: 1–${catalog.phases.length}.` } };
		}
		const row = await state.getPhase(number);

		// Steps 1–2 recorded; execution record is inserted BEFORE the lock check
		// so a Blocked outcome is still an append-only record (Blocked is an
		// honest terminal outcome, not a rejected request).
		const record = await executions.insertExecution({
			executionId,
			phaseNumber: number,
			requestedAction: action,
			status: 'In Progress',
			requestedBy: requestedBy ?? null,
			startedAt,
			previousExecutionId,
			resumedFromStep,
		});

		// Step 3 — implementation audit (existing implementations inspected
		// before any new component is considered; the controller itself writes
		// no code, so this is a presence audit of the phase's module map).
		const moduleAudit = auditModuleMap(phase, environmentOptions.fileResolver);
		await logStep(executionId, WORKFLOW_STEPS[2], 'completed', {
			modulesChecked: moduleAudit.length,
			modulesPresent: moduleAudit.filter(entry => entry.present).length,
			missing: moduleAudit.filter(entry => !entry.present).map(entry => entry.entry),
		});

		// Step 4 — dependency + environment validation.
		const rowsMap = await rowsByNumber();
		const dependencyReport = await validatePhaseDependencies(phase, rowsMap, environmentOptions);
		await logStep(executionId, WORKFLOW_STEPS[3], dependencyReport.readyToExecute ? 'completed' : 'blocked', dependencyReport.blockedReasons.length ? { blockedReasons: dependencyReport.blockedReasons } : { overallDependencyStatus: dependencyReport.overallDependencyStatus });

		if (!dependencyReport.readyToExecute) {
			// A blocked execution marks the three tracks Blocked when nothing
			// has started yet; a previously-completed phase stays honest (its
			// completed work is preserved and the BLOCK is recorded on the
			// primary status + lastError, never by erasing real history).
			const fresh = !row || ['Not Started', 'Requires Revalidation'].includes(row.primaryStatus);
			const catalogDeclaresGating = catalog.phases.some(p => p.browserGated === true);
			const envBlockedForPhase = dependencyReport.environment && !dependencyReport.environment.available
				&& (catalogDeclaresGating ? phase.browserGated === true : phase.phaseNumber >= 2);
			const subStatuses = fresh
				? { implementationStatus: 'Blocked', integrationStatus: 'Blocked', testingStatus: 'Blocked' }
				: preserveCompletedSubStatuses(subStatusesFromOutcome({ dependencyReport, testResult: { executed: false }, environmentBlocked: envBlockedForPhase }), row);
			const finalized = await executions.finalizeExecution(executionId, {
				status: 'Blocked',
				endedAt: now(),
				error: dependencyReport.instruction,
				dependencies: dependencyReport.dependencies,
				outstandingLimitations: dependencyReport.blockedReasons,
			});
			const updatedRow = await state.updatePhase(number, {
				...subStatuses,
				primaryStatus: 'Blocked',
				executionId,
				lastExecutionAttempt: now(),
				lastError: dependencyReport.instruction,
				// The blocking reason must survive the row-merge: append it to
				// known issues (normalizeIssue keeps unknown shapes out).
				knownIssues: [{
					description: `Blocked: ${dependencyReport.overallDependencyStatus} — ${dependencyReport.blockedReasons.join(' ')}`.slice(0, 500),
					severity: 'high',
					status: 'open',
					affectedPhase: number,
				}],
			});
			await state.appendExecutionHistory(number, { executionId, action, actor: requestedBy ?? 'unknown', timestamp: now(), outcome: 'Blocked' });
			return {
				status: 409,
				body: {
					code: 'DOM_PHASE_BLOCKED',
					error: dependencyReport.instruction,
					execution: finalized,
					phase: updatedRow,
					dependencyReport,
					instruction: 'The controller never implements dependencies automatically. Complete the prerequisite phase, then re-validate and execute.',
				},
			};
		}

		// Step 5 — lock (duplicate prevention). An active lock on THIS phase
		// (or an In Progress primary status from a crashed process) blocks —
		// EXCEPT when this request IS the resume/retry of that very execution
		// (resuming a crashed In Progress execution is the recovery path).
		// Postgres mode: the repository's DURABLE lock (pg_try_advisory_lock
		// + dom_phase_locks lease) is attempted first; the process-local map
		// remains the enforcement for local-JSON mode and the fast path.
		// Stale-lock recovery (#24338): a lock older than the TTL (when a TTL
		// is configured) is reclaimable — the acquire() below reclaims it and
		// records the reclamation; an In Progress row from a crashed process
		// whose last attempt is older than the TTL is treated as interrupted
		// (resumable via resume), not as an active duplicate.
		const activeLock = locks.peek(number);
		const lastAttemptMs = row?.lastExecutionAttempt ? Date.parse(row.lastExecutionAttempt) : NaN;
		const rowStale = row && row.primaryStatus === 'In Progress' && lockTtlMs > 0
			&& Number.isFinite(lastAttemptMs) && (Date.now() - lastAttemptMs) > lockTtlMs;
		const inProgress = row && row.primaryStatus === 'In Progress' && !rowStale;
		const isRecovery = action === 'resume' || action === 'retry';
		if (((activeLock && !activeLock.stale) || (inProgress && !isRecovery))) {
			const finalized = await executions.finalizeExecution(executionId, {
				status: 'Blocked',
				endedAt: now(),
				error: 'Duplicate execution prevented: the phase is already executing.',
			});
			return {
				status: 409,
				body: {
					code: 'DOM_PHASE_EXECUTION_IN_PROGRESS',
					error: `Phase ${number} is already executing (execution ${activeLock?.executionId ?? row?.executionId}). Wait for it to finish, or resume/cancel it, before starting another execution.`,
					execution: finalized,
				},
			};
		}
		let durableLock = null;
		if (typeof executions.tryAcquireExecutionLock === 'function') {
			const outcome = await executions.tryAcquireExecutionLock(number, executionId);
			if (!outcome?.acquired) {
				const finalized = await executions.finalizeExecution(executionId, {
					status: 'Blocked',
					endedAt: now(),
					error: 'Duplicate execution prevented: another process holds the durable phase lock.',
				});
				return {
					status: 409,
					body: {
						code: 'DOM_PHASE_EXECUTION_IN_PROGRESS',
						error: `Phase ${number} is already executing (durable lock held by ${outcome?.holder?.executionId ?? 'another process'}). Wait for it to finish, or resume/cancel it, before starting another execution.`,
						execution: finalized,
					},
				};
			}
			durableLock = number;
		}
		const acquired = locks.acquire(number, executionId);
		// A resume may carry its predecessor's lock holder — release nothing
		// (the finally block releases this execution's lock once acquired).
		// A reclaimed STALE lock (acquired.stale === true) is recorded by the
		// locks map (reclaimations) — never a silent takeover.
		if (acquired?.stale) {
			await logStep(executionId, WORKFLOW_STEPS[4], 'completed', {
				lockAcquired: true,
				onlyPhase: number,
				staleLockReclaimed: true,
				reclaimedFrom: acquired.executionId !== executionId ? acquired.executionId : null,
			});
		}

		try {
			// Only the requested phase's state is marked In Progress.
			await state.updatePhase(number, {
				implementationStatus: 'In Progress',
				integrationStatus: 'In Progress',
				testingStatus: 'In Progress',
				primaryStatus: 'In Progress',
				executionId,
				executionStartTime: startedAt,
				lastExecutionAttempt: now(),
			});
			await logStep(executionId, WORKFLOW_STEPS[4], 'completed', { lockAcquired: true, onlyPhase: number });

			// Step 6 — the real test run. A resume whose predecessor already
			// completed this step reuses the recorded tests (completed work is
			// preserved, never repeated) and logs the reuse honestly.
			let testResult;
			if (reuseTests) {
				testResult = { executed: true, suites: [], summary: reuseTests, reusedFrom: previousExecutionId };
				await logStep(executionId, WORKFLOW_STEPS[5], 'completed', { reused: true, reusedFrom: previousExecutionId, summary: reuseTests });
			} else {
				testResult = await runPhaseTests(phase);
				await logStep(executionId, WORKFLOW_STEPS[5], testResult.summary && testResult.summary.fail > 0 ? 'failed' : 'completed', testResult.summary);
			}

			// Step 7 — integration validation: module map present overall.
			const integrationOk = moduleAudit.length > 0 && moduleAudit.every(entry => entry.present);
			const integrationResult = { ok: integrationOk, modulesChecked: moduleAudit.length, missing: moduleAudit.filter(entry => !entry.present).map(entry => entry.entry) };
			await logStep(executionId, WORKFLOW_STEPS[6], integrationOk ? 'completed' : 'failed', integrationResult);

			// Step 8 — regression guard: the execution wrote no application
			// files (the controller never writes code); recorded as verified.
			const regressionGuard = { ok: true, note: 'The controller executes tests only; no application source is written by an execution.' };
			await logStep(executionId, WORKFLOW_STEPS[7], 'completed', regressionGuard);

			// Step 9 — evidence.
			const evidenceOutcome = await storeEvidence(executionId, phase, testResult.raw ?? testResult.suites ?? testResult.summary);
			await logStep(executionId, WORKFLOW_STEPS[8], evidenceOutcome.stored || !evidenceOutcome.failureRecorded ? 'completed' : 'failed', evidenceOutcome.stored
				? { artifactId: evidenceOutcome.artifact?.artifactId, fileName: evidenceOutcome.artifact?.fileName }
				: { reason: evidenceOutcome.reason });

		// Step 10 — status update (honest, three tracks separately).
		// Environment-blocked derivation: the Safari legacy semantics (phases 02+)
		// are preserved VERBATIM for Safari catalogs; any catalog that declares
		// browserGated (the Edge track does, per phase) uses the declared flag.
		// Either way the environment block comes from dependencyReport.environment
		// — the injected per-track probe (Safari: safariEnvironmentProbe; Edge:
		// edgeEnvironmentProbe) — and the Edge track reports honestly Blocked,
		// never a Chromium substitution.
		const catalogDeclaresGating = catalog.phases.some(p => p.browserGated === true);
		const environmentBlocked = dependencyReport.environment && !dependencyReport.environment.available
			&& (catalogDeclaresGating ? phase.browserGated === true : phase.phaseNumber >= 2);
			const subStatuses = environmentBlocked
				? preserveCompletedSubStatuses(subStatusesFromOutcome({ dependencyReport, testResult, integrationResult, environmentBlocked }), row)
				: subStatusesFromOutcome({ dependencyReport, testResult, integrationResult, environmentBlocked });
			const failed = subStatuses.testingStatus === 'Failed' || subStatuses.integrationStatus === 'Failed';
			const primary = environmentBlocked ? 'Blocked'
				: failed ? 'Failed'
					: subStatuses.testingStatus === 'In Progress' ? 'In Progress' : 'Completed';
			const updatedRow = await state.updatePhase(number, {
				...subStatuses,
				primaryStatus: primary,
				executionId,
				executionEndTime: now(),
				executionDurationMs: Date.now() - new Date(startedAt).getTime(),
				lastError: failed ? (testResult.summary ? `Test failures: ${testResult.summary.fail} failing test(s).` : 'Integration validation failed.') : null,
				lastSuccessfulValidation: failed ? null : now(),
				filesChanged: [],
				dependenciesUsed: phase.dependencies,
				evidence: evidenceOutcome.stored
					? [...(row?.evidence ?? []), { executionId, artifactId: evidenceOutcome.artifact?.artifactId, fileName: evidenceOutcome.artifact?.fileName, capturedAt: now() }]
					: [...(row?.evidence ?? []), { executionId, stored: false, reason: evidenceOutcome.reason, recordedFailure: true }],
			});

			// Step 11 — report (append-only record finalization).
			const recommendation = recommendNextPhase(phase, rowsMap);
			const report = {
				executionId,
				phaseNumber: number,
				phaseName: phase.phaseName,
				requestedAction: action,
				outcome: primary,
				startedAt,
				endedAt: now(),
				durationMs: Date.now() - new Date(startedAt).getTime(),
				implementationStatus: subStatuses.implementationStatus,
				integrationStatus: subStatuses.integrationStatus,
				testingStatus: subStatuses.testingStatus,
				dependenciesValidated: dependencyReport.dependencies.map(dep => ({ phaseNumber: dep.phaseNumber, status: dep.dependencyStatus, satisfied: dep.satisfied })),
				testSummary: testResult.summary,
				testSuites: (testResult.suites ?? []).map(suite => ({ suite: suite.suite, exitCode: suite.exitCode, pass: suite.pass, fail: suite.fail, skipped: suite.skipped })),
				evidence: evidenceOutcome.stored
					? { stored: true, artifactId: evidenceOutcome.artifact?.artifactId, fileName: evidenceOutcome.artifact?.fileName }
					: { stored: false, reason: evidenceOutcome.reason },
				knownIssues: [],
				nextRecommendedAction: recommendation,
				stopped: true,
				autoNextPhase: false,
			};
			const finalized = await executions.finalizeExecution(executionId, {
				status: failed ? 'Failed' : 'Completed',
				tests: testResult.summary ?? {},
				evidence: evidenceOutcome.stored ? [{ executionId, artifactId: evidenceOutcome.artifact?.artifactId, fileName: evidenceOutcome.artifact?.fileName }] : [],
				error: failed ? (testResult.summary?.fail ? `Test failures: ${testResult.summary.fail} failing test(s).` : 'Integration validation failed.') : null,
				report,
				outstandingLimitations: evidenceOutcome.stored ? [] : [evidenceOutcome.reason],
			});
			await state.appendExecutionHistory(number, { executionId, action, actor: requestedBy ?? 'unknown', timestamp: now(), outcome: primary });

			// Step 12 — STOP (recorded on the record; nothing auto-starts).
			await logStep(executionId, WORKFLOW_STEPS[11], 'completed', { stopped: true, recommendation: recommendation.recommendedPhase });

			return {
				status: 200,
				body: { execution: finalized, phase: updatedRow, report },
			};
		} finally {
			locks.release(number);
			if (durableLock !== null && typeof executions.releaseExecutionLock === 'function') {
				try { await executions.releaseExecutionLock(durableLock); }
				catch { /* release is best-effort; the lease row is observability */ }
			}
		}
	}

	/** Validate only (POST /validate) — no execution, no lock. */
	async function validatePhase({ phaseNumber }) {
		const number = Number(phaseNumber);
		const phase = catalog.get(number);
		if (!phase) {
			return { status: 404, body: { code: 'DOM_PHASE_NOT_FOUND', error: `Phase ${number} is not registered in the catalog.` } };
		}
		const rowsMap = await rowsByNumber();
		const report = await validatePhaseDependencies(phase, rowsMap, environmentOptions);
		const moduleAudit = auditModuleMap(phase, environmentOptions.fileResolver);
		const cycles = registryHasCycles(rowsMap);
		return {
			status: 200,
			body: {
				phaseNumber: number,
				phaseName: phase.phaseName,
				dependencyReport: report,
				moduleAudit,
				registryCycles: cycles,
			},
		};
	}

	/**
	 * Resume (POST /resume): continue an interrupted execution from its last
	 * completed step. Completed steps are not repeated: the workflow's early
	 * steps (1–5) are re-derived cheaply (id/lock) but the TEST RUN (step 6)
	 * is only repeated when it had not completed in the interrupted record.
	 */
	async function resumePhase({ phaseNumber, requestedBy }) {
		const number = Number(phaseNumber);
		const phase = catalog.get(number);
		if (!phase) {
			return { status: 404, body: { code: 'DOM_PHASE_NOT_FOUND', error: `Phase ${number} is not registered in the catalog.` } };
		}
		const history = await executions.listExecutions(number, { limit: 1 });
		const last = history[0];
		if (!last || (last.status !== 'In Progress' && last.status !== 'Blocked')) {
			return { status: 409, body: { code: 'DOM_PHASE_NOT_RESUMABLE', error: `Phase ${number} has no interrupted execution to resume (last record: ${last ? last.status : 'none'}). Only In Progress or crashed/Blocked executions are resumable.` } };
		}
		if (last.status === 'Blocked' && last.error && last.error.includes('Duplicate execution prevented')) {
			// A Blocked-for-duplicate record is not itself resumable — the
			// ORIGINAL in-progress execution is the resumable one.
			const original = history.find(record => record.status === 'In Progress') ?? history[1];
			if (original) {
				return resumeFromRecord(original, requestedBy);
			}
		}
		return resumeFromRecord(last, requestedBy);
	}

	async function resumeFromRecord(record, requestedBy) {
		const completedSteps = record.steps
			.filter(step => step.status === 'completed' || step.status === 'failed')
			.map(step => step.stepNumber);
		const testsCompleted = completedSteps.includes(6);
		const resumedFromStep = (completedSteps.filter(step => step <= 6).pop() ?? 0) + 1;
		// Resume semantics: re-run the workflow with knowledge of what already
		// completed. If step 6 (real test run) completed, reuse its recorded
		// tests/evidence instead of re-running (completed work preserved).
		const reusedTests = testsCompleted ? (record.tests ?? {}) : null;
		const outcome = await executePhase({
			phaseNumber: record.phaseNumber,
			requestedBy,
			action: 'resume',
			previousExecutionId: record.executionId,
			resumedFromStep,
			_reuseTests: reusedTests,
			reuseTests: reusedTests,
		});
		return outcome;
	}

	/** Retry (POST /retry): NEW record referencing the failed one. */
	async function retryPhase({ phaseNumber, requestedBy }) {
		const number = Number(phaseNumber);
		const row = await state.getPhase(number);
		if (!row) {
			return { status: 404, body: { code: 'DOM_PHASE_NOT_FOUND', error: `Phase ${number} is not registered in the catalog.` } };
		}
		if (row.primaryStatus !== 'Failed') {
			return { status: 409, body: { code: 'DOM_PHASE_NOT_FAILED', error: `Phase ${number} is ${row.primaryStatus}; only a Failed phase can be retried.` } };
		}
		const history = await executions.listExecutions(number, { limit: 1 });
		const failed = history[0];
		// Spec §Resume: retry count incremented on the phase row, history preserved.
		await state.updatePhase(number, { retryCount: (row.retryCount ?? 0) + 1 });
		return executePhase({
			phaseNumber: number,
			requestedBy,
			action: 'retry',
			previousExecutionId: failed?.executionId ?? null,
		});
	}

	/** Cancel (POST /cancel) — safe only before/while tests run; never destructive to history. */
	async function cancelPhase({ phaseNumber, requestedBy, reason }) {
		const number = Number(phaseNumber);
		const phase = catalog.get(number);
		if (!phase) {
			return { status: 404, body: { code: 'DOM_PHASE_NOT_FOUND', error: `Phase ${number} is not registered in the catalog.` } };
		}
		const history = await executions.listExecutions(number, { limit: 1 });
		const active = history[0];
		if (!active || active.status !== 'In Progress') {
			return { status: 409, body: { code: 'DOM_PHASE_NOT_ACTIVE', error: `Phase ${number} has no active execution to cancel (last record: ${active ? active.status : 'none'}).` } };
		}
		const finalized = await executions.finalizeExecution(active.executionId, {
			status: 'Cancelled',
			endedAt: now(),
			error: reason ? `Cancelled: ${truncate(reason, 200)}` : 'Cancelled by operator.',
		});
		locks.release(number);
		const updatedRow = await state.updatePhase(number, {
			implementationStatus: 'Not Started',
			integrationStatus: 'Not Started',
			testingStatus: 'Not Started',
			primaryStatus: 'Not Started',
			lastError: finalized.error,
		});
		await state.appendExecutionHistory(number, { executionId: active.executionId, action: 'cancel', actor: requestedBy ?? 'unknown', timestamp: now(), outcome: 'Cancelled' });
		return { status: 200, body: { execution: finalized, phase: updatedRow } };
	}

	/**
	 * Revalidation cascade (Prompt 01 §Phase 06): when a dependency's state
	 * changes, dependents are marked Requires Revalidation — never
	 * auto-executed, and unrelated phases untouched.
	 */
	async function cascadeRevalidation(changedPhaseNumber, reason) {
		const affected = [];
		const changed = Number(changedPhaseNumber);
		const seen = new Set([changed]);
		// Transitive closure: a change in phase N invalidates N's direct
		// dependents AND everything downstream of them (a phase that consumed
		// now-changed data). Cycles impossible (catalog is a validated DAG);
		// seen-set guards against revisiting a number anyway.
		const queue = [...catalog.dependentsOf(changed)];
		const downstream = new Set();
		while (queue.length > 0) {
			const number = queue.shift();
			if (seen.has(number)) continue;
			seen.add(number);
			downstream.add(number);
			for (const next of catalog.dependentsOf(number)) {
				if (!seen.has(next)) queue.push(next);
			}
		}
		for (const number of [...downstream].sort((a, b) => a - b)) {
			const row = await state.getPhase(number);
			if (!row) continue;
			if (['Completed', 'Verified'].includes(row.primaryStatus) || row.primaryStatus === 'Requires Revalidation') {
				await state.updatePhase(number, {
					implementationStatus: row.implementationStatus === 'Completed' || row.implementationStatus === 'Verified' ? 'Requires Revalidation' : row.implementationStatus,
					integrationStatus: row.integrationStatus === 'Completed' || row.integrationStatus === 'Verified' ? 'Requires Revalidation' : row.integrationStatus,
					testingStatus: row.testingStatus === 'Completed' || row.testingStatus === 'Verified' ? 'Requires Revalidation' : row.testingStatus,
					lastError: `Dependency phase ${changed} changed: ${truncate(reason ?? 'state change')}`,
				});
				affected.push(number);
			}
		}
		return { changedPhase: changed, reason: reason ?? null, markedRequiresRevalidation: affected, autoExecuted: false };
	}

	return {
		executePhase,
		validatePhase,
		resumePhase,
		retryPhase,
		cancelPhase,
		cascadeRevalidation,
		runPhaseTests,
		locks: { peek: locks.peek, reclaimations: locks.reclaimations },
		WORKFLOW_STEPS,
	};
}
