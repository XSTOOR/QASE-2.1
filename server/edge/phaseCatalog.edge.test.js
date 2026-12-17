/**
 * Edge phase catalog tests (PROMPT 00, ticket #24335).
 * EDGE-PHASE-001…
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { EDGE_PHASE_CATALOG, EDGE_PHASE_ROWS } from '../domPhaseExecution/edgePhaseCatalog.js';
import { definePhaseCatalog, PHASE_STATUS_VOCABULARY } from '../domPhaseExecution/phaseCatalog.js';
import { createLocalPhaseStateBackend, createPhaseStateService } from '../domPhaseExecution/phaseState.js';
import { validatePhaseDependencies } from '../domPhaseExecution/dependencyValidator.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('EDGE-PHASE-001 all 14 phases register with unique numbers and ids', () => {
	assert.equal(EDGE_PHASE_CATALOG.phases.length, 14);
	const numbers = EDGE_PHASE_CATALOG.phases.map(p => p.phaseNumber);
	assert.deepEqual([...numbers].sort((a, b) => a - b), Array.from({ length: 14 }, (_, i) => i + 1));
	for (const p of EDGE_PHASE_CATALOG.phases) assert.match(p.phaseId, /^edge-dom-\d{2}$/);
});

test('EDGE-PHASE-002 nothing auto-executes — unseeded phases stay Not Started; only genuinely completed phases are seeded Completed', () => {
	// Only phases whose real implementation shipped are seeded Completed:
	// phase 11 (Edge DOM test generation, tickets #24918–#24935) and, after
	// the O9 validation matrix passed (#24978), phase 13 (QASE Workflow
	// Integration) and phase 14 (Centralized Orchestration, Prompt A
	// O1–O8, tickets #24970–#24977). Those seeds reflect genuine completed
	// work, not auto-execution. Everything else must remain Not Started.
	const genuinelyCompleted = new Set([11, 13, 14]);
	for (const p of EDGE_PHASE_CATALOG.phases) {
		if (genuinelyCompleted.has(p.phaseNumber)) {
			assert.deepEqual(p.seedStatus, { implementation: 'Completed', integration: 'Completed', testing: 'Completed' }, `phase ${p.phaseNumber} seed reflects shipped work`);
		} else {
			assert.equal(p.seedStatus.implementation, 'Not Started', `${p.phaseId} implementation must not be seeded past Not Started`);
			assert.equal(p.seedStatus.integration, 'Not Started', `${p.phaseId} integration must not be seeded past Not Started`);
			assert.equal(p.seedStatus.testing, 'Not Started', `${p.phaseId} testing must not be seeded past Not Started`);
		}
	}
});

test('EDGE-PHASE-003 dependencies form a DAG (definePhaseCatalog rejects cycles)', () => {
	// The real catalog constructs without throwing — the DAG is valid.
	assert.ok(EDGE_PHASE_CATALOG.phases.length > 0);
	// A cyclic variant is rejected loudly:
	const cyclic = EDGE_PHASE_ROWS.map(p => ({ ...p }));
	cyclic[0].dependencies = [2]; // 1 depends on 2, 2 depends on 1
	assert.throws(() => definePhaseCatalog(cyclic), /cycle/);
});

test('EDGE-PHASE-004 dependency progression is blocked out of order (never auto-implemented)', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'edge-phase-state-'));
	try {
		const backend = createLocalPhaseStateBackend({
			stateDirectory: dir,
			stateFile: 'edgeDomPhaseState.json',
			catalog: EDGE_PHASE_CATALOG,
		});
		const state = createPhaseStateService(backend, { catalog: EDGE_PHASE_CATALOG });
		const rows = await state.listPhases();
		assert.equal(rows.length, 14);
		// Phase 3 (DOM Inspection) requires phase 2 — with everything Not Started
		// the dependency validation must block, not pass silently.
		const phase3 = EDGE_PHASE_CATALOG.get(3);
		const validation = await validatePhaseDependencies(phase3, rows, { environmentProbe: async () => true });
		assert.equal(validation.readyToExecute, false, 'phase 3 must not be ready while phase 2 is Not Started');
		assert.ok(validation.blockedReasons.length > 0, 'the blocker names the unsatisfied dependency');
		assert.match(validation.instruction, /never implements dependencies automatically/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('EDGE-PHASE-005 the Edge state file is separate from Safari state (never shared)', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'edge-phase-sep-'));
	try {
		const backend = createLocalPhaseStateBackend({
			stateDirectory: dir,
			stateFile: 'edgeDomPhaseState.json',
			catalog: EDGE_PHASE_CATALOG,
		});
		const state = createPhaseStateService(backend, { catalog: EDGE_PHASE_CATALOG });
		await state.listPhases(); // forces load + persist
		const { readdirSync, readFileSync } = await import('node:fs');
		const files = readdirSync(dir);
		assert.deepEqual(files, ['edgeDomPhaseState.json']); // Safari state file untouched elsewhere
		const raw = JSON.parse(readFileSync(join(dir, 'edgeDomPhaseState.json'), 'utf8'));
		assert.equal(raw.phases.length, 14);
		for (const row of raw.phases) assert.match(row.phaseId, /^edge-dom-/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('EDGE-PHASE-006 the catalog rows carry the customer phase list in order (Prompt 01 §3 names, shared registration)', () => {
	// The 14 phases are registered ONCE in server/domPhaseExecution/edgePhaseCatalog.js
	// (the Prompt 01 §3 table). PROMPT 00 §5 registration reuses that exact catalog —
	// same ids, same ladder, same purposes — so the name table asserted here is the
	// §3 naming, which the E2 contract test locks verbatim.
	const expected = [
		'Edge Architecture and Compatibility Audit',
		'Edge Browser Connection',
		'DOM Inspection Engine',
		'Shadow DOM and Iframe Inspection',
		'DOM Snapshots and Change Detection',
		'CSS and Layout Analysis',
		'Accessibility Analysis',
		'Browser Interaction Testing',
		'Dynamic DOM and Animation Monitoring',
		'Network and Runtime Diagnostics',
		'AI-Based Test Generation',
		'Automated Bug Detection and Evidence',
		'QASE Workflow Integration and Optimization',
		'Centralized Orchestration and Deployment',
	];
	assert.deepEqual(EDGE_PHASE_CATALOG.phases.map(p => p.phaseName), expected);
});

test('EDGE-PHASE-007 each phase documents purpose, deps, inputs/outputs (roadmap fields)', () => {
	for (const p of EDGE_PHASE_CATALOG.phases) {
		assert.ok(p.description.length > 30, `${p.phaseId} needs a purpose description`);
		assert.ok(p.notes.length > 0, `${p.phaseId} needs expected inputs/outputs`);
	}
});
