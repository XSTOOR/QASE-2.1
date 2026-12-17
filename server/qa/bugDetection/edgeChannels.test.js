/**
 * Phase 12 · #24962 — Edge candidate channel tests.
 *
 * Contract:
 *   - networkRuntimeIssuesToCandidates: issue records → QA candidates with
 *     fingerprint preserved (data.issueFingerprint), categories
 *     network/console, severity carried, screenshot artifacts preserved,
 *     relatedFindings + correlation labels carried, malformed rows rejected
 *     (never guessed), honest-failure stub cycles skipped.
 *   - edgeInspectionDiagnosticsToCandidates: Safari KIND_POLICIES mirrored —
 *     duplicate-id defect capped medium; empty-id observational info;
 *     missing-accessible-name defect capped medium accessibility;
 *     selector-quality kinds NEVER become candidates (automation
 *     observations returned separately); failed envelopes skipped.
 *   - harvestEdgeChannels: only non-empty channels produced; additive
 *     (sessions without these reports produce nothing).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
	networkRuntimeIssuesToCandidates,
	edgeInspectionDiagnosticsToCandidates,
	harvestEdgeChannels,
	EDGE_CHANNELS_VERSION,
} from './edgeChannels.js';

function issueFixture(overrides = {}) {
	return {
		id: 'nr-abc123',
		category: 'http-5xx-response',
		title: 'HTTP 5xx Response: https://qa.example/api/save',
		description: 'Server error observed on the endpoint.',
		browser: { name: 'Microsoft Edge', version: '131.0.0.0' },
		pageUrl: 'https://qa.example/form',
		requestUrl: 'https://qa.example/api/save',
		method: 'POST',
		status: 500,
		resourceType: 'fetch',
		failureReason: 'HTTP 500',
		severity: 'high',
		expected: 'The request completes without a browser-observable failure.',
		actual: 'HTTP 500',
		screenshotRef: 'ART-CHANNEL01',
		remediation: 'Investigate the server error.',
		occurrences: 2,
		fingerprint: 'f'.repeat(24),
		detectedAt: '2026-12-16T00:00:00.000Z',
		...overrides,
	};
}

test('module version exported', () => {
	assert.equal(EDGE_CHANNELS_VERSION, '1.0.0');
});

test('networkRuntime issues become QA candidates with fingerprint + evidence preserved', () => {
	const cycles = [{ status: 'completed', issues: [issueFixture()] }];
	const result = networkRuntimeIssuesToCandidates(cycles, { runId: 'run-1' });
	assert.equal(result.cycles, 1);
	assert.equal(result.candidates.length, 1);
	const c = result.candidates[0];
	assert.equal(c.category, 'network');
	assert.equal(c.severity, 'high');
	assert.equal(c.data.issueFingerprint, 'f'.repeat(24));
	assert.equal(c.data.issueCategory, 'http-5xx-response');
	assert.equal(c.data.issueOccurrences, 2);
	assert.equal(c.artifactId, 'ART-CHANNEL01');
	// The spine's evidenceRefsOf() reads data.evidenceRefs — the issue's
	// screenshot artifact rides that shared shape (ids only, never content).
	assert.ok(Array.isArray(c.data.evidenceRefs));
	assert.equal(c.data.evidenceRefs.length, 1);
	assert.equal(c.data.evidenceRefs[0].type, 'artifact');
	assert.equal(c.data.evidenceRefs[0].id, 'ART-CHANNEL01');
	assert.equal(c.url, 'https://qa.example/api/save');
	assert.equal(c.data.networkFailures[0].url, 'https://qa.example/api/save');
	assert.equal(c.data.networkFailures[0].status, 500);
	assert.equal(c.data.runId, 'run-1');
	assert.equal(c.data.browser, 'Microsoft Edge');
	assert.equal(c.detector, 'network-runtime:http-5xx-response');
});

test('runtime/console issue categories map to the console QA category', () => {
	const cycles = [{ issues: [issueFixture({ category: 'uncaught-js-exception', severity: 'low', requestUrl: undefined, status: undefined })] }];
	const result = networkRuntimeIssuesToCandidates(cycles);
	assert.equal(result.candidates[0].category, 'console');
});

test('relatedFindings (#24924 links) and correlation labels ride the candidate data', () => {
	const issue = issueFixture({
		relatedFindings: [{ findingId: 'f-dom-1', category: 'functional', title: 'click dead', relationship: 'verified' }],
		correlation: 'verified',
		relatedInteractionId: 'i1-save',
	});
	const result = networkRuntimeIssuesToCandidates([{ issues: [issue] }]);
	const c = result.candidates[0];
	assert.equal(c.data.relatedFindings.length, 1);
	assert.equal(c.data.relatedFindings[0].findingId, 'f-dom-1');
	assert.equal(c.data.correlationLabel, 'verified');
	assert.equal(c.data.relatedInteractionId, 'i1-save');
});

test('malformed issue rows are rejected, never guessed', () => {
	const cycles = [{ issues: [{ title: 'no fingerprint' }, { fingerprint: 'x' }, null, issueFixture()] }];
	const result = networkRuntimeIssuesToCandidates(cycles);
	assert.equal(result.candidates.length, 1);
	assert.equal(result.rejected.length, 3);
	assert.ok(result.rejected.every(r => r.reason.includes('never guessed') || r.reason.includes('Candidate shaping')));
});

test('engine-unavailable honest-failure stubs and empty cycles are skipped honestly', () => {
	const stub = { status: 'failed', failureKind: 'engine-unavailable', issues: [], reason: 'no Edge binary' };
	const result = networkRuntimeIssuesToCandidates([stub, { status: 'completed', issues: [] }, null]);
	assert.equal(result.candidates.length, 0);
	assert.equal(result.skipped, 3);
	assert.equal(result.cycles, 0);
});

test('runaway cycles and issues are bounded', () => {
	const cycles = Array.from({ length: 25 }, (_, i) => ({ issues: Array.from({ length: 200 }, () => issueFixture({ fingerprint: `f${i}`.padEnd(24, '0') })) }));
	const result = networkRuntimeIssuesToCandidates(cycles);
	assert.ok(result.cycles <= 10);
	assert.ok(result.candidates.length <= 10 * 100);
});

function envelopeFixture(diagnostics, overrides = {}) {
	return {
		inspectionId: 'edge-ins-1',
		pageUrl: 'https://qa.example/form',
		edge: { provenance: 'real-microsoft-edge-playwright', browserName: 'Microsoft Edge', browserVersion: '131.0.0.0' },
		status: { inspectionStatus: 'completed', reasons: [] },
		diagnostics,
		...overrides,
	};
}

test('duplicate-id diagnostics become DOM candidates capped at medium', () => {
	const diagnostics = [{ kind: 'duplicate-id', severity: 'high', selector: '#dup', elementIds: ['e1', 'e2'], reason: '2 elements share id="dup".' }];
	const result = edgeInspectionDiagnosticsToCandidates([envelopeFixture(diagnostics)]);
	assert.equal(result.candidates.length, 1);
	const c = result.candidates[0];
	assert.equal(c.category, 'dom');
	assert.equal(c.severity, 'medium', 'diagnostic "high" is identification risk, capped for user impact');
	assert.equal(c.data.defectKind, 'duplicate-id');
	assert.equal(c.data.edgeProvenance, 'real-microsoft-edge-playwright');
	assert.equal(c.data.browser, 'Microsoft Edge');
	assert.equal(c.expected, '', 'no expectation oracle — candidate only');
});

test('missing-accessible-name becomes an accessibility candidate capped at medium', () => {
	const diagnostics = [{ kind: 'missing-accessible-name', severity: 'medium', selector: '#btn', elementIds: ['e1'], reason: 'Interactive without name.' }];
	const result = edgeInspectionDiagnosticsToCandidates([envelopeFixture(diagnostics)]);
	assert.equal(result.candidates.length, 1);
	assert.equal(result.candidates[0].category, 'accessibility');
	assert.equal(result.candidates[0].severity, 'medium');
});

test('empty-id is observational info, never a defect', () => {
	const diagnostics = [{ kind: 'empty-id', severity: 'low', selector: '#x', elementIds: ['e1'], reason: 'Empty id.' }];
	const result = edgeInspectionDiagnosticsToCandidates([envelopeFixture(diagnostics)]);
	assert.equal(result.candidates.length, 1);
	assert.equal(result.candidates[0].severity, 'info');
	assert.equal(result.candidates[0].data.observationClass, 'observational');
});

test('selector-quality diagnostics NEVER become candidates (automation observations only)', () => {
	const diagnostics = [
		{ kind: 'invalid-selector', severity: 'high', selector: '.gen', elementIds: ['e1'], reason: '0 matches on re-query.' },
		{ kind: 'ambiguous-selector', severity: 'medium', selector: '.a', elementIds: ['e1'], reason: 'Matches many.' },
		{ kind: 'unstable-selector-status', severity: 'low', selector: '.u', elementIds: ['e1'], reason: 'Generated value.' },
		{ kind: 'shadow-selector-unsupported', severity: 'low', selector: '>>>x', elementIds: ['e1'], reason: 'Shadow piercing unsupported.' },
		{ kind: 'unstable-selector-dependency', severity: 'low', selector: '.d', elementIds: ['e1'], reason: 'Depends on order.' },
		{ kind: 'not-uniquely-identifiable', severity: 'low', selector: '.n', elementIds: ['e1'], reason: 'Not unique.' },
	];
	const result = edgeInspectionDiagnosticsToCandidates([envelopeFixture(diagnostics)]);
	assert.equal(result.candidates.length, 0, 'automation-quality observations are NEVER application defects');
	assert.equal(result.automationObservations.length, 6);
	assert.ok(result.automationObservations.every(o => o.reason.includes('not an application defect')));
});

test('unknown diagnostic kinds are rejected honestly', () => {
	const result = edgeInspectionDiagnosticsToCandidates([envelopeFixture([{ kind: 'mystery-kind', severity: 'low', selector: 'x' }])]);
	assert.equal(result.candidates.length, 0);
	assert.equal(result.rejected.length, 1);
	assert.match(result.rejected[0].reason, /never guessed/);
});

test('failed/cancelled envelopes and envelopes without diagnostics are skipped', () => {
	const failed = envelopeFixture([{ kind: 'duplicate-id', severity: 'high', selector: '#d', elementIds: ['a'], reason: 'x' }], { status: { inspectionStatus: 'failed', reasons: [] } });
	const empty = envelopeFixture([]);
	const result = edgeInspectionDiagnosticsToCandidates([failed, empty, null]);
	assert.equal(result.candidates.length, 0);
	assert.equal(result.skipped, 3);
});

test('harvestEdgeChannels produces channel entries only when candidates exist', () => {
	const session = {
		id: 'run-1',
		domIntelPhaseReports: {
			networkRuntime: [{ issues: [issueFixture()] }],
		},
	};
	const channels = harvestEdgeChannels(session);
	assert.ok(channels.networkRuntimeCandidates);
	assert.equal(channels.networkRuntimeCandidates[0].findings.length, 1);
	assert.equal(channels.edgeDomCandidates, undefined, 'no Edge inspections provided → no channel');

	// A session without these reports produces NOTHING (additive contract).
	const bare = harvestEdgeChannels({ id: 'x', domIntelPhaseReports: {} });
	assert.deepEqual(Object.keys(bare), []);

	// Envelope provider wiring.
	const withEdge = harvestEdgeChannels(session, { edgeInspections: () => [envelopeFixture([{ kind: 'duplicate-id', severity: 'high', selector: '#d', elementIds: ['a'], reason: 'x' }])] });
	assert.ok(withEdge.edgeDomCandidates);
	assert.equal(withEdge.edgeDomCandidates[0].findings.length, 1);
});

test('harvest stamps honest counts on the channel entries', () => {
	const session = { id: 'r', domIntelPhaseReports: { networkRuntime: [{ issues: [issueFixture()] }, { status: 'failed', failureKind: 'engine-unavailable', issues: [] }] } };
	const channels = harvestEdgeChannels(session);
	assert.equal(channels.networkRuntimeCandidates[0].counts.candidates, 1);
	assert.equal(channels.networkRuntimeCandidates[0].counts.skipped, 1);
});
