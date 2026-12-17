/**
 * Final execution report (Prompt 01 §13) — the controller-wide report that
 * aggregates the real registry state and the append-only execution log into
 * the eight mandated sections:
 *
 *   1. Execution summary      — every execution record, statuses, durations
 *   2. Implementation summary — per-phase implementation sub-statuses
 *   3. Code-change summary    — files changed (the controller writes none)
 *   4. Dependency summary     — the dependency graph + computed statuses
 *   5. Testing summary        — real test results per execution, never fabricated
 *   6. Evidence summary       — artifacts stored / honest absence reasons
 *   7. Outstanding issues     — knownIssues across the registry
 *   8. Next recommended action — recommendation only, NEVER auto-execution
 *
 * HONESTY CONTRACT: every line derives from real state/log data. A phase
 * never executed reports "Not executed" with zero test counts — never zeros
 * presented as passes. Absent evidence reports its recorded reason.
 */

import { validatePhaseDependencies } from './dependencyValidator.js';

const SUB_ORDER = ['implementationStatus', 'integrationStatus', 'testingStatus'];

function emptyCounts() {
	return { tests: 0, pass: 0, fail: 0, skipped: 0, executions: 0, suitesRun: 0 };
}

export function buildFinalReport({ state, executions, catalog, environmentOptions = {}, now = () => new Date().toISOString() }) {
	if (!state || typeof state.listPhases !== 'function') throw new TypeError('A phase state service is required.');
	if (!executions || typeof executions.listExecutions !== 'function') throw new TypeError('An execution log backend is required.');
	if (!catalog || typeof catalog.get !== 'function') throw new TypeError('A phase catalog is required.');

	return async function finalReport() {
		const generatedAt = now();
		const rows = await state.listPhases();
		const rowsMap = new Map(rows.map(row => [row.phaseNumber, row]));

		// ── 1. Execution summary ───────────────────────────────────
		const executionRecords = [];
		for (const row of rows) {
			const records = await executions.listExecutions(row.phaseNumber, { limit: 500 });
			executionRecords.push(...records.map(record => ({
				phaseNumber: record.phaseNumber,
				executionId: record.executionId,
				requestedAction: record.requestedAction,
				requestedBy: record.requestedBy ?? 'unknown',
				status: record.status,
				startedAt: record.startedAt,
				endedAt: record.endedAt,
				durationMs: record.durationMs ?? null,
				error: record.error ?? null,
				previousExecutionId: record.previousExecutionId ?? null,
				// tests carried through so the testing summary reports REAL
				// counts from the log — never zeros-where-records-hold-numbers.
				tests: record.tests ?? null,
			})));
		}
		const executionsByStatus = {};
		for (const record of executionRecords) {
			executionsByStatus[record.status] = (executionsByStatus[record.status] ?? 0) + 1;
		}

		// ── 2. Implementation summary ─────────────────────────────
		const implementation = rows.map(row => {
			const phase = catalog.get(row.phaseNumber);
			return {
				phaseNumber: row.phaseNumber,
				phaseName: row.phaseName,
				dependencies: phase?.dependencies ?? row.dependencies ?? [],
				implementationStatus: row.implementationStatus,
				integrationStatus: row.integrationStatus,
				testingStatus: row.testingStatus,
				primaryStatus: row.primaryStatus,
				retryCount: row.retryCount ?? 0,
				lastError: row.lastError ?? null,
				lastSuccessfulValidation: row.lastSuccessfulValidation ?? null,
				executionHistoryEntries: (row.executionHistory ?? []).length,
			};
		});

		// ── 3. Code-change summary ────────────────────────────────
		// The controller executes tests only; it never writes application
		// source. Every phase's filesChanged is reported honestly (the
		// implementation phases themselves — Safari 00 style — own their
		// file changes; the controller's executions record none).
		const codeChanges = rows.map(row => ({
			phaseNumber: row.phaseNumber,
			filesChangedByControllerExecutions: 0,
			filesChangedRecorded: (row.filesChanged ?? []).length,
			note: 'Phase Execution Controller executions never write application source; recorded filesChanged reflect phase implementation history only.',
		}));

		// ── 4. Dependency summary ─────────────────────────────────
		const dependencies = await Promise.all(rows.map(async row => {
			const phase = catalog.get(row.phaseNumber);
			if (!phase) return { phaseNumber: row.phaseNumber, dependencies: [], overallDependencyStatus: null };
			const report = await validatePhaseDependencies(phase, rowsMap, environmentOptions);
			return {
				phaseNumber: row.phaseNumber,
				phaseName: row.phaseName,
				dependencies: report.dependencies.map(dep => ({
					phaseNumber: dep.phaseNumber,
					dependencyStatus: dep.dependencyStatus,
					satisfied: dep.satisfied,
				})),
				overallDependencyStatus: report.overallDependencyStatus,
				blockedReasons: report.blockedReasons,
				environment: report.environment
					? { available: report.environment.available, detail: report.environment.detail ?? null }
					: null,
			};
		}));

		// ── 5. Testing summary ────────────────────────────────────
		const testing = {};
		for (const record of executionRecords) {
			const entry = testing[record.phaseNumber] ??= { ...emptyCounts(), executionsDetail: [] };
			entry.executions += 1;
			const summary = record.tests?.summary ?? (record.tests && record.tests.tests !== undefined ? record.tests : null);
			if (summary) {
				entry.tests += summary.tests ?? 0;
				entry.pass += summary.pass ?? 0;
				entry.fail += summary.fail ?? 0;
				entry.skipped += summary.skipped ?? 0;
				entry.suitesRun += 1;
			} else if (record.status === 'Completed' || record.status === 'Failed') {
				entry.executionsDetail.push({ executionId: record.executionId, note: record.tests?.note ?? 'No test summary recorded for this execution.' });
			}
		}
		for (const row of rows) {
			const entry = testing[row.phaseNumber];
			if (!entry) {
				testing[row.phaseNumber] = { ...emptyCounts(), note: 'Not executed — no test results exist for this phase; none are reported as passed.' };
			}
		}

		// ── 6. Evidence summary ───────────────────────────────────
		const evidence = rows.map(row => {
			const items = (row.evidence ?? []);
			return {
				phaseNumber: row.phaseNumber,
				stored: items.filter(item => item?.artifactId).length,
				honestAbsences: items.filter(item => item && !item.artifactId).map(item => ({
					executionId: item.executionId ?? null,
					reason: item.reason ?? 'no reason recorded',
				})),
				note: items.length === 0 ? 'No evidence recorded for this phase yet.' : null,
			};
		});

		// ── 7. Outstanding issues ─────────────────────────────────
		const outstandingIssues = [];
		for (const row of rows) {
			for (const issue of row.knownIssues ?? []) {
				outstandingIssues.push({
					phaseNumber: row.phaseNumber,
					description: issue.description ?? String(issue),
					severity: issue.severity ?? 'unknown',
					status: issue.status ?? 'open',
				});
			}
			if (row.lastError && !(row.knownIssues ?? []).some(issue => (issue.description ?? '').includes(String(row.lastError).slice(0, 40)))) {
				outstandingIssues.push({
					phaseNumber: row.phaseNumber,
					description: `lastError: ${String(row.lastError).slice(0, 300)}`,
					severity: 'unknown',
					status: 'open',
				});
			}
		}

		// ── 8. Next recommended action ────────────────────────────
		// Recommendation ONLY — the controller never auto-executes.
		const notStarted = rows.filter(row => row.primaryStatus === 'Not Started' || row.primaryStatus === 'Blocked');
		let recommendation = { recommendedPhase: null, reason: 'All registered phases are complete. No further action recommended.' };
		for (const row of notStarted) {
			const phase = catalog.get(row.phaseNumber);
			if (!phase) continue;
			const report = await validatePhaseDependencies(phase, rowsMap, environmentOptions);
			if (report.readyToExecute) {
				recommendation = {
					recommendedPhase: row.phaseNumber,
					phaseName: row.phaseName,
					reason: `Phase ${row.phaseNumber} (${row.phaseName}) has all dependencies satisfied; execution requires explicit authorization.`,
				};
				break;
			}
		}
		if (!recommendation.recommendedPhase && notStarted.length) {
			const first = notStarted[0];
			const phase = catalog.get(first.phaseNumber);
			const report = phase ? await validatePhaseDependencies(phase, rowsMap, environmentOptions) : null;
			recommendation = {
				recommendedPhase: first.phaseNumber,
				phaseName: first.phaseName,
				reason: report ? `Phase ${first.phaseNumber} (${first.phaseName}) is ${first.primaryStatus}: ${report.blockedReasons.slice(0, 2).join(' ')}` : `Phase ${first.phaseNumber} is ${first.primaryStatus}.`,
			};
		}

		return {
			reportType: 'dom-phase-execution-final',
			generatedAt,
			sections: {
				executionSummary: {
					totalExecutions: executionRecords.length,
					byStatus: executionsByStatus,
					records: executionRecords.sort((a, b) => String(b.startedAt ?? '').localeCompare(String(a.startedAt ?? ''))),
				},
				implementationSummary: implementation,
				codeChangeSummary: codeChanges,
				dependencySummary: dependencies,
				testingSummary: testing,
				evidenceSummary: evidence,
				outstandingIssues,
				nextRecommendedAction: { ...recommendation, autoExecute: false, note: 'The controller stops after every execution; this recommendation requires explicit human authorization to act on.' },
			},
		};
	};
}
