/**
 * DOM Phase Execution Controller — Phase A tests (#23200).
 * Catalog: 15 Safari DOM phases (Phase 05 prompt ladder, 2026-12-09: snapshot
 * at 05, former 05–13 → 06–14, E2E → 15), acyclic dependency graph, controlled
 * vocabulary. State store: idempotent seed, status transitions, append-only
 * history, honest persistence failure, phase-number reconciliation.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

import {
	PHASE_CATALOG, PHASE_COUNT, definePhaseCatalog, findCycles,
	SUB_STATUS_VOCABULARY, PHASE_STATUS_VOCABULARY, DEPENDENCY_STATUS_VOCABULARY,
} from './phaseCatalog.js';
import {
	createLocalPhaseStateBackend, createPhaseStateService, seedRowFor,
	primaryFromSubStatuses, normalizeIssue, reconcilePhaseNumbers, lastPhaseNumberReconciliation,
} from './phaseState.js';

function tempDir() {
	return fs.mkdtemp(path.join(os.tmpdir(), 'dom-phase-state-'));
}

// Catalog reconciliation regression (#23651): a persisted state row keeps its
// live execution state but refreshes identity fields when the catalog entry
// changes (documented data-change convention, 2026-12-08).
test('phaseState reconciles catalog identity changes without touching live state (#23651)', async () => {
	const dir = await tempDir();
	const v1Catalog = definePhaseCatalog([
		{ phaseId: 'safari-dom-04', phaseNumber: 4, phaseName: 'Snapshot & change detection', description: 'old', dependencies: [], moduleMap: [], testSuites: [], browserGated: false, seedStatus: { implementation: 'Not Started', integration: 'Not Started', testing: 'Not Started' } },
	]);
	const backend1 = createLocalPhaseStateBackend({ stateDirectory: dir, catalog: v1Catalog });
	await backend1.seedIfMissing();
	await backend1.update(4, { implementationStatus: 'Completed', primaryStatus: 'Blocked' });
	await backend1.appendHistory(4, { executionId: 'exec-reconcile-1', action: 'validate', actor: 'tester', outcome: 'blocked' });
	await backend1.list();

	// Same disk state, NEW catalog with a changed phase-4 name.
	const v2Catalog = definePhaseCatalog([
		{ phaseId: 'safari-dom-04', phaseNumber: 4, phaseName: 'Advanced Shadow DOM, Iframe and Navigation Inspection', description: 'new', dependencies: [], moduleMap: [], testSuites: [], browserGated: false, seedStatus: { implementation: 'Not Started', integration: 'Not Started', testing: 'Not Started' } },
	]);
	const backend2 = createLocalPhaseStateBackend({ stateDirectory: dir, catalog: v2Catalog });
	const row = (await backend2.get(4));
	assert.equal(row.phaseName, 'Advanced Shadow DOM, Iframe and Navigation Inspection');
	assert.equal(row.implementationStatus, 'Completed', 'live status preserved');
	assert.equal(row.primaryStatus, 'Blocked', 'live primary status preserved');
	assert.ok(row.executionHistory.some(h => h.executionId === 'exec-reconcile-1'), 'history preserved');
	await fs.rm(dir, { recursive: true, force: true });
});

describe('phase catalog (#23200, Phase 05 ladder #23804)', () => {
	test('registers all 15 phases with the Phase 05 prompt ladder numbers and names', () => {
		assert.equal(PHASE_COUNT, 15);
		assert.equal(PHASE_CATALOG.phases.map(p => p.phaseNumber).join(','), '1,2,3,4,5,6,7,8,9,10,11,12,13,14,15');
		// Names: 1–4 verbatim from the roadmap (with the documented 2026-12-08
		// phase-4 title); 5 = snapshot/change (Phase 05 prompt); 6–14 = the
		// roadmap's former 5–13; 15 = E2E.
		assert.equal(PHASE_CATALOG.get(1).phaseName, 'Architecture audit');
		assert.equal(PHASE_CATALOG.get(4).phaseName, 'Advanced Shadow DOM, Iframe and Navigation Inspection');
		assert.equal(PHASE_CATALOG.get(5).phaseName, 'DOM Snapshot and Change Detection');
		assert.equal(PHASE_CATALOG.get(6).phaseName, 'CSS/layout');
		assert.equal(PHASE_CATALOG.get(12).phaseName, 'Bug detection & evidence');
		assert.equal(PHASE_CATALOG.get(15).phaseName, 'E2E validation');
	});

	test('dependency edges match the Phase 05 prompt ladder graph', () => {
		assert.deepEqual(PHASE_CATALOG.get(1).dependencies, []);
		assert.deepEqual(PHASE_CATALOG.get(2).dependencies, [1]);
		assert.deepEqual(PHASE_CATALOG.get(3).dependencies, [2]);
		assert.deepEqual(PHASE_CATALOG.get(4).dependencies, [3]);
		assert.deepEqual(PHASE_CATALOG.get(5).dependencies, [4]);
		assert.deepEqual(PHASE_CATALOG.get(6).dependencies, [5]);
		assert.deepEqual(PHASE_CATALOG.get(7).dependencies, [3]);
		assert.deepEqual(PHASE_CATALOG.get(8).dependencies, [3]);
		assert.deepEqual(PHASE_CATALOG.get(9).dependencies, [3]);
		assert.deepEqual(PHASE_CATALOG.get(10).dependencies, [3]);
		assert.deepEqual(PHASE_CATALOG.get(11).dependencies, [3, 4, 5, 6, 7, 8, 9, 10]);
		assert.deepEqual(PHASE_CATALOG.get(12).dependencies, [3]);
		assert.deepEqual(PHASE_CATALOG.get(13).dependencies, [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
		// Phase 14 widened from [12] to the hardening scope over 01–13 (Phase 14
		// prompt reconciliation, 2026-12-10) — documented catalog data change.
		assert.deepEqual(PHASE_CATALOG.get(14).dependencies, [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
		assert.deepEqual(PHASE_CATALOG.get(15).dependencies, [14]);
	});

	test('seed statuses are the roadmap statuses (01 done in Safari 00, 09+10 shipped, rest not started)', () => {
		// Phase 01 is DONE per the roadmap (analysis deliverable) — testing N/A.
		assert.equal(PHASE_CATALOG.get(1).seedStatus.implementation, 'Completed');
		assert.equal(PHASE_CATALOG.get(1).seedStatus.testing, 'N/A');
		// Phase 09 shipped (commit 2e095f2, SF1-SF8 on Chromium + WebKit).
		assert.equal(PHASE_CATALOG.get(9).seedStatus.implementation, 'Completed');
		assert.equal(PHASE_CATALOG.get(9).seedStatus.integration, 'Completed');
		assert.equal(PHASE_CATALOG.get(9).seedStatus.testing, 'Completed');
		// Phase 10 shipped (commits 11b1b78 + f274f96: server/runtime/ provider
		// architecture, Layer-1 collector, slow-API bands, security classes,
		// correlation + confidence, three-engine bridge, WebKit matrix).
		assert.equal(PHASE_CATALOG.get(10).seedStatus.implementation, 'Completed');
		assert.equal(PHASE_CATALOG.get(10).seedStatus.integration, 'Completed');
		assert.equal(PHASE_CATALOG.get(10).seedStatus.testing, 'Completed');
		// Phase 11 shipped (commit f6f5ac3: server/qa/domTestGen/ AI DOM test
		// generation, 228/228 tests green incl. 26-ID matrix, migration 061,
		// generate/preview/review/batch API surface).
		assert.equal(PHASE_CATALOG.get(11).seedStatus.implementation, 'Completed');
		assert.equal(PHASE_CATALOG.get(11).seedStatus.integration, 'Completed');
		assert.equal(PHASE_CATALOG.get(11).seedStatus.testing, 'Completed');
		// Phase 14 shipped (#24237, restores wiped #24229: adapter-registry
		// production wiring + live /api/safari/status orchestration block).
		assert.equal(PHASE_CATALOG.get(14).seedStatus.implementation, 'Completed');
		assert.equal(PHASE_CATALOG.get(14).seedStatus.integration, 'Completed');
		assert.equal(PHASE_CATALOG.get(14).seedStatus.testing, 'Completed');
		// Phases 02-08, 12-13, 15: no phase implementation exists yet (roadmap states this).
		for (const phase of PHASE_CATALOG.phases.filter(p => [2, 3, 4, 5, 6, 7, 8, 12, 13, 15].includes(p.phaseNumber))) {
			assert.equal(phase.seedStatus.implementation, 'Not Started', `phase ${phase.phaseNumber} impl`);
			assert.equal(phase.seedStatus.integration, 'Not Started', `phase ${phase.phaseNumber} integ`);
			assert.equal(phase.seedStatus.testing, 'Not Started', `phase ${phase.phaseNumber} test`);
		}
	});

	test('dependency graph is acyclic', () => {
		const cycles = findCycles(PHASE_CATALOG.phases);
		assert.deepEqual(cycles, []);
	});

	test('dependentsOf returns direct dependents', () => {
		assert.deepEqual(PHASE_CATALOG.dependentsOf(3), [4, 7, 8, 9, 10, 11, 12, 13, 14]);
		assert.deepEqual(PHASE_CATALOG.dependentsOf(5), [6, 11, 13, 14]);
		assert.deepEqual(PHASE_CATALOG.dependentsOf(12), [13, 14]);
		// Phase 14 (hardening) now depends on 13 as well; 15 depends on 14.
		assert.deepEqual(PHASE_CATALOG.dependentsOf(13), [14]);
		assert.deepEqual(PHASE_CATALOG.dependentsOf(14), [15]);
		assert.deepEqual(PHASE_CATALOG.dependentsOf(15), []);
	});

	test('status vocabularies match the Prompt 01 §05/§04 lists', () => {
		for (const status of ['Not Started', 'In Progress', 'Completed', 'Failed', 'Blocked', 'Requires Revalidation']) {
			assert.ok(PHASE_STATUS_VOCABULARY.includes(status));
		}
		assert.equal(DEPENDENCY_STATUS_VOCABULARY.length, 6);
	});

	test('definePhaseCatalog rejects duplicate numbers, missing deps and cycles', () => {
		assert.throws(() => definePhaseCatalog([{ phaseNumber: 1, phaseId: 'a', phaseName: 'A', dependencies: [], seedStatus: { implementation: 'Completed', integration: 'Completed', testing: 'Completed' } }, { phaseNumber: 1, phaseId: 'b', phaseName: 'B', dependencies: [], seedStatus: { implementation: 'Completed', integration: 'Completed', testing: 'Completed' } }]), /Duplicate phase number 1/);
		assert.throws(() => definePhaseCatalog([{ phaseNumber: 1, phaseId: 'a', phaseName: 'A', dependencies: [9], seedStatus: { implementation: 'Completed', integration: 'Completed', testing: 'Completed' } }]), /depends on phase 9, which is not in the catalog/);
		assert.throws(() => definePhaseCatalog([
			{ phaseNumber: 1, phaseId: 'a', phaseName: 'A', dependencies: [2], seedStatus: { implementation: 'Completed', integration: 'Completed', testing: 'Completed' } },
			{ phaseNumber: 2, phaseId: 'b', phaseName: 'B', dependencies: [1], seedStatus: { implementation: 'Completed', integration: 'Completed', testing: 'Completed' } },
		]), /cycle/);
	});

	test('catalog is frozen (definitions cannot be mutated)', () => {
		assert.throws(() => { PHASE_CATALOG.get(1).phaseName = 'renamed'; });
	});
});

describe('phase state store (#23200, local backend)', () => {
	test('seeds exactly one row per phase and re-seeding is idempotent', async () => {
		const dir = await tempDir();
		const backend = createLocalPhaseStateBackend({ stateDirectory: dir });
		const rows = await backend.list();
		assert.equal(rows.length, 15);
		const before = JSON.stringify(rows);
		const backend2 = createLocalPhaseStateBackend({ stateDirectory: dir });
		const rows2 = await backend2.list();
		assert.equal(rows2.length, 15);
		// Idempotent: statuses preserved (phase numbers + statuses identical).
		assert.deepEqual(rows2.map(r => [r.phaseNumber, r.implementationStatus]), rows.map(r => [r.phaseNumber, r.implementationStatus]));
		void before;
		await fs.rm(dir, { recursive: true, force: true });
	});

	test('update changes sub-statuses and derives primary status separately', async () => {
		const dir = await tempDir();
		const service = createPhaseStateService(createLocalPhaseStateBackend({ stateDirectory: dir }));
		// A completed code change alone must not read as a validated phase.
		const updated = await service.updatePhase(5, { implementationStatus: 'Completed', integrationStatus: 'In Progress', testingStatus: 'Not Started' });
		assert.equal(updated.implementationStatus, 'Completed');
		assert.equal(updated.primaryStatus, 'In Progress');
		const failed = await service.updatePhase(5, { testingStatus: 'Failed' });
		assert.equal(failed.primaryStatus, 'Failed');
		await fs.rm(dir, { recursive: true, force: true });
	});

	test('execution history is append-only and bounded', async () => {
		const dir = await tempDir();
		const service = createPhaseStateService(createLocalPhaseStateBackend({ stateDirectory: dir }));
		await service.appendExecutionHistory(3, { executionId: 'exec-1', action: 'execute', actor: 'dev', timestamp: '2026-12-07T00:00:00Z', outcome: 'Completed' });
		await service.appendExecutionHistory(3, { executionId: 'exec-2', action: 'retry', actor: 'dev', timestamp: '2026-12-07T01:00:00Z', outcome: 'Failed' });
		const row = await service.getPhase(3);
		assert.deepEqual(row.executionHistory.map(h => h.executionId), ['exec-1', 'exec-2']);
		await fs.rm(dir, { recursive: true, force: true });
	});

	test('update rejects unregistered phase numbers', async () => {
		const dir = await tempDir();
		const service = createPhaseStateService(createLocalPhaseStateBackend({ stateDirectory: dir }));
		await assert.rejects(() => service.updatePhase(99, {}), /not registered/);
		await fs.rm(dir, { recursive: true, force: true });
	});

	test('state persists to disk and reloads (survives restart)', async () => {
		const dir = await tempDir();
		const first = createPhaseStateService(createLocalPhaseStateBackend({ stateDirectory: dir }));
		await first.updatePhase(6, { testingStatus: 'In Progress' });
		const second = createPhaseStateService(createLocalPhaseStateBackend({ stateDirectory: dir }));
		const row = await second.getPhase(6);
		assert.equal(row.testingStatus, 'In Progress');
		await fs.rm(dir, { recursive: true, force: true });
	});

	test('primaryFromSubStatuses: N/A counts as satisfied, Verified counts as completed', () => {
		assert.equal(primaryFromSubStatuses('Completed', 'Completed', 'N/A'), 'Completed');
		assert.equal(primaryFromSubStatuses('Verified', 'Verified', 'Verified'), 'Completed');
		assert.equal(primaryFromSubStatuses('Completed', 'Completed', 'In Progress'), 'In Progress');
		assert.equal(primaryFromSubStatuses('Completed', 'Failed', 'Completed'), 'Failed');
	});

	test('seedRowFor carries the full Prompt 01 §2 field set', () => {
		const row = seedRowFor(PHASE_CATALOG.get(2));
		for (const key of [
			'phaseId', 'phaseNumber', 'phaseName', 'dependencies',
			'implementationStatus', 'integrationStatus', 'testingStatus', 'primaryStatus',
			'executionId', 'createdDate', 'lastUpdated', 'completionDate',
			'filesChanged', 'dependenciesUsed', 'evidence', 'knownIssues',
			'executionStartTime', 'executionEndTime', 'executionDurationMs',
			'lastExecutionAttempt', 'retryCount', 'lastError',
			'lastSuccessfulValidation', 'executionHistory',
		]) {
			assert.ok(key in row, `missing field ${key}`);
		}
	});

	test('normalizeIssue drops unknown shapes (never fabricated)', () => {
		assert.equal(normalizeIssue(null), null);
		assert.equal(normalizeIssue({}), null);
		const issue = normalizeIssue({ description: 'x'.repeat(600), severity: 'weird' });
		assert.equal(issue.description.length, 500);
		assert.equal(issue.severity, 'medium');
	});

	test('corrupt state file is surfaced, not silently reseeded', async () => {
		const dir = await tempDir();
		await fs.mkdir(dir, { recursive: true });
		await fs.writeFile(path.join(dir, 'domPhaseState.json'), '{corrupt', 'utf8');
		const backend = createLocalPhaseStateBackend({ stateDirectory: dir });
		// loadFailed() becomes true after a load attempt; the failure is honest.
		await backend.list();
		assert.equal(backend.loadFailed(), true);
		await fs.rm(dir, { recursive: true, force: true });
	});

	test('phase-number shift: old 5–13 rows map to 6–14, phases 1–4 untouched (#23804)', async () => {
		const dir = await tempDir();
		// Simulate a pre-shift state file: 14 rows, phases 5–14 with the OLD
		// ladder identities (all Not Started), phases 1–4 current.
		const oldRows = [];
		for (let n = 1; n <= 4; n += 1) {
			oldRows.push(seedRowFor(PHASE_CATALOG.get(n)));
		}
		// OLD ladder rows at numbers 5–14 (pre-shift ids AND names).
		const OLD_NAMES = { 5: 'CSS/layout', 6: 'Accessibility', 7: 'Interaction testing', 8: 'Dynamic DOM/animation', 9: 'Network/runtime', 10: 'AI test generation', 11: 'Bug detection & evidence', 12: 'Integration & optimization', 13: 'Central orchestration', 14: 'E2E validation' };
		for (let n = 5; n <= 14; n += 1) {
			const row = seedRowFor(PHASE_CATALOG.get(n <= 13 ? n + 1 : 15));
			row.phaseId = `safari-dom-${String(n).padStart(2, '0')}`;
			row.phaseNumber = n;
			row.phaseName = OLD_NAMES[n];
			oldRows.push(row);
		}
		await fs.mkdir(dir, { recursive: true });
		await fs.writeFile(path.join(dir, 'domPhaseState.json'), JSON.stringify({ stateVersion: 1, updatedAt: '2026-12-08T00:00:00Z', phases: oldRows }), 'utf8');

		const backend = createLocalPhaseStateBackend({ stateDirectory: dir });
		const rows = await backend.list();
		// 15 rows after reconciliation (old 5–14 → 6–15) + seeding of the new 5.
		assert.equal(rows.length, 15);
		// Phase 3 untouched (phases 1–4 never touched).
		const phase3 = rows.find(r => r.phaseNumber === 3);
		assert.equal(phase3.phaseId, 'safari-dom-03');
		// New phase 5 seeded fresh.
		const phase5 = rows.find(r => r.phaseNumber === 5);
		assert.equal(phase5.phaseId, 'safari-dom-05');
		assert.equal(phase5.phaseName, 'DOM Snapshot and Change Detection');
		// Old 14 (E2E validation) shifted to 15; identity then refreshed from
		// the catalog by the existing reconciliation.
		const phase15 = rows.find(r => r.phaseNumber === 15);
		assert.equal(phase15.phaseId, 'safari-dom-15');
		assert.equal(phase15.phaseName, 'E2E validation');
		// Old 13 (Central orchestration) shifted to 14; identity then refreshed
		// from the catalog by the existing reconciliation (#24097 Phase 14
		// prompt reconciliation — name now 'Security, performance, reliability
		// & production').
		const phase14 = rows.find(r => r.phaseNumber === 14);
		assert.equal(phase14.phaseId, 'safari-dom-14');
		assert.equal(phase14.phaseName, 'Security, performance, reliability & production');
		// Old 5 (CSS/layout) shifted to 6.
		const phase6 = rows.find(r => r.phaseNumber === 6);
		assert.equal(phase6.phaseId, 'safari-dom-06');
		assert.equal(phase6.phaseName, 'CSS/layout');
		// Shift diagnostics exposed honestly: all ten old rows shifted, none preserved.
		const recon = backend.phaseNumberReconciliation();
		assert.equal(recon.shifted.length, 10);
		assert.deepEqual(recon.preserved, []);
		await fs.rm(dir, { recursive: true, force: true });
	});

	test('phase-number shift preserves mismatched and live rows, never drops them (#23804)', async () => {
		const dir = await tempDir();
		const rows = [];
		// Row 5 with a foreign phaseId (user-edited): must be preserved as-is.
		const foreign = seedRowFor(PHASE_CATALOG.get(5));
		foreign.phaseId = 'custom-phase-five';
		rows.push(foreign);
		// Row 6 (old ladder = safari-dom-06 Accessibility) with live execution
		// state: it moves WITH its full state to 7 — the phase content is
		// unchanged, only its number; leaving a live row at 6 would
		// misattribute it to the new phase 6 (CSS/layout).
		const live = seedRowFor(PHASE_CATALOG.get(7));
		live.phaseId = 'safari-dom-06';
		live.phaseNumber = 6;
		live.phaseName = 'Accessibility';
		live.implementationStatus = 'In Progress';
		live.executionId = 'exec-live-1';
		rows.push(live);
		await fs.mkdir(dir, { recursive: true });
		await fs.writeFile(path.join(dir, 'domPhaseState.json'), JSON.stringify({ stateVersion: 1, updatedAt: '2026-12-08T00:00:00Z', phases: rows }), 'utf8');

		const map = reconcilePhaseNumbers(new Map(rows.map(r => [r.phaseNumber, r])), PHASE_CATALOG);
		// Foreign row preserved at 5 (identity does not match the old ladder).
		assert.equal(map.get(5)?.phaseId, 'custom-phase-five');
		// Live old-6 row (identity matches old ladder) moved to 7 with full state.
		assert.ok(!map.has(6), 'old 6 moved to 7, so slot 6 is free');
		assert.equal(map.get(7)?.phaseId, 'safari-dom-06');
		assert.equal(map.get(7)?.implementationStatus, 'In Progress');
		assert.equal(map.get(7)?.executionId, 'exec-live-1');
		await fs.rm(dir, { recursive: true, force: true });
	});

	test('reconcilePhaseNumbers is idempotent (second run shifts nothing)', () => {
		const rows = [];
		const OLD_NAMES = { 5: 'CSS/layout', 6: 'Accessibility', 7: 'Interaction testing', 8: 'Dynamic DOM/animation', 9: 'Network/runtime', 10: 'AI test generation', 11: 'Bug detection & evidence', 12: 'Integration & optimization', 13: 'Central orchestration', 14: 'E2E validation' };
		for (let n = 5; n <= 14; n += 1) {
			const row = seedRowFor(PHASE_CATALOG.get(n <= 13 ? n + 1 : 15));
			row.phaseId = `safari-dom-${String(n).padStart(2, '0')}`;
			row.phaseNumber = n;
			row.phaseName = OLD_NAMES[n];
			rows.push(row);
		}
		const map = reconcilePhaseNumbers(new Map(rows.map(r => [r.phaseNumber, r])), PHASE_CATALOG);
		// All ten old rows shifted +1 (old 14 → 15 included).
		assert.deepEqual([...map.keys()].sort((a, b) => a - b), [6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
		// Second run: rows at 6–15 keep OLD identities (the pure function
		// shifts numbers only — identity refresh is the catalog-reconciliation
		// step in load()), so the old-ladder match at 5–14 finds nothing to
		// shift. The shift result reports zero shifts.
		const map2 = reconcilePhaseNumbers(map, PHASE_CATALOG);
		assert.deepEqual([...map2.keys()].sort((a, b) => a - b), [6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
		const recon = lastPhaseNumberReconciliation();
		assert.equal(recon.shifted.length, 0);
	});

	test('phase 7 catalog entry matches the Phase 07 prompt definition (#23881)', () => {
		const phase = PHASE_CATALOG.get(7);
		assert.equal(phase.phaseId, 'safari-dom-07');
		assert.equal(phase.phaseName, 'Advanced Accessibility Analysis Engine');
		assert.ok(phase.description.includes('WCAG 2.2'));
		assert.ok(phase.description.includes('axe-core'));
		assert.deepEqual(phase.dependencies, [3]);
		// Reuse-first moduleMap: pure Chrome checks stay the backbone.
		assert.ok(phase.moduleMap.includes('server/qa/accessibility/'));
		assert.ok(phase.moduleMap.includes('server/safari/a11yExtractionScript.js'));
	});

	test('phase 8 catalog entry matches the Phase 08 prompt definition (#24032)', () => {
		const phase = PHASE_CATALOG.get(8);
		assert.equal(phase.phaseId, 'safari-dom-08');
		assert.equal(phase.phaseName, 'Interaction Testing Engine');
		assert.ok(phase.description.includes('W3C WebDriver'));
		assert.ok(phase.description.includes('No synthetic pass without observed effect'));
		assert.deepEqual(phase.dependencies, [3]);
		// Reuse-first moduleMap: the bounded W3C runner stays the base.
		assert.ok(phase.moduleMap.includes('server/safari/webDriverManager.js'));
		assert.ok(phase.moduleMap.includes('server/safari/elementLocator.js'));
		assert.ok(phase.moduleMap.includes('server/safari/interactionRunService.js'));
		assert.ok(phase.notes.includes('Former phase 07'));
	});
});