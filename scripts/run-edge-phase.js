/**
 * Edge DOM Phase 02 — controlled phase execution runner (ticket #24432).
 *
 * Executes ONE explicitly named Edge phase (default: edge-dom-01, the Phase 02
 * dependency-gate prerequisite) through the REAL Edge Phase Execution
 * Controller — the exact wiring serviceFactory.js uses in local mode:
 *   - EDGE_PHASE_CATALOG (14 phases, frozen DAG)
 *   - createLocalPhaseStateBackend({ stateFile: 'edgeDomPhaseState.json' })
 *   - createLocalExecutionLogBackend({ logFile: 'edgeDomPhaseExecutions.json' })
 *   - edgeEnvironmentProbe (real-msedge availability, never Chromium)
 *   - evidenceStore = createArtifactStore() (real artifacts under
 *     .qase/artifacts/<executionId>/)
 *
 * The controller runs the phase's REAL test suites (node --test) and records
 * honest outcomes. One phase per run — nothing else auto-executes (STOP rule).
 *
 * Usage: node scripts/run-edge-phase.js [phaseNumber]
 *        (phase number must be a catalog phase; default 1 = edge-dom-01)
 */
import { promises as fs } from 'node:fs';

// Phase-numbered report path (was hard-coded to edge-02-phase01-execution.json
// for every phase — behavior-neutral for existing report consumers, which read
// the printed path from this script's output).
const REPORT_PATH = (phaseNumber) => `/workspace/.drytis/reports/edge-02-phase${String(phaseNumber).padStart(2, '0')}-execution.json`;

async function main() {
	const requested = Number(process.argv[2] ?? 1);
	if (!Number.isInteger(requested) || requested < 1 || requested > 14) {
		console.error(`Invalid phase number "${process.argv[2] ?? 1}" — must be 1..14 (the Edge catalog).`);
		process.exitCode = 2;
		return;
	}

	const { EDGE_PHASE_CATALOG } = await import('../server/domPhaseExecution/edgePhaseCatalog.js');
	const { createLocalPhaseStateBackend } = await import('../server/domPhaseExecution/phaseState.js');
	const { createPhaseStateService } = await import('../server/domPhaseExecution/phaseState.js');
	const { createLocalExecutionLogBackend } = await import('../server/domPhaseExecution/executionLog.js');
	const { createExecutionController } = await import('../server/domPhaseExecution/executionController.js');
	const { createArtifactStore } = await import('../server/artifactStore.js');
	const { edgeEnvironmentProbe } = await import('../server/domPhaseExecution/edgeEnvironmentProbe.js');

	const phase = EDGE_PHASE_CATALOG.get(requested);
	if (!phase) {
		console.error(`Phase ${requested} not found in the Edge catalog.`);
		process.exitCode = 2;
		return;
	}

	const state = createPhaseStateService(
		createLocalPhaseStateBackend({ stateDirectory: '.qase', stateFile: 'edgeDomPhaseState.json', catalog: EDGE_PHASE_CATALOG }),
		{ catalog: EDGE_PHASE_CATALOG },
	);
	const executions = createLocalExecutionLogBackend({ logDirectory: '.qase', logFile: 'edgeDomPhaseExecutions.json' });
	const controller = createExecutionController({
		state,
		executions,
		catalog: EDGE_PHASE_CATALOG,
		evidenceStore: createArtifactStore(),
		environmentOptions: { environmentProbe: edgeEnvironmentProbe },
	});

	console.log(`Executing edge-dom phase ${requested} (${phase.phaseName}) through the Edge Phase Execution Controller…`);
	const result = await controller.executePhase({ phaseNumber: requested, requestedBy: 'phase-02-runner' });

	const body = result.body ?? {};
	console.log(`HTTP ${result.status} — outcome: ${body.report?.outcome ?? body.code ?? 'unknown'}`);
	if (body.report) {
		const report = body.report;
		console.log(`  executionId:    ${report.executionId}`);
		console.log(`  implementation: ${report.implementationStatus} | integration: ${report.integrationStatus} | testing: ${report.testingStatus}`);
		console.log(`  test summary:   ${report.testSummary?.tests ?? 0} tests / ${report.testSummary?.pass ?? 0} pass / ${report.testSummary?.fail ?? 0} fail / ${report.testSummary?.skipped ?? 0} skipped`);
		for (const suite of report.testSuites ?? []) {
			console.log(`    suite ${suite.suite}: exit ${suite.exitCode} (${suite.pass} pass / ${suite.fail} fail / ${suite.skipped} skipped)`);
		}
		console.log(`  evidence:       ${report.evidence?.stored ? report.evidence.artifactId : report.evidence?.reason}`);
		console.log(`  next:           ${report.nextRecommendedAction?.recommendedPhase ? `phase ${report.nextRecommendedAction.recommendedPhase} (recommended only, never auto-executed)` : 'none'}`);
		console.log(`  stopped:        ${report.stopped} (autoNextPhase: ${report.autoNextPhase})`);
	} else if (body.error) {
		console.log(`  error: ${body.error}`);
		if (body.dependencyReport?.blockedReasons?.length) {
			for (const reason of body.dependencyReport.blockedReasons) console.log(`    blocked: ${reason}`);
		}
	}

	await fs.mkdir('/workspace/.drytis/reports', { recursive: true });
	await fs.writeFile(REPORT_PATH(requested), JSON.stringify({ requestedPhase: requested, httpStatus: result.status, body }, null, 2));
	console.log(`Execution record written to ${REPORT_PATH(requested)}`);
	if (result.status !== 200 || body.report?.outcome !== 'Completed') process.exitCode = 1;
}

main().catch(error => {
	console.error(`Phase runner crashed: ${error?.message ?? error}`);
	process.exitCode = 1;
});
