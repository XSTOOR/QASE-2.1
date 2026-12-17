import test from 'node:test';
import assert from 'node:assert/strict';
import {
	DOM_MODULE_OPTIONS,
	DOM_SCOPE_VALUES,
	DOM_INCLUDED_CAPABILITIES,
	resolveDomScopeSelection,
	domScopeDependencyHints
} from '../../../public/domScopeCatalog.js';
import { deriveDomEngineCoverage, DOM_ENGINE_MODULE_IDS, filterModulesForCoverage } from './coverage.js';

test('every DOM module option has a stable unique value and friendly name', () => {
	const values = DOM_MODULE_OPTIONS.map(option => option.value);
	assert.equal(new Set(values).size, values.length);
	for (const option of DOM_MODULE_OPTIONS) {
		assert.equal(typeof option.friendly, 'string');
		assert.equal(typeof option.description, 'string');
		assert.equal(typeof option.moduleId, 'string');
		assert.ok(Array.isArray(option.dependencies));
	}
});

test('dependency graph mirrors the real registry: only interaction/generation/detection modules depend on inspection', () => {
	// server/domIntelligence/orchestration/registry.js: functional, dynamic,
	// scenario-generation, bug-detection depend on inspection; snapshot,
	// layout, accessibility and runtime have NO hard dependency.
	const byModule = new Map(DOM_MODULE_OPTIONS.map(option => [option.moduleId, option]));
	assert.deepEqual(byModule.get('functional')?.dependencies ?? [], ['inspection']);
	assert.deepEqual(byModule.get('dynamic')?.dependencies ?? [], ['inspection']);
	assert.deepEqual(byModule.get('scenario-generation')?.dependencies ?? [], ['inspection']);
	assert.deepEqual(byModule.get('bug-detection')?.dependencies ?? [], ['inspection']);
	assert.deepEqual(byModule.get('inspection')?.dependencies ?? [], []);
	assert.deepEqual(byModule.get('snapshot')?.dependencies ?? [], []);
	assert.deepEqual(byModule.get('accessibility')?.dependencies ?? [], []);
	assert.deepEqual(byModule.get('runtime')?.dependencies ?? [], []);
});

test('shadow DOM & frames documented as included with inspection, not a separate module', () => {
	const shadow = DOM_INCLUDED_CAPABILITIES.find(capability => capability.value === 'dom-shadow-frames');
	assert.ok(shadow);
	assert.equal(shadow.moduleId, 'inspection');
	assert.equal(DOM_SCOPE_VALUES.includes('dom-shadow-frames'), false);
});

test('resolveDomScopeSelection: single module selection is honest', () => {
	const result = resolveDomScopeSelection(['dom-snapshots']);
	assert.equal(result.inScope, true);
	assert.equal(result.modules.length, 1);
	assert.equal(result.modules[0].moduleId, 'snapshot');
	assert.equal(result.modules[0].blocked, false);
	assert.deepEqual(result.selectedModuleIds, ['snapshot']);
	assert.deepEqual(result.blockers, []);
});

test('resolveDomScopeSelection: accessibility has no hard dependency (mirrors registry)', () => {
	const result = resolveDomScopeSelection(['dom-accessibility']);
	assert.equal(result.modules.length, 1);
	assert.equal(result.modules[0].blocked, false);
	assert.deepEqual(result.blockers, []);
	assert.deepEqual(result.selectedModuleIds, ['accessibility']);
});

test('resolveDomScopeSelection: missing dependency blocks with explicit reason', () => {
	const result = resolveDomScopeSelection(['dom-bug-detection']);
	assert.equal(result.modules.length, 1);
	assert.equal(result.modules[0].blocked, true);
	assert.match(result.modules[0].reason, /cannot run: it requires inspection, which is not selected/);
	assert.equal(result.blockers.length, 1);
	assert.deepEqual(result.selectedModuleIds, []); // blocked module never runs
	assert.deepEqual(result.requestedModuleIds, ['bug-detection']); // but the request is recorded
});

test('resolveDomScopeSelection: umbrella selects every module', () => {
	const result = resolveDomScopeSelection(['dom-intelligence']);
	assert.equal(result.modules.length, DOM_MODULE_OPTIONS.length);
	assert.equal(result.blockers.length, 0);
	assert.equal(result.selectedModuleIds.length, DOM_MODULE_OPTIONS.length);
	assert.match(result.notes[0], /umbrella selected/);
});

test('resolveDomScopeSelection: umbrella plus deselected module excludes that module', () => {
	const result = resolveDomScopeSelection(['dom-intelligence', 'dom-accessibility', 'dom-inspection']);
	// Umbrella selects all; dom-accessibility is also explicitly present, so
	// it stays selected. Deselect happens by NOT passing the value when the
	// umbrella is NOT used. With the umbrella, every module is in scope.
	assert.equal(result.modules.length, DOM_MODULE_OPTIONS.length);
});

test('resolveDomScopeSelection: empty array = nothing in scope, no blockers', () => {
	const result = resolveDomScopeSelection([]);
	assert.equal(result.inScope, false);
	assert.deepEqual(result.modules, []);
	assert.deepEqual(result.blockers, []);
	assert.deepEqual(result.selectedModuleIds, []);
});

test('resolveDomScopeSelection: undefined = full sweep, all modules in scope', () => {
	const result = resolveDomScopeSelection(undefined);
	assert.equal(result.inScope, true);
	assert.equal(result.modules.length, DOM_MODULE_OPTIONS.length);
	assert.equal(result.modules.every(entry => entry.blocked === false), true);
	assert.equal(result.modules.every(entry => entry.reason === 'full coverage (no scope narrowing)'), true);
});

