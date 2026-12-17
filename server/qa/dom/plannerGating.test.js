/**
 * Phase 12 T2 — planner opt-in gating for the dom_engine unit.
 * DEFAULT OFF: without the opt-in the planner never creates a dom_engine
 * scenario (byte-identical plans to pre-Phase-12); with it, one multi-page
 * scenario over the core pages, same shape as accessibility.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scenariosFromGraph } from '../planner.js';
import { createAppGraph } from '../appGraph.js';

function modelFor(pages) {
	const graph = { start: 'https://x/', pages, views: [] };
	return createAppGraph(graph);
}

const pages = {
	'https://x/': { title: 'Home', features: { links: 5 } },
	'https://x/a': { title: 'A', features: { forms: 1 } },
	'https://x/b': { title: 'B', features: { tables: 1 } }
};
const base = { start: 'https://x/', signedIn: false, signedInUrl: null };

test('planner: dom_engine scenario only exists when opted in (default off)', () => {
	const model = modelFor(pages);
	const off = scenariosFromGraph({ ...base, graph: model, options: { secondaryPages: 3 } });
	assert.equal(off.filter(s => s.unit === 'dom_engine').length, 0, 'no opt-in → no dom_engine scenario');
	const on = scenariosFromGraph({ ...base, graph: model, options: { secondaryPages: 3, domEngine: true } });
	const dom = on.filter(s => s.unit === 'dom_engine');
	assert.equal(dom.length, 1, 'one dom_engine scenario when opted in');
	assert.equal(dom[0].targets.length, 3, 'same core pages as keyboard/accessibility (top 3)');
	assert.ok(dom[0].priority > 0 && dom[0].priority <= 5, `modest priority: ${dom[0].priority}`);
	assert.equal(dom[0].unit, 'dom_engine');
});
