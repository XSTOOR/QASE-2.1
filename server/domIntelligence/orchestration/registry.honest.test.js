/**
 * Prompt A O1 (#23621): registry honest-status + contract completeness tests.
 *
 * The registry is the module metadata source of truth for the central
 * orchestrator. These tests pin the HONEST STATUS rules:
 *   - every implemented phase (03-12) has a registry entry
 *   - every entry carries the full Prompt A §3.2 contract fields
 *   - dependency edges match the prompt's recommended structure
 *   - the Safari WebDriver path (server/safari/) is NOT registered as an
 *     operational runtime module — QA runs dispatch it via the adapter
 *     layer (O3), and until then the registry must not claim it
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { MODULES, moduleById, modulesForMode, validateRegistry, REGISTRY_VERSION } from './registry.js';

test('O1: registry validates and covers phases 03-12', () => {
	const check = validateRegistry();
	assert.equal(check.ok, true, check.issues.join('; '));
	const phases = MODULES.map(m => m.phase).sort((a, b) => a - b);
	// Phases 3..11 in the registry's own numbering (inspection=3 …
	// bug-detection=11); scenario-generation=10. Phase 12 of the project's
	// roadmap (defect engine) is driven from the aggregate, not a module.
	// #25103: unified interaction testing sits at phase 7.5 (after
	// functional=7, before dynamic=8).
	assert.deepEqual(phases, [3, 4, 5, 6, 7, 7.5, 8, 9, 10, 11], 'phases 3-11 covered (+ interaction 7.5)');
});

test('O1: every entry carries the full Prompt A §3.2 contract fields', () => {
	for (const m of MODULES) {
		assert.ok(m.id, 'id');
		assert.ok(m.title, `${m.id}: title`);
		// #25103: interaction is registered at 7.5 — the registry numbering is
		// dense integers except the deliberately-interleaved unified interaction
		// module; both integer and half phases are contract-valid here.
		assert.ok(m.phase === 7.5 || Number.isInteger(m.phase), `${m.id}: phase`);
		assert.ok(m.phase >= 3 && m.phase <= 11, `${m.id}: phase in 3..11`);
		assert.ok(typeof m.description === 'string' && m.description.length >= 10, `${m.id}: description`);
		assert.ok(Number.isInteger(m.priority), `${m.id}: priority`);
		assert.ok(Array.isArray(m.dependencies), `${m.id}: dependencies array`);
		assert.ok(Array.isArray(m.modes), `${m.id}: modes`);
		assert.ok(m.flags && typeof m.flags === 'object', `${m.id}: flags per mode`);
		assert.ok(m.inputSchema && typeof m.inputSchema === 'object', `${m.id}: inputSchema`);
		assert.ok(m.outputSchema && typeof m.outputSchema === 'object', `${m.id}: outputSchema`);
		assert.ok(m.errorConfig?.retryMax !== undefined, `${m.id}: retryMax`);
		assert.ok(m.errorConfig?.retryBackoffMs !== undefined, `${m.id}: retryBackoffMs`);
		assert.ok(m.budget && typeof m.budget === 'object', `${m.id}: budget (timeout config)`);
		assert.ok(typeof m.safeParallel === 'boolean', `${m.id}: parallel eligibility`);
	}
});

test('O1: dependencies match the prompt-recommended structure (contract-derived)', () => {
	// Phase 04 (snapshot) — no hard deps (observation).
	assert.deepEqual(moduleById('snapshot').dependencies, []);
	// Phase 06 CSS/layout + Phase 07 accessibility consume DOM data →
	// they list no HARD registry dependency (they tolerate absence) but the
	// contract input schemas reference the inspection context.
	assert.ok(moduleById('layout').inputSchema, 'layout inputSchema');
	assert.ok(moduleById('accessibility').inputSchema, 'a11y inputSchema');
	// Phase 08 interaction testing REQUIRES inspection (valid locators).
	assert.ok(moduleById('functional').dependencies.includes('inspection'), 'functional requires inspection');
	// Phase 09 dynamic testing requires inspection (monitoring anchors).
	assert.ok(moduleById('dynamic').dependencies.includes('inspection'), 'dynamic requires inspection');
	// Phase 11 bug detection requires findings from modules → inspection.
	assert.ok(moduleById('bug-detection').dependencies.includes('inspection'), 'bug-detection requires inspection');
});

test('O1: interaction modules never parallel-eligible', () => {
	assert.equal(moduleById('functional').safeParallel, false);
	assert.equal(moduleById('interaction').safeParallel, false, '#25103: unified interaction never parallel');
	assert.equal(moduleById('dynamic').safeParallel, false);
	for (const id of ['inspection', 'snapshot', 'layout', 'accessibility', 'runtime']) {
		assert.equal(moduleById(id).safeParallel, true, `${id} passive`);
	}
});

test('O1: no Safari WebDriver path module registered as operational', () => {
	// The server/safari/ WebDriver layer is NOT a registry module: QA runs
	// dispatch it through the adapter layer (O3). The registry must not
	// claim a 'safari-webdriver' execution module — engine-equivalent
	// webkit runs cover the registry modules.
	const ids = MODULES.map(m => m.id);
	assert.ok(!ids.includes('safari-webdriver'), 'no safari-webdriver module entry');
	assert.ok(!ids.some(id => /webdriver/i.test(id)), 'no webdriver-named entries');
});

test('O1: modulesForMode is honest per engine mode', () => {
	const qa = modulesForMode('qa');
	const sqa = modulesForMode('sqa');
	const founder = modulesForMode('founder');
	assert.ok(qa.length >= 9, 'qa sees all modules');
	assert.ok(sqa.length >= 1 && sqa.length <= qa.length, 'sqa subset');
	assert.ok(founder.length >= 1 && founder.length <= qa.length, 'founder subset');
	assert.ok(!qa.some(m => !m.modes.includes('qa')), 'qa list consistent');
});

test('O1: registry version pinned (module contract versioning)', () => {
	assert.ok(typeof REGISTRY_VERSION === 'string' && /^\d+\.\d+\.\d+$/.test(REGISTRY_VERSION));
});
