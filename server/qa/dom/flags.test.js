/**
 * Phase 12 T7 — DOM flags registry tests: defaults, valid values, invalid
 * fallbacks with warnings, module subset narrowing.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveDomFlags, applyModuleSubset, DOM_FLAGS_REGISTRY } from './flags.js';

test('registry: every knob declares name, type, default', () => {
	for (const knob of DOM_FLAGS_REGISTRY) {
		assert.ok(knob.name.startsWith('QASE_DOM_'), knob.name);
		assert.ok(['integer', 'boolean', 'csv'].includes(knob.type), knob.name);
		assert.ok('default' in knob, knob.name);
	}
});

test('resolveDomFlags: empty env yields documented defaults, no warnings', () => {
	const { flags, warnings } = resolveDomFlags({});
	assert.deepEqual(warnings, []);
	assert.equal(flags.enabled, true);
	assert.equal(flags.timeoutMs, 30_000);
	assert.equal(flags.maxEvents, 120);
	assert.equal(flags.maxArtifacts, 20);
	assert.equal(flags.moduleIds, null, 'null = coverage-derived set');
});

test('resolveDomFlags: valid values parse', () => {
	const { flags, warnings } = resolveDomFlags({
		QASE_DOM_ENABLED: 'false',
		QASE_DOM_TIMEOUT_MS: '45000',
		QASE_DOM_MAX_EVENTS: '300',
		QASE_DOM_MAX_ARTIFACTS: '5',
		QASE_DOM_MODULE_IDS: 'snapshot'
	});
	assert.deepEqual(warnings, []);
	assert.equal(flags.enabled, false);
	assert.equal(flags.timeoutMs, 45_000);
	assert.equal(flags.maxEvents, 300);
	assert.equal(flags.maxArtifacts, 5);
	assert.deepEqual(flags.moduleIds, ['snapshot']);
});

test('resolveDomFlags: invalid values fall back with named warnings, never crash', () => {
	const { flags, warnings } = resolveDomFlags({
		QASE_DOM_ENABLED: 'yes',
		QASE_DOM_TIMEOUT_MS: 'notanumber',
		QASE_DOM_MAX_EVENTS: '0',
		QASE_DOM_MAX_ARTIFACTS: '999999',
		QASE_DOM_MODULE_IDS: 'nope,also-nope'
	});
	assert.equal(flags.enabled, true, 'boolean default');
	assert.equal(flags.timeoutMs, 30_000, 'integer default');
	assert.equal(flags.maxEvents, 120, 'integer default');
	assert.equal(flags.maxArtifacts, 20, 'integer default');
	assert.equal(flags.moduleIds, null, 'unknown ids → coverage-derived set');
	assert.ok(warnings.some(w => w.includes('QASE_DOM_ENABLED="yes"') && w.includes('default true')), warnings.join(' | '));
	assert.ok(warnings.some(w => w.includes('QASE_DOM_TIMEOUT_MS="notanumber"')), warnings.join(' | '));
	assert.ok(warnings.some(w => w.includes('QASE_DOM_MAX_EVENTS="0"')), warnings.join(' | '));
	assert.ok(warnings.some(w => w.includes('QASE_DOM_MAX_ARTIFACTS="999999"')), warnings.join(' | '));
	assert.ok(warnings.some(w => /unknown module "nope"/.test(w)), warnings.join(' | '));
	assert.ok(warnings.some(w => /matched no known module/.test(w)), warnings.join(' | '));
});

test('resolveDomFlags: out-of-range integers clamp to default with warning', () => {
	const { flags, warnings } = resolveDomFlags({ QASE_DOM_TIMEOUT_MS: '500' });
	assert.equal(flags.timeoutMs, 30_000);
	assert.ok(warnings.some(w => w.includes('QASE_DOM_TIMEOUT_MS="500"')), warnings.join(' | '));
});

test('applyModuleSubset: null flags pass the coverage set through', () => {
	const { moduleIds, warnings } = applyModuleSubset(['snapshot', 'css_layout'], { moduleIds: null });
	assert.deepEqual(moduleIds, ['snapshot', 'css_layout']);
	assert.deepEqual(warnings, []);
});

test('applyModuleSubset: subset narrows with a warning naming what will not run', () => {
	const { moduleIds, warnings } = applyModuleSubset(['snapshot', 'css_layout'], { moduleIds: ['snapshot'] });
	assert.deepEqual(moduleIds, ['snapshot']);
	assert.ok(warnings.some(w => /css_layout will not run/.test(w)), warnings.join(' | '));
});

test('applyModuleSubset: exclusion of everything warns about the empty run', () => {
	const { moduleIds, warnings } = applyModuleSubset(['snapshot'], { moduleIds: ['css_layout'] });
	assert.deepEqual(moduleIds, []);
	assert.ok(warnings.some(w => /run empty \(skipped\)/.test(w)), warnings.join(' | '));
});
