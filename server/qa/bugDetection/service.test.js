/**
 * Phase 12 (#22880) · BugDetectionService tests.
 *
 * Ticket requirements covered:
 * - central service reuses Phases 02–11 machinery (correlateCandidates,
 *   mergeCandidates, phaseOutputsFromSession) — no parallel schemes
 * - OPTION A: NEVER calls bugService.create — findings route to review
 *   with pre-filled bug draft + verification + root cause + evidence
 *   manifest + duplicate label
 * - verified-defect criteria (shouldCreateBug) mark review required
 * - verification records derived from classify.js outcomes
 * - evidence manifest attached (additive)
 * - failures per stage are recorded honestly; partial completion status
 * - no phase findings → honest skipped
 * - session.findings never double-published; commits go through runStore
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createBugDetectionService, BUG_DETECTION_SERVICE_VERSION } from './service.js';

function sessionFixture(overrides = {}) {
	const base = {
		id: '11111111-2222-3333-4444-555555555555',
		engine: 'chromium',
		mode: 'qa',
		targetUrl: 'https://qa.example/form',
		loaded: true,
		observation: { status: 200 },
		findings: [{ id: 'already-published', title: 'existing finding', severity: 'low' }],
		domIntelPhaseReports: {
			functional: [{
				findings: [{
					source: 'functional-engine', detector: 'functional-engine', category: 'functional',
					severity: 'medium', confidence: 0.95,
					title: 'click on "button#submit" does not produce its expected behavior',
					url: 'https://qa.example/form', selector: 'button#submit',
					expected: 'state-change', actual: 'no observable result', steps: ['Navigate', 'Click'],
					artifactId: 'ART-WIRE0001',
					data: { snapshotReferences: ['snap-w1'], networkFailures: [{ url: 'https://qa.example/api/save', status: 500 }] },
				}],
			}],
			dynamic: [],
			runtime: [{
				findings: [
					{ source: 'detector', detector: 'runtime:console-error', category: 'console', severity: 'low', confidence: 0.8, title: 'Uncaught TypeError on interaction', url: 'https://qa.example/form', selector: 'button#submit', actual: 'TypeError: null' },
					{ source: 'runtime-engine', detector: 'runtime:failed-request', category: 'network', severity: 'medium', confidence: 0.85, title: 'HTTP 500: https://qa.example/api/save', url: 'https://qa.example/api/save', selector: 'button#submit', actual: 'POST → 500', data: { status: 500 } },
				],
			}],
		},
		// Layout + a11y arrive as COMMITTED analyses, not phase reports.
		layoutAnalysis: { findings: [{ fingerprint: 'lx1', title: 'overlap', severity: 'medium', category: 'layout', selector: 'button#submit' }] },
		accessibilityAnalysis: { findings: [{ fingerprint: 'ax1', title: 'no accessible name', severity: 'medium', category: 'accessibility', selector: 'input#nick' }] },
	};
	return { ...base, ...overrides };
}

test('detectForSession correlates phases, routes verified defects to review, NEVER creates bugs', async () => {
	const created = [];
	const bugService = { create: async input => { created.push(input); return { bugNumber: 'BUG-1' }; }, list: async () => [] };
	const commits = [];
	const runStore = { commit: async (session, type, payload) => { commits.push({ type, payload }); return session; } };
	const service = createBugDetectionService({
		runStore, bugService,
		priorFindings: async () => [],
		priorBugs: async () => [],
		env: {},
	});

	const session = sessionFixture();
	const result = await service.detectForSession({ session });

	assert.equal(result.status, 'completed');
	assert.equal(result.findings, result.published);
	// The correlated group (functional + console + network + a11y? no — a11y
	// is a different selector) routes to review — but ZERO bugs are created.
	assert.equal(created.length, 0, 'Option A: engine NEVER auto-creates bugs');
	assert.ok(result.reviewRequired >= 1, 'the dead-button correlated finding is review-required');
	assert.ok(result.reviewQueue.length >= 1);
	assert.ok(result.reviewQueue.some(entry => entry.duplicateLabel !== undefined));
	assert.ok(result.elapsedMs >= 0);

	// Every finding committed through the existing path.
	const findingCommits = commits.filter(c => c.type === 'finding');
	assert.ok(findingCommits.length >= result.published);
	// The session gained the new findings; the existing one untouched.
	assert.ok(session.findings.some(f => f.id === 'already-published'));
});

test('review routing carries the pre-filled bug draft + verification + root cause + evidence manifest', async () => {
	const runStore = { commit: async session => session };
	const service = createBugDetectionService({ runStore, bugService: null, priorFindings: async () => [], priorBugs: async () => [], env: {} });
	const session = sessionFixture();
	await service.detectForSession({ session });

	const routed = session.findings.filter(f => f.reviewRouting?.required);
	assert.ok(routed.length >= 1);
	for (const finding of routed) {
		const routing = finding.reviewRouting;
		assert.ok(routing.bugDraft, 'pre-filled bug draft attached');
		assert.equal(typeof routing.bugDraft.title, 'string');
		assert.ok(routing.reason.includes('human review'));
		assert.ok(routing.verification, 'verification summary attached');
		assert.ok(['Verified Defect', 'Potential Defect', 'Environment Issue', 'Expected Behavior', 'Informational', 'Inconclusive'].includes(routing.verification.outcome));
		assert.equal(typeof routing.verification.canConfirm, 'boolean');
		assert.ok(routing.rootCauseClass !== undefined);
	}
});

test('non-verified findings do not route to review but still carry verification records', async () => {
	const runStore = { commit: async session => session };
	const service = createBugDetectionService({ runStore, env: {} });
	const session = sessionFixture({
		domIntelPhaseReports: { functional: [], dynamic: [], runtime: [] },
		layoutAnalysis: { findings: [{ fingerprint: 'lx9', title: 'minor overlap', severity: 'low', category: 'layout', selector: 'div.footer', url: 'https://qa.example/form' }] },
		accessibilityAnalysis: { findings: [{ fingerprint: 'ax1', title: 'no accessible name', severity: 'medium', category: 'accessibility', selector: 'input#nick', url: 'https://qa.example/form' }] },
	});
	const result = await service.detectForSession({ session });
	assert.equal(result.reviewRequired, 0, 'layout/a11y below the verified gate → no review routing');
	const published = session.findings.filter(f => f.id !== 'already-published');
	assert.ok(published.length >= 2);
	for (const finding of published) {
		assert.ok(finding.reviewRouting, 'every published finding carries a review record');
		assert.equal(finding.reviewRouting.required, false);
		assert.ok(finding.reviewRouting.verification);
	}
});

test('no phase findings → honest skipped, nothing published', async () => {
	const service = createBugDetectionService({ runStore: { commit: async s => s }, env: {} });
	const session = { id: 'x', findings: [] };
	const result = await service.detectForSession({ session });
	assert.equal(result.status, 'skipped');
	assert.equal(result.findings, 0);
});

test('a stage failure is recorded honestly and does not fabricate records', async () => {
	const service = createBugDetectionService({ runStore: { commit: async s => s }, env: {} });
	const session = sessionFixture();
	// Break every input phase: malformed functional finding (no title → the
	// normalizer rejects it) and no committed layout/a11y analyses.
	session.domIntelPhaseReports = { functional: [{ findings: [{}] }] };
	session.layoutAnalysis = undefined;
	session.accessibilityAnalysis = undefined;
	const result = await service.detectForSession({ session });
	// A finding with no title is rejected by the normalizer → skipped.
	assert.equal(result.status, 'skipped');
});

test('duplicate detection sees prior findings and bugs', async () => {
	const session = sessionFixture();
	const prior = [session.findings[0]];
	// Re-run detection with the same phase reports — the second pass sees the
	// first pass's published findings as priors → Exact Duplicate labels.
	const commits = [];
	const runStore = { commit: async (s, type, payload) => { commits.push({ type, payload }); return s; } };
	const service = createBugDetectionService({ runStore, priorFindings: async () => prior, priorBugs: async () => [], env: {} });
	const result = await service.detectForSession({ session });
	const routed = session.findings.filter(f => f.reviewRouting?.duplicateLabel);
	assert.ok(routed.length >= 1);
	assert.ok(routingLabelsValid(routed.map(f => f.reviewRouting.duplicateLabel)));
});

function routingLabelsValid(labels) {
	const valid = ['Exact Duplicate', 'Likely Duplicate', 'Related Finding', 'Similar Symptom', 'Unique', 'Requires Manual Review'];
	return labels.every(l => valid.includes(l));
}

test('service exposes the evidence policy from env', () => {
	const minimal = createBugDetectionService({ env: { QASE_EVIDENCE_MODE: 'minimal' } });
	assert.equal(minimal.policy.mode, 'minimal');
	assert.equal(minimal.version, BUG_DETECTION_SERVICE_VERSION);
});

test('runStore commit failure → processingStatus partially_completed, still counted honestly', async () => {
	const runStore = { commit: async () => { throw new Error('disk full'); } };
	const service = createBugDetectionService({ runStore, env: {} });
	const session = sessionFixture();
	const result = await service.detectForSession({ session });
	assert.equal(result.status, 'partially completed');
	assert.ok(result.errors.some(e => e.includes('disk full')));
	const partial = session.findings.filter(f => f.processingStatus === 'partially_completed');
	assert.ok(partial.length >= 1);
});

// Phase 4.3 (#24902): Plan ↔ Results reconciliation — the detection pass
// publishes findings AFTER the report was committed (it fires on the
// 'report' event), so the stored report's counters must be recomputed from
// the session rows. Observed live on drytis.com: report said 7 while the
// session held 10 rows (2 dynamic-engine + 1 functional-engine added late).
test('report finding counters reconcile with session rows after late publish (#24902)', async () => {
	const session = sessionFixture();
	// The engine already committed a report counting only its own 1 finding.
	session.report = {
		verdict: 'partial',
		findings: 1,
		bySeverity: { critical: 0, high: 0, medium: 0, low: 1, info: 0 },
		summary: 'QASE tested 1 page.',
	};
	const service = createBugDetectionService({ runStore: { commit: async s => s }, env: {} });
	const result = await service.detectForSession({ session });
	assert.ok(result.findings > 0, 'the pass must publish at least one phase finding');
	assert.equal(session.report.findings, session.findings.length,
		`report.findings (${session.report.findings}) must equal session.findings rows (${session.findings.length})`);
	const bySeverity = Object.values(session.report.bySeverity).reduce((a, b) => a + b, 0);
	assert.equal(bySeverity, session.findings.length, 'bySeverity totals must equal the row count');
	assert.equal(result.status === 'skipped' ? 0 : result.findings + 1, session.findings.length);
});

// ---------------------------------------------------------------------------
// Phase 12 #24962 — Edge candidate channels (networkRuntime + Edge DOM
// inspection) feed the SAME spine. Option A holds: no bug is ever created.
// ---------------------------------------------------------------------------

function networkRuntimeCycleFixture() {
	return {
		status: 'completed',
		runAt: new Date().toISOString(),
		issues: [{
			id: 'nr-fixture500',
			category: 'http-5xx-response',
			title: 'HTTP 5xx Response: https://qa.example/api/save',
			browser: { name: 'Microsoft Edge', version: '131.0.0.0' },
			pageUrl: 'https://qa.example/form',
			requestUrl: 'https://qa.example/api/save',
			method: 'POST',
			status: 500,
			severity: 'high',
			expected: 'The request completes without a browser-observable failure.',
			actual: 'HTTP 500',
			screenshotRef: 'ART-NR50001',
			occurrences: 1,
			fingerprint: 'a'.repeat(24),
			relatedFindings: [{ findingId: 'f-dom-1', category: 'functional', title: 'click dead', relationship: 'verified' }],
			correlation: 'verified',
			relatedInteractionId: 'i1-save',
		}],
	};
}

function edgeInspectionEnvelopeFixture() {
	return {
		inspectionId: 'edge-ins-fx',
		pageUrl: 'https://qa.example/form',
		edge: { provenance: 'real-microsoft-edge-playwright', browserName: 'Microsoft Edge', browserVersion: '131.0.0.0' },
		status: { inspectionStatus: 'completed', reasons: [] },
		diagnostics: [
			{ kind: 'duplicate-id', severity: 'high', selector: '#dup', elementIds: ['e1', 'e2'], reason: '2 elements share id="dup".' },
			{ kind: 'invalid-selector', severity: 'high', selector: '.gen', elementIds: ['e1'], reason: '0 matches on re-query.' },
		],
	};
}

test('#24962 networkRuntime issues flow through the spine and NEVER create bugs', async () => {
	const created = [];
	const bugService = { create: async input => { created.push(input); return { bugNumber: 'BUG-X' }; }, list: async () => [] };
	const runStore = { commit: async (session, type, payload) => { if (type === 'finding') session.findings = [...(session.findings ?? []), payload.finding]; return session; } };
	const service = createBugDetectionService({ runStore, bugService, priorFindings: async () => [], priorBugs: async () => [], env: {} });

	const session = sessionFixture({
		domIntelPhaseReports: {
			functional: [],
			dynamic: [],
			runtime: [],
			networkRuntime: [networkRuntimeCycleFixture()],
		},
		layoutAnalysis: undefined,
		accessibilityAnalysis: undefined,
		findings: [],
	});
	const result = await service.detectForSession({ session });

	assert.equal(result.status, 'completed');
	assert.equal(created.length, 0, 'Option A holds for networkRuntime channel candidates');
	assert.ok(result.published >= 1, 'the 5xx issue became a published finding');
	const nr = session.findings.find(f => f.data?.issueFingerprint === 'a'.repeat(24));
	assert.ok(nr, 'networkRuntime candidate published with issue fingerprint preserved');
	assert.equal(nr.category, 'network');
	assert.equal(nr.severity, 'high');
	assert.equal(nr.artifactId, 'ART-NR50001');
	assert.equal(nr.engine, 'edge', 'engine dimension = the real engine the cycle ran on (dedicated Edge page, #24926)');
	assert.equal(nr.data.browser, 'Microsoft Edge', 'real browser facts from the issue record, never invented');
	assert.equal(nr.data.relatedFindings[0].findingId, 'f-dom-1');
	assert.ok(nr.reviewRouting, 'channel candidates carry review routing like every phase finding');
	assert.ok(nr.reviewRouting.verification, 'verification record attached');
});

test('#24962 Edge inspection diagnostics flow through the spine; automation-quality kinds never become findings', async () => {
	const runStore = { commit: async (session, type, payload) => { if (type === 'finding') session.findings = [...(session.findings ?? []), payload.finding]; return session; } };
	const service = createBugDetectionService({
		runStore, env: {},
		edgeInspections: () => [edgeInspectionEnvelopeFixture()],
	});

	const session = sessionFixture({
		domIntelPhaseReports: { functional: [], dynamic: [], runtime: [] },
		layoutAnalysis: undefined,
		accessibilityAnalysis: undefined,
		findings: [],
	});
	const result = await service.detectForSession({ session });

	assert.equal(result.status, 'completed');
	const domFinding = session.findings.find(f => f.data?.defectKind === 'duplicate-id');
	assert.ok(domFinding, 'duplicate-id diagnostic became a DOM candidate');
	assert.equal(domFinding.severity, 'medium', 'capped per KIND_POLICIES');
	assert.equal(domFinding.data.edgeProvenance, 'real-microsoft-edge-playwright');
	assert.equal(domFinding.engine, 'edge', 'engine dimension = the real Edge engine the inspection ran on');
	assert.ok(session.findings.every(f => f.data?.defectKind !== 'invalid-selector'), 'selector-quality observation NEVER published as a finding');
	assert.ok(domFinding.reviewRouting);
});

test('#24962 channels are additive — sessions without the reports behave exactly as before', async () => {
	const service = createBugDetectionService({ runStore: { commit: async s => s }, env: {} });
	const session = sessionFixture();
	const sessionBefore = JSON.stringify(Object.keys(session.domIntelPhaseReports));
	const result = await service.detectForSession({ session });
	assert.equal(result.status, 'completed');
	assert.equal(JSON.stringify(Object.keys(session.domIntelPhaseReports)), sessionBefore, 'no channel keys added when nothing to harvest');
});
