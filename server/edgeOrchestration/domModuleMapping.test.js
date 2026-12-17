/**
 * P13-3 (#24991) unit tests — DOM module selection → Edge orchestration
 * module mapping + dependency auto-include.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
	DOM_TO_EDGE_MODULE_MAP,
	withEdgeDependencies,
	domSelectionToEdgeModules,
	isEdgeOrchestrationEligible,
} from './domModuleMapping.js';
import { DOM_INTELLIGENCE_MODULE_IDS } from '../../public/qaScopeCatalog.js';
import { EDGE_MODULE_ROWS } from './edgeModuleRegistry.js';

test('DOM_TO_EDGE_MODULE_MAP: every launcher DOM module id maps', () => {
	// All 10 launcher ids are keys (nothing silently unmapped).
	assert.deepEqual(Object.keys(DOM_TO_EDGE_MODULE_MAP).sort(), [...DOM_INTELLIGENCE_MODULE_IDS].sort());
});

test('DOM_TO_EDGE_MODULE_MAP: every target is a real registry id', () => {
	for (const edgeIds of Object.values(DOM_TO_EDGE_MODULE_MAP)) {
		for (const id of edgeIds) {
			assert.ok(EDGE_MODULE_ROWS.some(row => row.id === id), `${id} is in EDGE_MODULE_ROWS`);
		}
	}
});

test('domSelectionToEdgeModules: undefined selection → undefined modules (full sweep)', () => {
	const result = domSelectionToEdgeModules(undefined);
	assert.equal(result.modules, undefined);
	assert.deepEqual(result.autoIncluded, []);
	assert.deepEqual(result.dropped, []);
});

test('domSelectionToEdgeModules: empty selection → undefined modules (not a narrowing)', () => {
	const result = domSelectionToEdgeModules([]);
	assert.equal(result.modules, undefined);
});

test('domSelectionToEdgeModules: inspection maps to EDGE-02 with required deps auto-included', () => {
	// EDGE-02 requires EDGE-01 (Browser Connection) — auto-include.
	const result = domSelectionToEdgeModules(['inspection']);
	assert.deepEqual(result.modules, ['EDGE-02', 'EDGE-01']);
	assert.deepEqual(result.autoIncluded, ['EDGE-01']);
	assert.deepEqual(result.dropped, []);
});

test('domSelectionToEdgeModules: bug-detection pulls its full required chain', () => {
	// EDGE-11 requires EDGE-02 + EDGE-10; EDGE-02 requires EDGE-01;
	// EDGE-10 requires EDGE-02 — transitive closure.
	const result = domSelectionToEdgeModules(['bug-detection']);
	assert.ok(result.modules.includes('EDGE-11'));
	assert.ok(result.modules.includes('EDGE-10'));
	assert.ok(result.modules.includes('EDGE-02'));
	assert.ok(result.modules.includes('EDGE-01'));
	// The directly-selected module is never in autoIncluded.
	assert.ok(!result.autoIncluded.includes('EDGE-11'));
});

test('domSelectionToEdgeModules: unknown ids are dropped, never invented', () => {
	const result = domSelectionToEdgeModules(['inspection', 'not-a-module']);
	assert.deepEqual(result.dropped, ['not-a-module']);
	assert.ok(result.modules.every(id => EDGE_MODULE_ROWS.some(row => row.id === id)));
});

test('domSelectionToEdgeModules: duplicates collapse', () => {
	const one = domSelectionToEdgeModules(['inspection']);
	const twice = domSelectionToEdgeModules(['inspection', 'inspection']);
	assert.deepEqual(one.modules, twice.modules);
});

test('domSelectionToEdgeModules: scenario-generation maps EDGE-10 (generation ≠ execution is the engine contract)', () => {
	const result = domSelectionToEdgeModules(['scenario-generation']);
	assert.deepEqual(result.modules, ['EDGE-10', 'EDGE-02', 'EDGE-01']);
});

test('withEdgeDependencies: full-sweep selection stays complete and stable', () => {
	const all = EDGE_MODULE_ROWS.map(row => row.id);
	const result = withEdgeDependencies(all);
	assert.deepEqual([...result.selected].sort(), [...all].sort());
	assert.deepEqual(result.autoIncluded, []);
});

test('withEdgeDependencies: empty input → empty output', () => {
	const result = withEdgeDependencies([]);
	assert.deepEqual(result.selected, []);
	assert.deepEqual(result.autoIncluded, []);
});

test('isEdgeOrchestrationEligible: engine override arms the cycle', () => {
	assert.equal(isEdgeOrchestrationEligible({ engine: 'edge', engineOverride: 'edge' }), true);
	assert.equal(isEdgeOrchestrationEligible({ engine: 'chromium' }), false);
	assert.equal(isEdgeOrchestrationEligible({ engine: 'webkit' }), false);
	assert.equal(isEdgeOrchestrationEligible({ engine: 'firefox' }), false);
	assert.equal(isEdgeOrchestrationEligible(null), false);
	assert.equal(isEdgeOrchestrationEligible(undefined), false);
});
