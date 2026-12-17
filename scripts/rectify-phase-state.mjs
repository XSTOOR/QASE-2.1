/**
 * Rectify damaged state rows in .qase/domPhaseState.json.
 *
 * Root cause: the controller's blocked-execution path overwrote recorded
 * Completed implementation statuses (bug fixed in executionController.js —
 * preserveCompletedSubStatuses). This script repairs the rows that were
 * damaged before the fix, using the SAME evidence-first pattern as
 * scripts/record-phase07-state.mjs.
 *
 *   Phase 3: implementation Completed (Phase 03 inspection engine, committed)
 *   Phase 4: implementation Completed (Phase 04 shadow/iframe/navigation, merged to DEV)
 *   Phase 5: implementation Completed (Phase 05 snapshot & change detection, committed f4e784d)
 *   Phase 6: implementation Completed (Phase 06 CSS/layout, commits f5ef829 + 0d06408, tests 16/16 + 26/26 green)
 *   Phase 2: LEFT BLOCKED — it IS the environment blocker (no macOS WebDriver
 *            endpoint). No implementation exists to preserve; no repair.
 *
 * integration/testing stay Blocked everywhere (honest: live Safari validation
 * impossible without QASE_SAFARI_WEBDRIVER_URL). primaryStatus stays Blocked.
 */
import { createLocalPhaseStateBackend, createPhaseStateService } from '../server/domPhaseExecution/phaseState.js';

const backend = createLocalPhaseStateBackend({ stateDirectory: '.qase', stateFile: 'domPhaseState.json' });
const state = createPhaseStateService(backend);

const repairs = [
	{
		number: 3,
		evidenceId: 'EVID-PHASE03-20261207',
		description: 'Safari DOM Phase 03 inspection engine: inspectionScript.js V2 extraction, inspectionRecords.js 26-field parity, inspectionSelectors.js round-trip validation, inspectionService/store/api + drawer. Unit tests green (inspectionCore 17/17, selectors 9/9, service 8/8, API 10/10). Published to DEV as 922f3ae. Live SAF-DOM-001–023 scenarios Blocked — Not Executed (no macOS WebDriver endpoint).',
		files: ['server/safari/inspectionScript.js', 'server/safari/inspectionRecords.js', 'server/safari/inspectionRunner.js', 'server/safari/inspectionSelectors.js', 'server/safari/inspectionService.js', 'server/safari/inspectionStore.js', 'server/safari/inspectionApi.js', 'server/safari/domInspectionAdapter.js', 'server/app.js', 'public/domPhasesView.js'],
		deps: [2],
		executionId: 'phase03-impl-record-rectify-20261209',
	},
	{
		number: 4,
		evidenceId: 'EVID-PHASE04-20261209',
		description: 'Safari DOM Phase 04 advanced shadow/iframe/navigation: shadowInspection.js, frameRegistry.js, frameSwitching.js (W3C), frameInspection.js (cross-origin), dynamicMonitor.js, navigationMonitor.js, documentRelationships.js, inspectionErrorHandler/report, advancedInspectionService.js, phase4Api.js. Unit tests green (295/295 Safari suites). Merged with DEV (commits 1ded425, e828e1b) and published. Live SAF-DOM-04xx scenarios Blocked — Not Executed (no macOS WebDriver endpoint).',
		files: ['server/safari/shadowInspection.js', 'server/safari/frameRegistry.js', 'server/safari/frameSwitching.js', 'server/safari/frameInspection.js', 'server/safari/dynamicMonitor.js', 'server/safari/navigationMonitor.js', 'server/safari/documentRelationships.js', 'server/safari/inspectionErrorHandler.js', 'server/safari/inspectionReport.js', 'server/safari/advancedInspectionService.js', 'server/safari/phase4Api.js', 'server/app.js', 'public/domPhasesView.js'],
		deps: [3],
		executionId: 'phase04-impl-record-rectify-20261209',
	},
	{
		number: 5,
		evidenceId: 'EVID-PHASE05-20261209',
		description: 'Safari DOM Phase 05 snapshot & change detection: snapshotService.js, snapshotScript.js, snapshotClassify.js, snapshotConfig.js, snapshotCompare.js, snapshotFilter.js, snapshotObserver.js, snapshotReport.js, snapshotRunService.js + phaseCatalog phase-05 entry. Unit tests green (51/51 snapshot suites). Committed f4e784d and pushed to DEV/DOM. Live scenarios Blocked — Not Executed (no macOS WebDriver endpoint).',
		files: ['server/safari/snapshotService.js', 'server/safari/snapshotScript.js', 'server/safari/snapshotClassify.js', 'server/safari/snapshotConfig.js', 'server/safari/snapshotCompare.js', 'server/safari/snapshotFilter.js', 'server/safari/snapshotObserver.js', 'server/safari/snapshotReport.js', 'server/safari/snapshotRunService.js', 'server/domPhaseExecution/phaseCatalog.js'],
		deps: [4],
		executionId: 'phase05-impl-record-rectify-20261209',
	},
	{
		number: 6,
		evidenceId: 'EVID-PHASE06-20261209',
		description: 'Safari DOM Phase 06 CSS/layout: server/safari/layoutFoundation.js (16/16 tests) and server/safari/layout.js (26/26 tests), CSS/layout gap-fill on the Phase 05 snapshot seams. Foundation commits f5ef829 + 0d06408 on DEV/NIHARIKA. Live scenarios Blocked — Not Executed (no macOS WebDriver endpoint).',
		files: ['server/safari/layoutFoundation.js', 'server/safari/layout.js'],
		deps: [5],
		executionId: 'phase06-impl-record-rectify-20261209',
	},
];

for (const repair of repairs) {
	const current = await state.getPhase(repair.number);
	const row = await state.updatePhase(repair.number, {
		implementationStatus: 'Completed',
		integrationStatus: 'Blocked',
		testingStatus: 'Blocked',
		evidence: [...(current.evidence ?? []), {
			evidenceId: repair.evidenceId,
			description: repair.description,
			verifiedAt: new Date().toISOString(),
			verification: 'unit'
		}],
		filesChanged: repair.files,
		dependenciesUsed: repair.deps,
		lastError: 'Live Safari validation unavailable: no macOS WebDriver endpoint (QASE_SAFARI_WEBDRIVER_URL unset). Implementation-only deviation authorized; phase stays Blocked until live validation.',
		lastSuccessfulValidation: null
	});
	await state.appendExecutionHistory(repair.number, {
		executionId: repair.executionId,
		action: 'rectify',
		actor: 'phase-state-rectifier',
		timestamp: new Date().toISOString(),
		outcome: 'Implementation status restored to Completed after controller bug fix (blocked-execution overwrote completed sub-statuses); integration/testing honestly Blocked (no macOS WebDriver endpoint)'
	});
	console.log(JSON.stringify({
		phase: row.phaseNumber,
		implementation: row.implementationStatus,
		integration: row.integrationStatus,
		testing: row.testingStatus,
		primary: row.primaryStatus
	}));
}
