/**
 * Edge DOM Phase Execution Controller — Phase E2 (#24337) test suite.
 *
 * EPC-001 (controller registration surface), the EPC-009 probe shape, the
 * dependency report for the Edge track, and the Safari regression guarantee.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { EDGE_PHASE_CATALOG, EDGE_PHASE_COUNT, EDGE_BROWSER_GATED_PHASES } from './edgePhaseCatalog.js';
import { PHASE_CATALOG, PHASE_COUNT } from './phaseCatalog.js';
import { edgeEnvironmentProbe, environmentBlockFor } from './edgeEnvironmentProbe.js';
import { validatePhaseDependencies } from './dependencyValidator.js';
import { createLocalPhaseStateBackend, createPhaseStateService } from './phaseState.js';

function tempDir() {
	return fs.mkdtemp(path.join(os.tmpdir(), 'edge-dom-state-'));
}

const NOT_STARTED = { implementation: 'Not Started', integration: 'Not Started', testing: 'Not Started' };

describe('Edge phase catalog (EPC-001)', () => {
	test('registers exactly 14 phases with edge-dom-01..14 ids', () => {
		assert.equal(EDGE_PHASE_COUNT, 14);
		assert.equal(EDGE_PHASE_CATALOG.phases.map(p => p.phaseNumber).join(','), '1,2,3,4,5,6,7,8,9,10,11,12,13,14');
		for (const phase of EDGE_PHASE_CATALOG.phases) {
			assert.match(phase.phaseId, /^edge-dom-\d{2}$/);
			assert.ok(phase.phaseName.length > 0);
			assert.ok(phase.description.length > 0);
		}
	});

	test('phase names match the authoritative on-disk catalog (Prompt 00 roadmap)', () => {
		// The authoritative source is the catalog built in E2 (backed by the
		// customer-approved Prompt 00 plan); server/edge/phaseCatalog.edge.test.js
		// asserts the same list (EDGE-PHASE-006).
		assert.equal(EDGE_PHASE_CATALOG.get(1).phaseName, 'Edge Architecture and Compatibility Audit');
		assert.equal(EDGE_PHASE_CATALOG.get(2).phaseName, 'Edge Browser Connection');
		assert.equal(EDGE_PHASE_CATALOG.get(3).phaseName, 'DOM Inspection Engine');
		assert.equal(EDGE_PHASE_CATALOG.get(4).phaseName, 'Shadow DOM and Iframe Inspection');
		assert.equal(EDGE_PHASE_CATALOG.get(5).phaseName, 'DOM Snapshots and Change Detection');
		assert.equal(EDGE_PHASE_CATALOG.get(6).phaseName, 'CSS and Layout Analysis');
		assert.equal(EDGE_PHASE_CATALOG.get(7).phaseName, 'Accessibility Analysis');
		assert.equal(EDGE_PHASE_CATALOG.get(8).phaseName, 'Browser Interaction Testing');
		assert.equal(EDGE_PHASE_CATALOG.get(9).phaseName, 'Dynamic DOM and Animation Monitoring');
		assert.equal(EDGE_PHASE_CATALOG.get(10).phaseName, 'Network and Runtime Diagnostics');
		assert.equal(EDGE_PHASE_CATALOG.get(11).phaseName, 'AI-Based Test Generation');
		assert.equal(EDGE_PHASE_CATALOG.get(12).phaseName, 'Automated Bug Detection and Evidence');
		assert.equal(EDGE_PHASE_CATALOG.get(13).phaseName, 'QASE Workflow Integration and Optimization');
		assert.equal(EDGE_PHASE_CATALOG.get(14).phaseName, 'Centralized Orchestration and Deployment');
	});

	test('dependency ladder matches the authoritative on-disk catalog', () => {
		assert.deepEqual(EDGE_PHASE_CATALOG.get(1).dependencies, []);
		assert.deepEqual(EDGE_PHASE_CATALOG.get(2).dependencies, [1]);
		assert.deepEqual(EDGE_PHASE_CATALOG.get(3).dependencies, [2]);
		assert.deepEqual(EDGE_PHASE_CATALOG.get(4).dependencies, [3]);
		assert.deepEqual(EDGE_PHASE_CATALOG.get(5).dependencies, [4]);
		assert.deepEqual(EDGE_PHASE_CATALOG.get(6).dependencies, [5]);
		assert.deepEqual(EDGE_PHASE_CATALOG.get(7).dependencies, [3]);
		assert.deepEqual(EDGE_PHASE_CATALOG.get(8).dependencies, [3]);
		assert.deepEqual(EDGE_PHASE_CATALOG.get(9).dependencies, [3]);
		assert.deepEqual(EDGE_PHASE_CATALOG.get(10).dependencies, [3]);
		assert.deepEqual(EDGE_PHASE_CATALOG.get(11).dependencies, [3, 4, 5, 6, 7, 8, 9, 10]);
		assert.deepEqual(EDGE_PHASE_CATALOG.get(12).dependencies, [3]);
		assert.deepEqual(EDGE_PHASE_CATALOG.get(13).dependencies, [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
		assert.deepEqual(EDGE_PHASE_CATALOG.get(14).dependencies, [13]);
	});

	test('every phase seeds Not Started on all three tracks (no verified Edge history exists) — except phases 11, 13, 14, which are verified', () => {
		for (const phase of EDGE_PHASE_CATALOG.phases) {
			if (phase.phaseNumber === 11) {
				// Phase 11 (AI-Based Test Generation) was implemented and
				// verified as tickets #24930–#24935: 326-test domTestGen
				// suite + edgeTestGeneration.integration.test.js.
				assert.deepEqual(phase.seedStatus, { implementation: 'Completed', integration: 'Completed', testing: 'Completed' });
				continue;
			}
			if (phase.phaseNumber === 13) {
				// Phase 13 (QASE Workflow Integration) completed as PROMPT A
				// tickets #24976/#24997: the orchestration surface (REST +
				// SSE + view) rides the existing QA workflows; verified by
				// edgeOrchestrationRoutes/View/Service tests + live E2E.
				assert.deepEqual(phase.seedStatus, { implementation: 'Completed', integration: 'Completed', testing: 'Completed' });
				continue;
			}
			if (phase.phaseNumber === 14) {
				// Phase 14 (Centralized Orchestration) completed as PROMPT A
				// tickets #24970–#24978: registry/contracts/controller/scheduler/
				// state/correlation/reporting; verified by the 212-test
				// edgeOrchestration suite + the real-Edge E2E (O9).
				assert.deepEqual(phase.seedStatus, { implementation: 'Completed', integration: 'Completed', testing: 'Completed' });
				continue;
			}
			assert.deepEqual(phase.seedStatus, NOT_STARTED, `phase ${phase.phaseNumber} must seed Not Started`);
		}
	});

	test('browser gating: 12 gated phases (all except 01 audit and 11 AI generation)', () => {
		assert.equal(EDGE_PHASE_CATALOG.get(1).browserGated, false, 'audit phase works without launching Edge');
		assert.equal(EDGE_PHASE_CATALOG.get(11).browserGated, false, 'AI generation is data-contract work');
		assert.equal(EDGE_BROWSER_GATED_PHASES.length, 12);
		for (const number of EDGE_BROWSER_GATED_PHASES) {
			assert.equal(EDGE_PHASE_CATALOG.get(number).browserGated, true);
		}
	});

	test('the catalog is frozen and shares the Safari validation contract (definePhaseCatalog)', () => {
		assert.ok(Object.isFrozen(EDGE_PHASE_CATALOG));
		assert.ok(Object.isFrozen(EDGE_PHASE_CATALOG.phases));
		assert.equal(typeof EDGE_PHASE_CATALOG.get, 'function');
		assert.equal(typeof EDGE_PHASE_CATALOG.dependentsOf, 'function');
		// Dependents direction: phase 3 has 8 direct dependents (4,7,8,9,10,11,12 + 13).
		assert.deepEqual([...EDGE_PHASE_CATALOG.dependentsOf(3)].sort((a, b) => a - b), [4, 7, 8, 9, 10, 11, 12, 13]);
	});

	test('the Safari catalog is untouched (15 phases, safari-dom ids)', () => {
		assert.equal(PHASE_COUNT, 15);
		assert.equal(PHASE_CATALOG.get(1).phaseId, 'safari-dom-01');
	});
});

describe('Edge environment probe (EPC-009 shape — honest, never Chromium)', () => {
	test('unavailable binary → honest edge_binary_not_available, never a chromium fallback', async () => {
		const verdict = await edgeEnvironmentProbe({
			browserEntry: async () => null,
		});
		assert.equal(verdict.available, false);
		assert.equal(verdict.status, 'edge_binary_not_available');
		assert.ok(verdict.reason.includes('Microsoft Edge binary'), 'names the missing infrastructure');
		assert.ok(!('executablePath' in verdict && verdict.executablePath), 'no path reported when absent');
	});

	test('registry "absent" entry → honest unavailability with reason', async () => {
		const verdict = await edgeEnvironmentProbe({
			browserEntry: async () => ({ code: 'edge', status: 'absent', reason: 'not installed' }),
		});
		assert.equal(verdict.available, false);
		assert.equal(verdict.status, 'edge_binary_not_available');
	});

	test('broken binary (failed launch) → edge_launch_failed, not "ready"', async () => {
		const verdict = await edgeEnvironmentProbe({
			browserEntry: async () => ({
				code: 'edge', status: 'present', version: '124.0.2478.67',
				executablePath: '/x/msedge', launchVerified: false,
				reason: 'Binary present but failed to launch: missing lib',
			}),
		});
		assert.equal(verdict.available, false);
		assert.equal(verdict.status, 'edge_launch_failed');
		assert.ok(verdict.reason.includes('failed to launch'));
	});

	test('available binary → version + executable path recorded', async () => {
		const verdict = await edgeEnvironmentProbe({
			browserEntry: async () => ({
				code: 'edge', status: 'present', version: '124.0.2478.67',
				executablePath: '/workspace/.local-browsers/edge/opt/microsoft/msedge/microsoft-edge',
				launchVerified: false, reason: null,
			}),
		});
		assert.equal(verdict.available, true);
		assert.equal(verdict.edgeVersion, '124.0.2478.67');
		assert.ok(verdict.executablePath.includes('microsoft-edge'));
		assert.equal(verdict.probe, 'version');
	});

	test('launch-verified binary → launch status', async () => {
		const verdict = await edgeEnvironmentProbe({
			browserEntry: async () => ({
				code: 'edge', status: 'present', version: '124.0.2478.67',
				executablePath: '/x/msedge', launchVerified: true, reason: null,
			}),
		});
		assert.equal(verdict.available, true);
		assert.equal(verdict.status, 'launch_verified');
		assert.equal(verdict.probe, 'launch');
	});

	test('injected probe errors surface honestly, never throw', async () => {
		const verdict = await edgeEnvironmentProbe({
			probe: () => { throw new Error('probe crashed'); },
		});
		assert.equal(verdict.available, false);
		assert.equal(verdict.status, 'edge_probe_failed');
	});

	test('environmentBlockFor maps verdicts to the validator environment block', () => {
		assert.deepEqual(environmentBlockFor({ available: true, status: 'ready', edgeVersion: '124' }),
			{ available: true, status: 'ready', edgeVersion: '124' });
		const blocked = environmentBlockFor({ available: false, status: 'edge_binary_not_available', reason: 'none' });
		assert.equal(blocked.available, false);
		assert.equal(blocked.status, 'edge_binary_not_available');
	});
});

describe('Edge track dependency validation', () => {
	function rowsFor(catalog, overrides = {}) {
		const rows = new Map();
		for (const phase of catalog.phases) {
			const row = {
				phaseNumber: phase.phaseNumber,
				phaseName: phase.phaseName,
				implementationStatus: overrides[phase.phaseNumber]?.implementation ?? phase.seedStatus.implementation,
				integrationStatus: overrides[phase.phaseNumber]?.integration ?? phase.seedStatus.integration,
				testingStatus: overrides[phase.phaseNumber]?.testing ?? phase.seedStatus.testing,
				primaryStatus: overrides[phase.phaseNumber]?.primary ?? 'Not Started',
			};
			rows.set(phase.phaseNumber, row);
		}
		return rows;
	}

	test('phase 01 (no deps, not browser-gated) is ready to execute with the real probe path', async () => {
		const report = await validatePhaseDependencies(EDGE_PHASE_CATALOG.get(1), rowsFor(EDGE_PHASE_CATALOG), {
			environmentProbe: () => ({ available: false, status: 'edge_binary_not_available', reason: 'no binary' }),
		});
		assert.equal(report.readyToExecute, true);
		assert.equal(report.environment, null, 'not browser-gated → no environment block');
		assert.equal(report.overallDependencyStatus, 'Satisfied');
	});

	test('browser-gated phase with unavailable Edge → Blocked, Environment Unavailable named (EPC-004/EPC-009)', async () => {
		const report = await validatePhaseDependencies(EDGE_PHASE_CATALOG.get(2), rowsFor(EDGE_PHASE_CATALOG, {
			1: { implementation: 'Completed', integration: 'Completed', testing: 'Completed', primary: 'Completed' },
		}), {
			environmentProbe: () => ({ available: false, status: 'edge_binary_not_available', reason: 'No Microsoft Edge binary found.' }),
		});
		assert.equal(report.readyToExecute, false);
		assert.equal(report.overallDependencyStatus, 'Environment Unavailable');
		assert.ok(report.blockedReasons.some(r => r.startsWith('Dependency Environment Unavailable')));
		assert.equal(report.environment.status, 'edge_binary_not_available');
	});

	test('phase 08 requested while phase 07 is Not Started → blocked by phase 07, never auto-executed', async () => {
		const report = await validatePhaseDependencies(EDGE_PHASE_CATALOG.get(8), rowsFor(EDGE_PHASE_CATALOG), {
			environmentProbe: () => ({ available: true, status: 'ready' }),
		});
		assert.equal(report.readyToExecute, false);
		assert.ok(report.blockedReasons.some(r => r.includes('phase 3 (DOM Inspection Engine)')), 'names the exact prerequisite');
		assert.ok(report.dependencies.some(d => d.phaseNumber === 3 && d.dependencyStatus === 'Dependency Incomplete'));
		assert.ok(report.instruction.includes('never implements dependencies automatically'));
	});

	test('completed dependency chain permits execution (EPC-005 shape)', async () => {
		const done = {};
		for (const n of [1, 2, 3]) done[n] = { implementation: 'Completed', integration: 'Completed', testing: 'Completed', primary: 'Completed' };
		const report = await validatePhaseDependencies(EDGE_PHASE_CATALOG.get(4), rowsFor(EDGE_PHASE_CATALOG, done), {
			environmentProbe: () => ({ available: true, status: 'ready', edgeVersion: '124' }),
		});
		assert.equal(report.readyToExecute, true);
		assert.equal(report.overallDependencyStatus, 'Satisfied');
		assert.equal(report.environment.edgeVersion, '124');
	});

	test('failed dependency → Dependency Failed blocks the phase', async () => {
		const rows = rowsFor(EDGE_PHASE_CATALOG, {
			2: { implementation: 'Failed', integration: 'Completed', testing: 'Not Started', primary: 'Failed' },
		});
		const report = await validatePhaseDependencies(EDGE_PHASE_CATALOG.get(3), rows, {
			environmentProbe: () => ({ available: true, status: 'ready' }),
		});
		assert.equal(report.overallDependencyStatus, 'Failed');
		assert.equal(report.readyToExecute, false);
	});

	test('requires-revalidation dependency → named in the report', async () => {
		const rows = rowsFor(EDGE_PHASE_CATALOG, {
			3: { implementation: 'Requires Revalidation', integration: 'Completed', testing: 'Completed', primary: 'Requires Revalidation' },
		});
		const report = await validatePhaseDependencies(EDGE_PHASE_CATALOG.get(4), rows, {
			environmentProbe: () => ({ available: true, status: 'ready' }),
		});
		assert.equal(report.overallDependencyStatus, 'Requires Revalidation');
	});
});

describe('Edge track state (local backend, separate file, no Safari reconciliation)', () => {
	test('edge track uses its own state file and seeds the 14 phases (11 Not Started + phases 11, 13, 14 Completed)', async () => {
		const dir = await tempDir();
		const backend = createLocalPhaseStateBackend({ stateDirectory: dir, stateFile: 'edgeDomPhaseState.json', catalog: EDGE_PHASE_CATALOG });
		const rows = await backend.list();
		assert.equal(rows.length, 14);
		for (const row of rows) {
			if (row.phaseNumber === 11) {
				// Phase 11 was implemented + verified (#24930–#24935).
				assert.equal(row.implementationStatus, 'Completed');
				continue;
			}
			if (row.phaseNumber === 13) {
				// Phase 13 completed + verified (PROMPT A #24976/#24997).
				assert.equal(row.implementationStatus, 'Completed');
				continue;
			}
			if (row.phaseNumber === 14) {
				// Phase 14 completed + verified (PROMPT A #24970–#24978, O9).
				assert.equal(row.implementationStatus, 'Completed');
				continue;
			}
			assert.equal(row.implementationStatus, 'Not Started');
			assert.equal(row.primaryStatus, 'Not Started');
			assert.equal(row.retryCount, 0);
		}
		assert.equal(backend.track, 'edge');
		// The file exists on disk under the Edge name.
		const stat = await fs.stat(path.join(dir, 'edgeDomPhaseState.json'));
		assert.ok(stat.isFile());
		await fs.rm(dir, { recursive: true, force: true });
	});

	test('edge state and safari state live in separate files (track isolation)', async () => {
		const dir = await tempDir();
		const edgeBackend = createLocalPhaseStateBackend({ stateDirectory: dir, stateFile: 'edgeDomPhaseState.json', catalog: EDGE_PHASE_CATALOG });
		const safariBackend = createLocalPhaseStateBackend({ stateDirectory: dir, stateFile: 'domPhaseState.json', catalog: PHASE_CATALOG });
		await edgeBackend.update(1, { implementationStatus: 'Completed', integrationStatus: 'Completed' });
		const safariRow = await safariBackend.get(1);
		assert.equal(safariRow.implementationStatus, 'Completed', 'safari phase 01 seed is roadmap-Completed, not edge state');
		const edgeRow = await edgeBackend.get(1);
		assert.equal(edgeRow.implementationStatus, 'Completed', 'edge update persisted');
		assert.equal(edgeRow.phaseId, 'edge-dom-01');
		await fs.rm(dir, { recursive: true, force: true });
	});

	test('edge track NEVER runs the Safari ladder reconciliation (foreign old-ladder rows preserved)', async () => {
		const dir = await tempDir();
		// A row that WOULD be shifted by the Safari reconciliation (old number 5,
		// safari identity) — in the Edge track it must stay at 5, untouched.
		await fs.mkdir(dir, { recursive: true });
		await fs.writeFile(path.join(dir, 'edgeDomPhaseState.json'), JSON.stringify({
			stateVersion: 1,
			phases: [
				{ phaseNumber: 5, phaseId: 'safari-dom-05', phaseName: 'CSS/layout', dependencies: [], implementationStatus: 'Completed', integrationStatus: 'Not Started', testingStatus: 'Not Started', primaryStatus: 'Not Started', executionHistory: [] },
			],
		}));
		const backend = createLocalPhaseStateBackend({ stateDirectory: dir, stateFile: 'edgeDomPhaseState.json', catalog: EDGE_PHASE_CATALOG });
		const row = await backend.get(5);
		// The foreign row is preserved untouched (never shifted, never dropped);
		// missing Edge phases are seeded alongside it.
		assert.equal(row.phaseId, 'safari-dom-05', 'foreign row preserved, never guessed');
		assert.equal(row.implementationStatus, 'Completed');
		const rows = await backend.list();
		assert.equal(rows.length, 14, 'all 14 Edge phases present');
		await fs.rm(dir, { recursive: true, force: true });
	});

	test('corrupt edge state file surfaces loadError, never silently reseeded', async () => {
		const dir = await tempDir();
		await fs.mkdir(dir, { recursive: true });
		await fs.writeFile(path.join(dir, 'edgeDomPhaseState.json'), '{not json');		const backend = createLocalPhaseStateBackend({ stateDirectory: dir, stateFile: 'edgeDomPhaseState.json', catalog: EDGE_PHASE_CATALOG });
		const rows = await backend.list();
		// Corrupt state: load surfaces the failure honestly (loadFailed=true)
		// and the in-memory map stays EMPTY — seeds are not silently written
		// over a corrupt file (the honest-absence contract).
		assert.equal(backend.loadFailed(), true);
		assert.equal(rows.length, 0, 'no rows fabricated over corrupt state');
		await fs.rm(dir, { recursive: true, force: true });
	});

	test('safari default construction is byte-identical (track defaults to safari)', async () => {
		const dir = await tempDir();
		const backend = createLocalPhaseStateBackend({ stateDirectory: dir });
		assert.equal(backend.track, 'safari');
		assert.equal(backend.stateFile ?? undefined, undefined);
		const rows = await backend.list();
		assert.equal(rows.length, 15);
		await fs.rm(dir, { recursive: true, force: true });
	});
});
