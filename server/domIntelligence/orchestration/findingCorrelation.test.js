/**
 * Prompt A O4 (#23624): orchestrated correlation stage tests (ORCH-019).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { runOrchestratedCorrelation } from './findingCorrelation.js';

function makeFinding(overrides = {}) {
	return {
		id: `f-${Math.random().toString(36).slice(2, 8)}`,
		title: 'Login button does not respond',
		severity: 'high',
		category: 'functional',
		selector: '#login',
		url: 'https://app.test/login',
		ts: Date.now(),
		...overrides,
	};
}

test('O4: interaction failure + runtime error + network failure on same element correlate (confirmed)', () => {
	const phaseOutputs = [
		{ source: 'functional', findings: [makeFinding({ detector: 'functional', category: 'functional' })] },
		{ source: 'runtime', findings: [makeFinding({ detector: 'console', category: 'console', title: "TypeError on '#login' click" })] },
		{ source: 'network', findings: [makeFinding({ detector: 'network', category: 'network', title: 'POST /api/login failed 500' })] },
	];
	const result = runOrchestratedCorrelation({ phaseOutputs });
	assert.equal(result.summary.crossModule, true);
	// 3 candidates → 1 merged result: 2 member relationships merged (confirmed)
	assert.equal(result.layers[0].confirmed, 2, 'merged-group members = confirmed correlations');
	assert.equal(result.layers[0].originalPreserved, 3);
});

test('O4: original findings preserved — count identical, only additive groups', () => {
	const findings = [
		makeFinding({ detector: 'functional' }),
		makeFinding({ detector: 'console' }),
		makeFinding({ detector: 'network' }),
	];
	const before = findings.length;
	const result = runOrchestratedCorrelation({
		phaseOutputs: [
			{ source: 'functional', findings: [findings[0]] },
			{ source: 'runtime', findings: [findings[1]] },
			{ source: 'network', findings: [findings[2]] },
		],
	});
	// layer reports preserved = candidates collected (never dropped)
	assert.equal(result.layers[0].originalPreserved, before);
	assert.equal(result.summary.confirmedRelationships, 2, '3 members → 1 merged result = 2 confirmed relationships');
});

test('O4: single-module run produces no cross-module correlation', () => {
	const result = runOrchestratedCorrelation({
		phaseOutputs: [{ source: 'layout', findings: [makeFinding({ detector: 'layout' })] }],
	});
	assert.equal(result.summary.crossModule, false);
	assert.match(result.summary.discussion, /Single module source/);
	assert.equal(result.layers[0].confirmed, 0);
});

test('O4: engine layer correlates findings with signals (possible, not confirmed)', () => {
	const finding = makeFinding({ id: 'f-1', selector: '#login', url: 'https://app.test/login', ts: Date.now() });
	const signals = [
		{ id: 'n-1', type: 'network', method: 'POST', url: 'https://app.test/login', status: 500, ts: Date.now() },
		{ id: 'c-1', type: 'console', url: 'https://app.test/login', text: 'TypeError in login handler', ts: Date.now() },
	];
	const result = runOrchestratedCorrelation({ engineFindings: [finding], signals });
	assert.equal(result.layers[1].possible, 1);
	assert.equal(result.layers[1].confirmed, 0, 'root-cause hints are possible, never confirmed');
	assert.equal(result.layers[1].ran, true);
});

test('O4: engine layer is a no-op without signals (honest)', () => {
	const result = runOrchestratedCorrelation({ engineFindings: [makeFinding()], signals: [] });
	assert.equal(result.layers[1].ran, false);
	assert.equal(result.layers[1].possible, 0);
});

test('O4: workflow layer groups verified-anchor symptoms (confirmed) and preserves originals', () => {
	const anchor = makeFinding({
		id: 'anchor-1',
		category: 'functional',
		reproSteps: ['go to /login', 'enter credentials', 'submit'],
		title: 'Login flow: submit button unresponsive',
		// verified functional defect — the layer's anchor requirement
		reviewRouting: { verification: { outcome: 'verified_defect' } },
	});
	const symptoms = [
		makeFinding({ id: 'sym-1', category: 'console', title: "TypeError in login handler ('#login')", selector: '#login' }),
		makeFinding({ id: 'sym-2', category: 'network', title: 'POST /api/login 500', selector: '#login' }),
	];
	const result = runOrchestratedCorrelation({ sessionFindings: [anchor, ...symptoms], options: { runId: 'r1' } });
	assert.equal(result.layers[2].confirmed, 1, 'one workflow record anchored on the verified defect');
	// additive: original findings still individually present
	assert.equal(result.layers[2].originalPreserved, 3);
});

test('O4: all layers honest with empty input', () => {
	const result = runOrchestratedCorrelation({});
	for (const layer of result.layers) {
		assert.equal(layer.ran, false);
		assert.equal(layer.confirmed, 0);
		assert.equal(layer.possible, 0);
	}
	assert.equal(result.summary.confirmedRelationships, 0);
	assert.equal(result.summary.possibleCorrelations, 0);
});
