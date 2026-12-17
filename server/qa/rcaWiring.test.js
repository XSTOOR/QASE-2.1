/**
 * #24596 — Phase 5 · engine wiring tests: the rca_checks unit is planned and
 * executed ONLY when QASE_QA_RCA_ENABLED=true, and the RCA records reach
 * publicQaState with checkId traceability. Default runs stay unaffected.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { engineOptions } from './engine.js';
import { scenariosFromGraph } from './planner.js';
import { createAppGraph } from './appGraph.js';

function graphLike() {
	const model = createAppGraph(undefined);
	model.addPage('http://x/', { status: 200, title: 'Home', features: { menus: 1, forms: 1, nav: 2 }, audited: true, login: false, auth: 'public' });
	model.addPage('http://x/navlab', { status: 200, title: 'NavLab', features: { nav: 1 }, audited: true, login: false, auth: 'public' });
	return model;
}

test('rcaEnabled defaults to false and only env "true" turns it on', () => {
	assert.equal(engineOptions({}).rcaEnabled, false);
	assert.equal(engineOptions({ QASE_QA_RCA_ENABLED: 'true' }).rcaEnabled, true);
	assert.equal(engineOptions({ QASE_QA_RCA_ENABLED: '1' }).rcaEnabled, false);
	assert.equal(engineOptions({ QASE_QA_RCA_ENABLED: 'TRUE' }).rcaEnabled, false);
});

test('planner adds rca_checks ONLY when rcaEnabled — default runs unchanged', () => {
	const off = scenariosFromGraph({ graph: graphLike(), start: 'http://x/', signedIn: false, options: { ...engineOptions({}), rcaEnabled: false } });
	assert.equal(off.some(s => s.unit === 'rca_checks'), false, 'no rca_checks in a default run');
	assert.ok(off.some(s => s.unit === 'navigation_checks'), 'navigation unit unaffected');
	assert.ok(off.some(s => s.unit === 'scrolling_checks'), 'scrolling unit unaffected');

	const on = scenariosFromGraph({ graph: graphLike(), start: 'http://x/', signedIn: false, options: { ...engineOptions({}), rcaEnabled: true } });
	const rca = on.find(s => s.unit === 'rca_checks');
	assert.ok(rca, 'rca_checks planned when enabled');
	assert.deepEqual(rca.targets, ['http://x/'], 'runs on the ranked key page');
});

test('publicQaState exposes rcaRecords additively (absent when no RCA ran)', async () => {
	const { publicQaState, ENGINE_VERSION } = await import('./engine.js');
	const session = { id: 'rca-wiring-test' };
	const absent = publicQaState({ id: 'rca-wiring-test', hybrid: { version: ENGINE_VERSION, coverage: {}, plan: { scenarios: [], revisions: [] } } });
	assert.equal(absent.rcaRecords, undefined, 'no rcaRecords key when nothing ran');
	const present = publicQaState({ id: 'rca-wiring-test', hybrid: { version: ENGINE_VERSION, coverage: {}, plan: { scenarios: [], revisions: [] }, rcaRecords: [{ rcaId: 'RCA-1', checkId: 'NAV-001', retestResult: 'not_retested' }] } });
	assert.equal(present.rcaRecords.length, 1);
	assert.equal(present.rcaRecords[0].checkId, 'NAV-001');
	void session;
});
