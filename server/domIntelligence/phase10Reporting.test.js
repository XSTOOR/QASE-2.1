import test from 'node:test';
import assert from 'node:assert/strict';
import { domIntelligenceMarkdown, domIntelligenceHtml, domIntelligenceReportBlock } from './reporting.js';

const session = {
	domIntelligence: {
		version: '1.0.0',
		status: 'completed',
		modules: [{
			id: 'runtime',
			status: 'completed',
			checks: {
				total: 12, passed: 11, failed: 1, skipped: 0,
				confidenceCounts: { high: 2, medium: 1, low: 0, uncorrelated: 3 },
				requestLifecycleCounts: { 'request-finished': 6, 'request-cancelled': 2, 'timed-out': 1 },
				repeats: 1,
			},
			findings: 1,
			reason: null,
		}],
		findings: { total: 1 },
		evidence: [],
	},
};

test('report block carries the runtime vocabulary counts verbatim', () => {
	const block = domIntelligenceReportBlock(session);
	const runtime = block.modules.find(m => m.id === 'runtime');
	assert.deepEqual(runtime.checks.confidenceCounts, { high: 2, medium: 1, low: 0, uncorrelated: 3 });
	assert.deepEqual(runtime.checks.requestLifecycleCounts, { 'request-finished': 6, 'request-cancelled': 2, 'timed-out': 1 });
	assert.equal(runtime.checks.repeats, 1);
});

test('markdown renders confidence, lifecycle and repeat lines for runtime modules', () => {
	const md = domIntelligenceMarkdown(session);
	assert.match(md, /Correlation confidence: high 2, medium 1, low 0, uncorrelated 3/);
	assert.match(md, /Request lifecycle: request-finished 6, request-cancelled 2, timed-out 1/);
	assert.match(md, /Repeated failed\/slow targets: 1 \(verification only, never auto-bugs\)/);
});

test('non-runtime modules never render the vocabulary lines (additive only)', () => {
	const plain = { domIntelligence: { version: '1.0.0', status: 'completed', modules: [{ id: 'layout', status: 'completed', checks: { total: 5, passed: 5, failed: 0 }, findings: 0 }], findings: { total: 0 }, evidence: [] } };
	const md = domIntelligenceMarkdown(plain);
	assert.ok(!md.includes('Correlation confidence'));
	assert.ok(!md.includes('Request lifecycle'));
});

test('OFF state stays byte-identical (null stash → empty sections)', () => {
	assert.equal(domIntelligenceMarkdown({}), '');
	const block = domIntelligenceReportBlock({});
	assert.equal(block, null);
	assert.equal(domIntelligenceHtml({}), '');
});

const sessionWithEvidence = {
	domIntelligence: {
		version: '1.0.0',
		status: 'completed',
		modules: [{
			id: 'runtime',
			status: 'completed',
			checks: {
				total: 12, passed: 11, failed: 1, skipped: 0,
				confidenceCounts: { high: 2, medium: 1, low: 0, uncorrelated: 3 },
				monitoringSessionId: 'ms-p10-001',
				monitoringStatus: 'completed',
				reproSteps: 2,
			},
			findings: 1,
			reason: null,
		}],
		findings: { total: 1 },
		evidence: [],
	},
};

test('markdown renders monitoring-session and repro-step evidence lines', () => {
	const md = domIntelligenceMarkdown(sessionWithEvidence);
	assert.match(md, /Monitoring session: ms-p10-001 \(completed\)/);
	assert.match(md, /Reproduction steps captured for 2 finding\(s\)/);
});

test('vocabulary keys survive the aggregate + bridge normalization pipeline', async () => {
	// Simulate the production path: moduleCompleted → aggregate.normalizeResult
	// → bridge finish() mapping. The reviewer FAIL was that confidenceCounts
	// were dropped at normalizeResult; this pins the preservation.
	const { normalizeResult } = await import('./orchestration/aggregate.js');
	const raw = {
		moduleId: 'runtime', status: 'completed', durationMs: 100,
		checks: {
			total: 12, passed: 11, failed: 1, skipped: 0,
			confidenceCounts: { high: 2, medium: 1, low: 0, uncorrelated: 3 },
			requestLifecycleCounts: { 'request-finished': 6 },
			repeats: 1,
			monitoringSessionId: 'ms-p10-002',
			monitoringStatus: 'completed',
			reproSteps: 2,
		},
		findings: [], evidenceIds: [], errors: [], limitations: [],
	};
	const normalized = normalizeResult(raw);
	assert.equal(normalized.totalChecks, 12);
	assert.equal(normalized.vocabulary.confidenceCounts.high, 2);
	assert.equal(normalized.vocabulary.requestLifecycleCounts['request-finished'], 6);
	assert.equal(normalized.vocabulary.repeats, 1);
	assert.equal(normalized.vocabulary.monitoringSessionId, 'ms-p10-002');
	assert.equal(normalized.vocabulary.reproSteps, 2);
	// Idempotency: a second pass (already-normalized record) must preserve them.
	const second = normalizeResult(normalized);
	assert.equal(second.totalChecks, 12);
	assert.deepEqual(second.vocabulary.confidenceCounts, { high: 2, medium: 1, low: 0, uncorrelated: 3 });
	assert.equal(second.vocabulary.monitoringSessionId, 'ms-p10-002');
});
