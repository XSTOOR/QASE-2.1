/**
 * UIC-06 (#24548) — interactive state consistency unit tests (pure functions).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	INTERACTIVE_STATES,
	DATA_STATES,
	STATE_PROPERTIES,
	STATE_HOOKS,
	STATE_ELEMENT_CAP,
	COMPONENT_STATE_SCRIPT,
	compareStateCoverage,
	compareStateProperties
} from './states.js';
import { compareProperty } from './comparison.js';

test('exports: state vocabulary, hooks, bounded caps (#24548)', () => {
	assert.deepEqual(INTERACTIVE_STATES, ['default', 'hover', 'focus', 'active', 'disabled']);
	assert.ok(DATA_STATES.includes('loading'));
	assert.ok(STATE_PROPERTIES.includes('background-color'));
	assert.ok(STATE_HOOKS.hover.classes.includes('hover'));
	assert.equal(STATE_HOOKS.disabled.attribute.name, 'aria-disabled');
	assert.ok(STATE_ELEMENT_CAP > 0 && STATE_ELEMENT_CAP <= 300);
});

test('compareStateCoverage: both styled consistently → no coverage diff (#24548)', () => {
	const b = { ok: true, url: 'https://a.test', stateStyleCoverage: { default: 'captured', hover: 'styled', focus: 'none' } };
	const c = { ok: true, url: 'https://b.test', stateStyleCoverage: { default: 'captured', hover: 'styled', focus: 'none' } };
	const { stateDiffs, consistent, summary } = compareStateCoverage(b, c);
	assert.equal(stateDiffs.length, 0);
	assert.equal(consistent, true);
	assert.equal(summary.statesCompared, 2);
	assert.equal(summary.statesStyled, 1);
	assert.equal(summary.statesUnstyled, 1);
});

test('compareStateCoverage: hover styled on one page only → medium state-coverage diff (#24548)', () => {
	const b = { ok: true, url: 'https://a.test', stateStyleCoverage: { hover: 'styled' } };
	const c = { ok: true, url: 'https://b.test', stateStyleCoverage: { hover: 'none' } };
	const { stateDiffs, consistent } = compareStateCoverage(b, c);
	assert.equal(consistent, false);
	assert.equal(stateDiffs.length, 1);
	assert.equal(stateDiffs[0].kind, 'state-coverage');
	assert.equal(stateDiffs[0].state, 'hover');
	assert.equal(stateDiffs[0].severity, 'medium');
	assert.match(stateDiffs[0].message, /styled on one page but not the other/);
	assert.equal(stateDiffs[0].baseline.page, 'https://a.test');
	assert.equal(stateDiffs[0].candidate.page, 'https://b.test');
});

test('compareStateCoverage: both pseudo-only → informational, never a defect (#24548)', () => {
	const b = { ok: true, url: 'https://a.test', stateStyleCoverage: { hover: 'pseudo-only' } };
	const c = { ok: true, url: 'https://b.test', stateStyleCoverage: { hover: 'pseudo-only' } };
	const { stateDiffs, consistent } = compareStateCoverage(b, c);
	assert.equal(consistent, true, 'equally unmeasured is consistent');
	assert.equal(stateDiffs.length, 0);
});

test('compareStateCoverage: styled vs pseudo-only → informational unmeasured note, not a defect (#24548)', () => {
	const b = { ok: true, url: 'https://a.test', stateStyleCoverage: { hover: 'styled' } };
	const c = { ok: true, url: 'https://b.test', stateStyleCoverage: { hover: 'pseudo-only' } };
	const { stateDiffs, consistent } = compareStateCoverage(b, c);
	assert.equal(stateDiffs.length, 1);
	assert.equal(stateDiffs[0].kind, 'state-unmeasured');
	assert.equal(stateDiffs[0].severity, 'informational');
	assert.equal(consistent, true, 'unmeasured is not a defect');
});

test('compareStateCoverage: both unstyled → consistent, no diff (#24548)', () => {
	const b = { ok: true, url: 'https://a.test', stateStyleCoverage: { focus: 'none', active: 'no-hook' } };
	const c = { ok: true, url: 'https://b.test', stateStyleCoverage: { focus: 'no-hook', active: 'none' } };
	const { stateDiffs, consistent } = compareStateCoverage(b, c);
	assert.equal(stateDiffs.length, 0);
	assert.equal(consistent, true);
});

test('compareStateCoverage: missing state on one side is compared honestly (#24548)', () => {
	const b = { ok: true, url: 'https://a.test', stateStyleCoverage: { hover: 'styled', focus: 'styled' } };
	const c = { ok: true, url: 'https://b.test', stateStyleCoverage: { hover: 'none' } };
	const { stateDiffs } = compareStateCoverage(b, c);
	const states = stateDiffs.map(d => d.state);
	assert.ok(states.includes('hover'), 'hover diff reported');
	assert.ok(states.includes('focus'), 'focus missing on candidate → treated as no-hook → diff');
});

test('compareStateCoverage: failed collection never fabricates diffs (#24548)', () => {
	const b = { ok: false, error: 'x' };
	const c = { ok: true, url: 'https://b.test', stateStyleCoverage: { hover: 'styled' } };
	const { stateDiffs, consistent, summary } = compareStateCoverage(b, c);
	assert.equal(stateDiffs.length, 0);
	assert.equal(consistent, true);
	assert.equal(summary.skipped, 'one collection failed');
});

test('compareStateProperties: real property diffs via compareProperty, tolerance-aware (#24548)', () => {
	const baseline = { style: { 'background-color': 'rgb(0, 120, 212)', 'font-size': '14px', 'border-radius': '6px' } };
	const candidate = { style: { 'background-color': 'rgb(220, 20, 60)', 'font-size': '14px', 'border-radius': '20px' } };
	const diffs = compareStateProperties(baseline, candidate, compareProperty);
	const properties = diffs.map(d => d.property);
	assert.ok(properties.includes('background-color'), 'color diff reported');
	assert.ok(properties.includes('border-radius'), 'radius diff reported');
	assert.ok(!properties.includes('font-size'), 'equal font-size not reported');
	assert.equal(diffs[0].severity, 'low');
});

test('compareStateProperties: degenerate inputs → empty, never throws (#24548)', () => {
	assert.deepEqual(compareStateProperties(null, null, compareProperty), []);
	assert.deepEqual(compareStateProperties({}, {}, compareProperty), []);
	assert.deepEqual(compareStateProperties({ style: {} }, { style: {} }, compareProperty), []);
});

test('component state script: non-destructive contract markers (#24548)', () => {
	// Read the script source and assert the safety contract by construction.
	assert.ok(COMPONENT_STATE_SCRIPT.includes('data-qase-state-probe'), 'clone probe is marked');
	assert.ok(!COMPONENT_STATE_SCRIPT.includes('document.querySelector'), 'script is path-scoped, not selector-scoped');
	// dispatchEvent / click are never used — state is applied via class/attribute.
	assert.ok(!/dispatchEvent|\.click\(|MouseEvent|KeyboardEvent/.test(COMPONENT_STATE_SCRIPT), 'no events dispatched');
	assert.ok(COMPONENT_STATE_SCRIPT.includes('cloneNode'), 'clone mode');
});
