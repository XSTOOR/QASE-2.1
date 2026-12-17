/**
 * PROMPT A O6 (#24975) tests — orchestrated finding correlation (§11).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEdgeCorrelation, EDGE_CORRELATION_VERSION } from './edgeCorrelation.js';

const t = (n) => new Date(`2026-12-16T10:${String(10 + n).padStart(2, '0')}:00Z`).getTime();

function fixtureFindings() {
	return [
		{
			// CSS + visual defect on the same element, two modules, shared screenshot artifact.
			id: 'f-css-1', detector: 'css', category: 'layout', severity: 'medium',
			title: 'Button overlaps nav on narrow viewport', selector: 'button#checkout',
			artifactId: 'ART-1111', capturedAt: t(0), evidence: 'overlay 12px', url: 'https://x.io/checkout',
		},
		{
			id: 'f-vis-1', detector: 'visual', category: 'visual', severity: 'medium',
			title: 'Button visually clipped', selector: 'button#checkout',
			artifactId: 'ART-1111', capturedAt: t(1), url: 'https://x.io/checkout',
		},
	];
}

test('EDGE-CORR-001 CSS + visual defect on the same element with shared evidence → DIRECT group', () => {
	const corr = createEdgeCorrelation();
	const result = corr.correlate({
		executionId: 'edge-orch-x1', runId: 'run-1',
		moduleOutputs: { 'EDGE-05': { findings: [fixtureFindings()[0]] }, 'EDGE-02': { findings: [fixtureFindings()[1]] } },
	});
	assert.equal(result.version, EDGE_CORRELATION_VERSION);
	assert.equal(result.direct, 1, `one direct group (${result.direct})`);
	assert.equal(result.groups[0].class, 'direct');
	assert.equal(result.groups[0].linkStrength, 'selector');
	assert.ok(result.groups[0].sharedEvidenceRefs.includes('ART-1111'), 'shared artifact id in the group');
	assert.deepEqual(result.groups[0].originModules.sort(), ['EDGE-02', 'EDGE-05']);
	assert.match(result.groups[0].claim, /direct correlation/);
	// Original findings preserved — every member id remains addressable.
	assert.ok(result.groups[0].memberIds.includes('f-css-1'));
	assert.ok(result.groups[0].memberIds.includes('f-vis-1'));
});

test('EDGE-CORR-002 interaction + network + runtime co-temporal group → PROBABLE (never root-cause)', () => {
	const corr = createEdgeCorrelation();
	const result = corr.correlate({
		executionId: 'edge-orch-x2', runId: 'run-2',
		moduleOutputs: {
			'EDGE-07': { findings: [{ id: 'f-int-1', detector: 'interaction', category: 'functional', severity: 'high', title: 'Submit not clickable', selector: 'form button.submit-btn', capturedAt: t(0), url: 'https://x.io/form' }] },
			'EDGE-09': { findings: [{ id: 'f-net-1', detector: 'network', category: 'network', severity: 'high', title: 'POST /api/submit failed 500', selector: 'form button.submit-btn', capturedAt: t(0), url: 'https://x.io/form' }] },
		},
	});
	// Same element key (selector family) but no shared evidence/fingerprint…
	// element key is the same selector string → direct by element equality.
	const direct = result.groups.find(g => g.class === 'direct');
	assert.ok(direct, 'same selector + co-temporal → direct (element equality)');
	assert.deepEqual(direct.originModules.sort(), ['EDGE-07', 'EDGE-09']);
	// The §11 “interaction+network+runtime” case without a shared element
	// (co-temporal, different selectors):
	const result2 = corr.correlate({
		executionId: 'edge-orch-x2b', runId: 'run-2b',
		moduleOutputs: {
			'EDGE-07': { findings: [{ id: 'g-int-1', detector: 'interaction', category: 'functional', severity: 'medium', title: 'Click delayed', selector: 'div.card button.primary', capturedAt: t(0) }] },
			'EDGE-09': { findings: [{ id: 'g-net-1', detector: 'network', category: 'network', severity: 'medium', title: 'XHR timeout', selector: 'span.card button.primary', capturedAt: t(0) }] },
		},
	});
	const probable = result2.groups.find(g => g.class === 'probable');
	assert.ok(probable, 'co-temporal + same selector family → probable group');
	assert.match(probable.claim, /NOT a root-cause claim/i);
	assert.equal(result2.probable, 1);
});

test('EDGE-CORR-003 a11y group: same element-id findings from a11y + inspection', () => {
	const corr = createEdgeCorrelation();
	const result = corr.correlate({
		executionId: 'edge-orch-x3', runId: 'run-3',
		moduleOutputs: {
			'EDGE-06': { findings: [{ id: 'a-1', detector: 'a11y', category: 'accessibility', severity: 'medium', title: 'Missing accessible name', elementId: 'el-42', capturedAt: t(0) }] },
			'EDGE-02': { findings: [{ id: 'a-2', detector: 'dom', category: 'accessibility', severity: 'medium', title: 'No aria-label attribute', elementId: 'el-42', evidenceRefs: [{ type: 'artifact', id: 'ART-2222' }], capturedAt: t(2) }] },
		},
	});
	assert.equal(result.direct, 1);
	assert.equal(result.groups[0].linkStrength, 'element-id', 'strongest key: element id');
});

test('EDGE-CORR-004 dynamic-DOM group: same fingerprint across dynamic + inspection', () => {
	const corr = createEdgeCorrelation();
	const result = corr.correlate({
		executionId: 'edge-orch-x4', runId: 'run-4',
		moduleOutputs: {
			'EDGE-08': { findings: [{ id: 'd-1', detector: 'dynamic', category: 'dom', severity: 'low', title: 'Element appears late', fingerprint: 'fp-shared-9', capturedAt: t(0) }] },
			'EDGE-02': { findings: [{ id: 'd-2', detector: 'dom', category: 'dom', severity: 'low', title: 'Late hydration marker', fingerprint: 'fp-shared-9', capturedAt: t(0) }] },
		},
	});
	assert.equal(result.direct, 1);
	assert.ok(result.groups[0].claim.includes('dedupe-equivalent'));
});

test('EDGE-CORR-005 networkRuntime nr- issues mapped into bugDetection candidates (§11 gap closure)', () => {
	const corr = createEdgeCorrelation();
	const cycle = {
		cycleId: 'nr-cycle-1',
		issues: [{
			id: 'nr-123', category: 'network-error', severity: 'high',
			title: 'Failed request /api/data (500)', fingerprint: 'nrfp-abc', requestUrl: 'https://x.io/api/data',
			status: 500, method: 'GET', occurrences: 3,
		}],
	};
	const result = corr.correlate({
		executionId: 'edge-orch-x5', runId: 'run-5',
		moduleOutputs: {
			'EDGE-09': { cycles: [cycle] },
			'EDGE-05': { findings: [{ id: 'n-1', detector: 'css', category: 'layout', severity: 'low', title: 'x', selector: 'a', capturedAt: t(0) }] },
			'EDGE-02': { findings: [{ id: 'n-2', detector: 'visual', category: 'visual', severity: 'low', title: 'y', selector: 'a', capturedAt: t(0) }] },
		},
	});
	assert.equal(result.networkRuntimeCandidates.length, 1, 'nr- issue became one spine candidate');
	const candidate = result.networkRuntimeCandidates[0];
	assert.equal(candidate.detector, 'network-runtime:network-error');
	assert.equal(candidate.engine, 'edge');
	assert.equal(result.harvest.cycles, 1);
	assert.equal(result.harvest.candidates, 1);
	// The candidate went through qa/findings fingerprint dedupe key contract:
	assert.ok(candidate.fingerprint, 'candidate carries the shared fingerprint');
});

test('EDGE-CORR-006 dedupe via the SHARED qa/findings merge (never a parallel dedupe)', () => {
	const corr = createEdgeCorrelation();
	const [a, b] = fixtureFindings();
	// The shared merge's contract: the title-level collapse applies only to
	// detector-source rows with the SAME detector+title — different
	// detectors on the same element are TWO findings (cross-detector
	// correlation is §11 grouping, not dedupe).
	const deduped = corr.dedupe([a, b]);
	assert.equal(deduped.length, 2, 'different detectors stay separate rows');
	const same = corr.dedupe([a, { ...a, id: 'f-css-1-dup' }]);
	assert.equal(same.length, 1, 'same detector + title collapses (shared title-collapse contract)');
});

test('EDGE-CORR-007 co-temporal but unrelated selectors → no group (honest)', () => {
	const corr = createEdgeCorrelation();
	const result = corr.correlate({
		executionId: 'edge-orch-x7', runId: 'run-7',
		moduleOutputs: {
			'EDGE-02': { findings: [{ id: 'u-1', detector: 'dom', category: 'dom', severity: 'low', title: 'one', selector: 'div.header', capturedAt: t(0) }] },
			'EDGE-06': { findings: [{ id: 'u-2', detector: 'a11y', category: 'accessibility', severity: 'low', title: 'two', selector: 'input.search', capturedAt: t(0) }] },
		},
	});
	assert.equal(result.groups.length, 0, 'different selectors, different elements, no shared evidence → no group');
	assert.equal(result.preserved, 2);
});

test('EDGE-CORR-008 empty execution → honest empty (never an error)', () => {
	const corr = createEdgeCorrelation();
	const result = corr.correlate({ executionId: 'edge-orch-x8', runId: 'run-8', moduleOutputs: {} });
	assert.equal(result.groups.length, 0);
	assert.match(result.summary, /honest empty/i);
});

test('EDGE-CORR-009 single-module findings → no cross-module correlation (honest)', () => {
	const corr = createEdgeCorrelation();
	const result = corr.correlate({
		executionId: 'x9', runId: 'r9',
		moduleOutputs: { 'EDGE-05': { findings: fixtureFindings() } },
	});
	assert.equal(result.groups.length, 0);
	assert.match(result.summary, /one module/i);
});

test('EDGE-CORR-010 missing element id → fallback selector+url key, marked weaker', () => {
	const corr = createEdgeCorrelation();
	const result = corr.correlate({
		executionId: 'x10', runId: 'r10',
		moduleOutputs: {
			'EDGE-02': { findings: [{ id: 'w-1', detector: 'dom', category: 'dom', severity: 'low', title: 'one', selector: 'button#checkout', url: 'https://x.io/checkout', capturedAt: t(0) }] },
			'EDGE-05': { findings: [{ id: 'w-2', detector: 'css', category: 'layout', severity: 'medium', title: 'two', selector: 'button#checkout', url: 'https://x.io/checkout', capturedAt: t(1) }] },
		},
	});
	assert.equal(result.direct, 1);
	assert.equal(result.groups[0].linkStrength, 'selector', 'fallback key is the weaker selector key');
});
