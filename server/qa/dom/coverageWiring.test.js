/**
 * Phase 12 T5 — end-to-end wiring test (unit level): scopeSelection →
 * deriveDomEngineCoverage → planner options → dom_engine scenario, plus
 * the executor's module filtering from the SAME derived coverage.
 * This mirrors exactly what engine.js:186 does — one derivation, one
 * planner gate, one module filter.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deriveDomEngineCoverage } from './coverage.js';
import { domModulesFor } from './modules.js';
import { scenariosFromGraph } from '../planner.js';
import { createAppGraph } from '../appGraph.js';

const pages = {
	'https://x/': { title: 'Home', features: { links: 5 } },
	'https://x/a': { title: 'A', features: { forms: 1 } },
	'https://x/b': { title: 'B', features: { tables: 1 } }
};
const graphOf = () => createAppGraph({ start: 'https://x/', pages, views: [] });
const planWith = (options) => scenariosFromGraph({ start: 'https://x/', graph: graphOf(), signedIn: false, signedInUrl: null, options: { secondaryPages: 3, ...options } });

// The EXACT engine.js wiring (engine.js:183-187 + executorContext):
const engineWiring = session => {
	const domCoverage = deriveDomEngineCoverage(session.scopeSelection, { override: session.domEngine === true });
	return { options: { domEngine: domCoverage.enabled }, domCoverage: { moduleIds: domCoverage.modules }, reasons: domCoverage.reasons };
};

test('wiring: focused forms+security run → no dom_engine scenario (default off preserved)', () => {
	const { options } = engineWiring({ scopeSelection: ['forms', 'security'] });
	const scenarios = planWith(options);
	assert.equal(scenarios.filter(s => s.unit === 'dom_engine').length, 0, 'no DOM scenario for a non-layout focused run');
});

test('wiring: full sweep → dom_engine scenario, both modules resolve', () => {
	const { options, domCoverage } = engineWiring({ scopeSelection: undefined });
	const scenarios = planWith(options);
	const dom = scenarios.filter(s => s.unit === 'dom_engine');
	assert.equal(dom.length, 1);
	const modules = domModulesFor(domCoverage);
	assert.equal(modules.length, 2);
	assert.deepEqual(modules.map(m => m.id).sort(), ['css_layout', 'snapshot']);
});

test('wiring: accessibility-only run → scenario with css_layout ONLY (snapshot filtered out)', () => {
	const { options, domCoverage } = engineWiring({ scopeSelection: ['accessibility'] });
	const scenarios = planWith(options);
	assert.equal(scenarios.filter(s => s.unit === 'dom_engine').length, 1, 'the scenario is planned — the a11y scope enables the DOM Engine');
	const modules = domModulesFor(domCoverage);
	assert.equal(modules.length, 1);
	assert.equal(modules[0].id, 'css_layout');
});

test('wiring: legacy session (no scopeSelection field at all) behaves like full sweep', () => {
	const { options, domCoverage } = engineWiring({});
	assert.equal(options.domEngine, true);
	assert.equal(domModulesFor(domCoverage).length, 2);
});

test('wiring: session.domEngine override beats a non-matching scope', () => {
	const { options, domCoverage } = engineWiring({ scopeSelection: ['forms'], domEngine: true });
	assert.equal(options.domEngine, true);
	assert.equal(domModulesFor(domCoverage).length, 2);
	const scenarios = planWith(options);
	assert.equal(scenarios.filter(s => s.unit === 'dom_engine').length, 1);
});
