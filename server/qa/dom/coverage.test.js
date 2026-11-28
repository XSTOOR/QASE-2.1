/**
 * Phase 12 T5 — DOM Engine coverage derivation tests.
 * scopeSelection → module set mapping, honest reasons, override, and the
 * registry filter (moduleIds → descriptors, unknown ids dropped).
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deriveDomEngineCoverage, filterModulesForCoverage, DOM_ENGINE_MODULE_IDS } from './coverage.js';
import { AVAILABLE_DOM_MODULES, domModulesFor } from './modules.js';

test('full sweep (undefined scopeSelection) → enabled, both modules', () => {
	const result = deriveDomEngineCoverage(undefined);
	assert.equal(result.enabled, true);
	assert.deepEqual(result.modules.sort(), ['css_layout', 'snapshot']);
	assert.ok(result.reasons.length >= 1);
	assert.match(result.reasons[0], /Full coverage/);
});

test('empty selection → disabled with honest reason', () => {
	const result = deriveDomEngineCoverage([]);
	assert.equal(result.enabled, false);
	assert.deepEqual(result.modules, []);
	assert.match(result.reasons[0], /stayed off/);
});

test('focused non-layout run (forms, security) → disabled, honest reason naming the values', () => {
	const result = deriveDomEngineCoverage(['forms', 'security']);
	assert.equal(result.enabled, false);
	assert.match(result.reasons[0], /forms, security/);
	assert.match(result.reasons[0], /stayed off/);
});

test('ui-consistency → both modules with per-module reasons', () => {
	const result = deriveDomEngineCoverage(['ui-consistency']);
	assert.equal(result.enabled, true);
	assert.deepEqual(result.modules.sort(), ['css_layout', 'snapshot']);
	assert.ok(result.reasons.some(r => /'snapshot' selected by coverage: ui-consistency/.test(r)));
	assert.ok(result.reasons.some(r => /'css_layout' selected by coverage: ui-consistency/.test(r)));
});

test('accessibility only → css_layout only; snapshot exclusion is stated', () => {
	const result = deriveDomEngineCoverage(['accessibility']);
	assert.equal(result.enabled, true);
	assert.deepEqual(result.modules, ['css_layout']);
	assert.ok(result.reasons.some(r => /'css_layout' selected by coverage: accessibility/.test(r)));
	assert.ok(result.reasons.some(r => /'snapshot' excluded: none of desktop-layout, mobile-layout, ui-consistency selected/.test(r)));
});

test('desktop-layout only → snapshot only; css_layout exclusion stated', () => {
	const result = deriveDomEngineCoverage(['desktop-layout']);
	assert.equal(result.enabled, true);
	assert.deepEqual(result.modules, ['snapshot']);
	assert.ok(result.reasons.some(r => /'css_layout' excluded: none of ui-consistency, accessibility selected/.test(r)));
});

test('override (session.domEngine === true) forces everything on regardless of scope', () => {
	const result = deriveDomEngineCoverage(['forms'], { override: true });
	assert.equal(result.enabled, true);
	assert.deepEqual(result.modules.sort(), ['css_layout', 'snapshot']);
	assert.match(result.reasons[0], /override/);
});

test('invalid scope values cannot enable anything unknown (whitelist upstream)', () => {
	// normalizeQaScopeSelection drops unknown values upstream; the
	// derivation itself treats unknown values as non-matching.
	const result = deriveDomEngineCoverage(['bogus-value']);
	assert.equal(result.enabled, false);
});

test('filterModulesForCoverage: ids resolve to registry descriptors; unknown ids dropped', () => {
	const filtered = filterModulesForCoverage(AVAILABLE_DOM_MODULES, ['css_layout', 'not-a-module']);
	assert.equal(filtered.length, 1);
	assert.equal(filtered[0].id, 'css_layout');
	assert.deepEqual(filterModulesForCoverage(AVAILABLE_DOM_MODULES, []), []);
});

test('domModulesFor resolves { moduleIds } against the registry (the T5 wiring shape)', () => {
	const modules = domModulesFor({ moduleIds: ['snapshot'] });
	assert.equal(modules.length, 1);
	assert.equal(modules[0].id, 'snapshot');
	// Registry order preserved regardless of input order.
	assert.equal(domModulesFor({ moduleIds: ['css_layout', 'snapshot'] }).map(m => m.id).join(','), 'snapshot,css_layout');
	// The full list matches the registry.
	assert.equal(domModulesFor({ moduleIds: DOM_ENGINE_MODULE_IDS }).length, AVAILABLE_DOM_MODULES.length);
});

test('domModulesFor test seam ({ modules }) still passes through untouched', () => {
	const injected = [{ id: 'x', requires: [], run: async () => ({ status: 'completed' }) }];
	assert.equal(domModulesFor({ modules: injected })[0], injected[0]);
});

test('domModulesFor with no coverage object returns the full registry (T2/T3 back-compat)', () => {
	assert.equal(domModulesFor().length, AVAILABLE_DOM_MODULES.length);
	assert.equal(domModulesFor({}).length, AVAILABLE_DOM_MODULES.length);
});