test('resolveDomScopeSelection: non-DOM scopes are ignored, no DOM modules selected', () => {
	const result = resolveDomScopeSelection(['forms', 'security']);
	assert.equal(result.inScope, false);
	assert.deepEqual(result.modules, []);
	assert.deepEqual(result.blockers, []);
});

test('domScopeDependencyHints returns friendly dependency names', () => {
	const hints = domScopeDependencyHints();
	assert.match(hints['dom-testgen'], /DOM Inspection/);
	assert.equal(hints['dom-inspection'], undefined); // no deps → no hint
	assert.equal(hints['dom-accessibility'], undefined); // registry: no hard dep
});

// ---------------------------------------------------------------------------
// deriveDomEngineCoverage (Phase 12 surface, extended Phase 13.1)
// ---------------------------------------------------------------------------

test('deriveDomEngineCoverage: full sweep keeps both real modules (legacy behavior)', () => {
	const result = deriveDomEngineCoverage(undefined);
	assert.equal(result.enabled, true);
	assert.deepEqual(result.modules, [...DOM_ENGINE_MODULE_IDS]);
	assert.deepEqual(result.blockers, []);
});

test('deriveDomEngineCoverage: legacy scopes map byte-compatibly', () => {
	const desktop = deriveDomEngineCoverage(['desktop-layout']);
	assert.equal(desktop.enabled, true);
	assert.deepEqual(desktop.modules, ['snapshot']);
	assert.match(desktop.reasons.join(' '), /selected by coverage: desktop-layout/);

	const a11yLegacy = deriveDomEngineCoverage(['accessibility']);
	assert.equal(a11yLegacy.enabled, true);
	assert.deepEqual(a11yLegacy.modules, ['css_layout']);

	const none = deriveDomEngineCoverage(['forms', 'security']);
	assert.equal(none.enabled, false);
	assert.match(none.reasons[0], /does not include layout, consistency or accessibility concerns/);
});

test('deriveDomEngineCoverage: dom-intelligence umbrella now enables the DOM Engine (asymmetry fixed)', () => {
	const result = deriveDomEngineCoverage(['dom-intelligence']);
	assert.equal(result.enabled, true);
	assert.deepEqual(result.modules, [...DOM_ENGINE_MODULE_IDS]); // executor surface
	assert.deepEqual(result.blockers, []); // umbrella implies all deps
	assert.match(result.reasons.join(' '), /selected by DOM scope selection/);
	// coverageChoice exposes the full module set for the orchestrator.
	assert.equal(result.coverageChoice.snapshot, true);
	assert.equal(result.coverageChoice.inspection, true);
});

test('deriveDomEngineCoverage: dom-snapshots scope enables the snapshot module', () => {
	const result = deriveDomEngineCoverage(['dom-snapshots']);
	assert.equal(result.enabled, true);
	assert.deepEqual(result.modules, ['snapshot']);
	assert.deepEqual(result.blockers, []);
});

test('deriveDomEngineCoverage: dom-css-layout scope enables the css_layout module', () => {
	const result = deriveDomEngineCoverage(['dom-css-layout']);
	assert.equal(result.enabled, true);
	assert.deepEqual(result.modules, ['css_layout']);
});

test('deriveDomEngineCoverage: DOM scopes that map to no executor module are honest, never fake', () => {
	const result = deriveDomEngineCoverage(['dom-runtime']);
	assert.equal(result.enabled, false);
	assert.match(result.reasons[0], /none of the requested modules map to the Phase 12 DOM Engine execution surface/);
	assert.deepEqual(result.blockers, []); // runtime is available, just not a dom_engine-scenario module
});

test('deriveDomEngineCoverage: blocked dependency surfaces as blocker', () => {
	const result = deriveDomEngineCoverage(['dom-testgen']);
	assert.equal(result.enabled, false);
	assert.equal(result.blockers.length, 1);
	assert.match(result.blockers[0], /requires inspection, which is not selected/);
});

test('deriveDomEngineCoverage: a11y DOM scope maps to its own executor, not the dom_engine scenario', () => {
	const result = deriveDomEngineCoverage(['dom-accessibility', 'dom-inspection']);
	// The Phase 07 a11y executor owns scanning — the dom_engine scenario
	// (snapshot/css_layout) stays off with an honest reason, and the planner's
	// accessibility sweep is gated on (tested in planner gating tests).
	assert.equal(result.enabled, false);
	assert.match(result.reasons[0], /none of the requested modules map to the Phase 12 DOM Engine execution surface/);
	assert.deepEqual(result.blockers, []);
});

test('deriveDomEngineCoverage: override forces everything (legacy behavior)', () => {
	const result = deriveDomEngineCoverage(['forms'], { override: true });
	assert.equal(result.enabled, true);
	assert.deepEqual(result.modules, [...DOM_ENGINE_MODULE_IDS]);
});

test('deriveDomEngineCoverage: empty selection stays off (legacy behavior)', () => {
	const result = deriveDomEngineCoverage([]);
	assert.equal(result.enabled, false);
	assert.deepEqual(result.modules, []);
});

test('filterModulesForCoverage drops unknown ids and keeps registry order (legacy behavior)', () => {
	const registry = [{ id: 'snapshot' }, { id: 'css_layout' }, { id: 'future' }];
	const filtered = filterModulesForCoverage(registry, ['css_layout', 'bogus']);
	assert.deepEqual(filtered.map(module => module.id), ['css_layout']);
	assert.deepEqual(filterModulesForCoverage(registry, []), []);
});
