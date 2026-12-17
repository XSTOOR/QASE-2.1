/**
 * Phase 10 SFN5 (#23333) — reporting integration test.
 *
 * Verifies: moduleOutcomeFromReport('runtime', …) carries the new Phase 10
 * Safari fields (slowApiBands, securityObservations, securitySummary,
 * monitor), and the QA report's runtime vocabulary section renders them
 * from real session.domIntelligence data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { moduleOutcomeFromReport } from '../domIntelligence/domIntelligenceBridge.js';
import { adaptiveReport } from './report.js';

test('moduleOutcomeFromReport(runtime) carries Phase 10 Safari fields', () => {
	const report = {
		status: 'completed',
		summary: {
			diagnostics: 5, findings: 1, correlationsHigh: 1, correlationsMedium: 1, correlationsLow: 0, correlationsUncorrelated: 2,
			requestLifecycleCounts: { completed: 4, failed: 1 },
			slowApiBands: { passed: 3, warning: 1, failure: 1, timeout: 0, notObservable: 0 },
			securityObservations: 2,
		},
		security: { summary: { mixedContentLoaded: 1, cspViolations: 1, sriViolations: 0, mixedContentState: 'loaded' } },
		monitor: { attached: true, drained: true, cycles: 1, coverage: { requests: { aggregate: 'full' } }, limitations: [] },
		findings: [],
		monitoringSession: { monitoringSessionId: 'rtm-abc', status: 'completed' },
	};
	const outcome = moduleOutcomeFromReport('runtime', report);
	assert.equal(outcome.checks.slowApiBands.failure, 1);
	assert.equal(outcome.checks.securityObservations, 2);
	assert.equal(outcome.checks.securitySummary.mixedContentState, 'loaded');
	assert.equal(outcome.checks.monitor.drained, true);
	assert.equal(outcome.checks.monitor.coverage.requests.aggregate, 'full');
	assert.equal(outcome.checks.monitoringSessionId, 'rtm-abc');
	// Older reports (no new fields) stay valid — nulls, never fabricated.
	const legacy = moduleOutcomeFromReport('runtime', { status: 'completed', summary: { diagnostics: 2 }, findings: [] });
	assert.equal(legacy.checks.slowApiBands, null);
	assert.equal(legacy.checks.securityObservations, 0);
	assert.equal(legacy.checks.monitor, null);
});

test('QA report runtime vocabulary renders Phase 10 Safari lines', () => {
	const adaptive = {
		gate: { status: 'complete', checks: [] },
		plan: { revisions: [], scenarios: [] },
		graph: { transitions: [], roles: [], features: {}, pages: [], auth: { detected: false } },
		observation: {},
		coverageRows: [],
		routing: { decisions: [] },
		routingSummary: { decisions: 0, byModel: {}, escalations: 0, fallbacks: 0 },
	};
	const models = { state: { reasoner: { calls: 0, inputTokens: 0, outputTokens: 0 }, jev: { calls: 0, inputTokens: 0, outputTokens: 0 } }, reasonerAvailable: () => false, decisions: [] };
	const session = {
		targetUrl: 'https://app.example/',
		hybrid: { version: 2 },
		domIntelligence: {
			modules: [{
				id: 'runtime',
				status: 'completed',
				checks: {
					confidenceCounts: { high: 1, medium: 1, low: 0, uncorrelated: 2 },
					requestLifecycleCounts: { completed: 4, failed: 1 },
					monitoringSessionId: 'rtm-abc',
					monitoringStatus: 'completed',
					reproSteps: 1,
					slowApiBands: { passed: 3, warning: 1, failure: 1, timeout: 0, notObservable: 0 },
					securityObservations: 2,
					securitySummary: { mixedContentLoaded: 1, mixedContentState: 'loaded', cspViolations: 1, sriViolations: 0 },
					monitor: { attached: true, drained: true, cycles: 1, coverage: { requests: { aggregate: 'full' } }, limitations: ['spv-unavailable'] },
				},
			}],
		},
		runtimeFacts: { launchedEngineId: 'webkit' },
	};
	const report = adaptiveReport({ session, findings: [], dismissed: [], coverage: { engine: 'webkit', rows: [] }, limitations: [], models, triageStats: {}, verdict: 'pass', recommendations: [], adaptive });
	const evidence = report.sections.find(s => s.id === 'evidence');
	assert.ok(evidence, 'evidence section exists');
	const text = evidence.items.join('\n');
	assert.ok(text.includes('slow-API warning: 1'), 'slow-API band line rendered');
	assert.ok(text.includes('slow-API failure: 1'), 'slow-API band line rendered');
	assert.ok(text.includes('Security observations: 2'), 'security observation line rendered');
	assert.ok(text.includes('mixed-content loaded'), 'mixed-content state rendered');
	assert.ok(text.includes('Network/runtime monitor: drained'), 'monitor line rendered');
	assert.ok(text.includes('monitor limitation: spv-unavailable'), 'monitor limitation rendered');
});

test('QA report stays honest when runtime module produced no Phase 10 fields', () => {
	const adaptive = {
		gate: { status: 'complete', checks: [] },
		plan: { revisions: [], scenarios: [] },
		graph: { transitions: [], roles: [], features: {}, pages: [], auth: { detected: false } },
		observation: {},
		coverageRows: [],
		routing: { decisions: [] },
		routingSummary: { decisions: 0, byModel: {}, escalations: 0, fallbacks: 0 },
	};
	const models = { state: { reasoner: { calls: 0, inputTokens: 0, outputTokens: 0 }, jev: { calls: 0, inputTokens: 0, outputTokens: 0 } }, reasonerAvailable: () => false, decisions: [] };
	const session = {
		targetUrl: 'https://app.example/',
		hybrid: { version: 2 },
		domIntelligence: { modules: [{ id: 'runtime', status: 'completed', checks: { confidenceCounts: { high: 0, medium: 0, low: 0, uncorrelated: 1 } } }] },
		runtimeFacts: {},
	};
	const report = adaptiveReport({ session, findings: [], dismissed: [], coverage: { engine: 'chromium', rows: [] }, limitations: [], models, triageStats: {}, verdict: 'pass', recommendations: [], adaptive });
	const evidence = report.sections.find(s => s.id === 'evidence');
	const text = evidence.items.join('\n');
	assert.ok(!text.includes('slow-API'), 'no slow-API line when no bands data');
	assert.ok(!text.includes('Security observations'), 'no security line when no observations');
	assert.ok(!text.includes('Network/runtime monitor'), 'no monitor line when no monitor');
});
