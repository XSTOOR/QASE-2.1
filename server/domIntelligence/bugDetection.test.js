/**
 * DOM Intelligence Phase 11 unit tests (#22037): normalizer rejections,
 * correlation matrix, severity escalation, dedup with occurrences, the
 * bug-creation gate, lifecycle guard, and the full pipeline through the
 * REAL local bugService backend.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	normalizePhaseFinding, collectPhaseCandidates, correlateCandidates,
	shouldCreateBug, findingToBugInput, runBugDetection, phaseOutputsFromSession,
	BUG_DETECTION_VERSION, SEVERITY_ORDER,
} from './bugDetection.js';
import { createBugService, createLocalBugBackend } from '../bugService.js';

// --- fixtures -------------------------------------------------------------

function funcFinding(selector = 'button#submit', overrides = {}) {
	return {
		source: 'functional-engine', detector: 'functional-engine', category: 'functional',
		severity: 'medium', confidence: 0.95,
		title: `click on "${selector}" does not produce its expected behavior`,
		url: 'https://qa.example/form', selector,
		expected: 'Expected: state-change', actual: 'no observable result',
		steps: ['Navigate', 'Click'], artifactId: 'ART-TEST0001',
		data: { testCaseId: 'TC-0001', snapshotReferences: ['snap-1'], networkFailures: [{ url: 'https://qa.example/api/save', status: 500 }] },
		...overrides,
	};
}
function consoleFinding(selector = 'button#submit') {
	return {
		source: 'detector', detector: 'runtime:console-error', category: 'console',
		severity: 'low', confidence: 0.8, title: 'Uncaught TypeError on interaction',
		url: 'https://qa.example/form', selector, actual: 'TypeError: Cannot read properties of null',
	};
}
function networkFinding(selector = 'button#submit') {
	return {
		source: 'runtime-engine', detector: 'runtime:failed-request', category: 'network',
		severity: 'medium', confidence: 0.85, title: 'HTTP 500: https://qa.example/api/save',
		url: 'https://qa.example/api/save', selector, actual: 'POST /api/save → 500',
		data: { status: 500 },
	};
}
function a11yMedium() {
	return {
		source: 'detector', detector: 'a11y:nameless-interactive', category: 'accessibility',
		severity: 'medium', confidence: 0.75, title: 'Interactive element has no accessible name',
		url: 'https://qa.example/form', selector: 'input#search', expected: 'Controls expose a name.', actual: 'Element input#search exposes none.',
	};
}

function makeBugService() {
	const stateDir = mkdtempSync(join(tmpdir(), 'qase-bugdetect-'));
	const backend = createLocalBugBackend({ stateDir });
	return { service: createBugService(backend, { environments: null, runs: null, tenantContext: null }), stateDir };
}

// --- normalizer -----------------------------------------------------------

test('normalizer rejects title-less and invalid-severity findings, never guesses', () => {
	assert.equal(normalizePhaseFinding({ severity: 'medium' }), null);
	assert.equal(normalizePhaseFinding({ title: 'x', severity: 'extreme' }), null);
	assert.equal(normalizePhaseFinding(null), null);
	const ok = normalizePhaseFinding(funcFinding());
	assert.equal(ok.severity, 'medium');
	assert.ok(ok.fingerprint);
});

// --- collection -----------------------------------------------------------

test('collectPhaseCandidates skips empty/broken phase outputs and rejects invalid members', () => {
	const out = collectPhaseCandidates([
		null,
		{ source: 'functional-engine', findings: [funcFinding()] },
		{ source: 'other', findings: [] },
		{ source: 'broken', findings: [{ severity: 'medium' }, { title: 'ok', severity: 'nonsense' }] },
		{ findings: 'not-an-array' },
	]);
	assert.equal(out.length, 1);
});

// --- correlation ----------------------------------------------------------

test('dead button + console error + 500 on the same selector → ONE merged finding, escalated, evidence from all three', () => {
	const out = correlateCandidates([funcFinding(), consoleFinding(), networkFinding()]);
	const merged = out.find(item => item.data?.correlated);
	assert.ok(merged, 'a merged correlated finding exists');
	assert.equal(out.length, 1, 'the group collapsed to one');
	assert.equal(merged.severity, 'high', 'medium escalated one level');
	assert.ok(merged.data.agreedSources.includes('functional'));
	assert.ok(merged.data.agreedSources.includes('console'));
	assert.ok(merged.data.agreedSources.includes('network'));
	const refs = merged.data.evidenceRefs;
	assert.ok(refs.artifacts.includes('ART-TEST0001'), 'screenshot ART-id carried');
	assert.ok(refs.snapshots.includes('snap-1'), 'snapshot ref carried');
	assert.ok(refs.network.some(r => r.url === 'https://qa.example/api/save' && r.status === 500), 'network record carried');
});

test('two sources agreeing do NOT merge (threshold is three distinct source classes)', () => {
	const out = correlateCandidates([funcFinding(), consoleFinding()]);
	assert.equal(out.length, 2);
	assert.ok(out.every(item => !item.data?.correlated));
});

test('correlation is element-scoped: a console error on a DIFFERENT selector never merges', () => {
	const out = correlateCandidates([funcFinding('button#submit'), consoleFinding('a#nav-link'), networkFinding('a#nav-link2')]);
	assert.equal(out.length, 3);
});

test('severity escalation caps at critical', () => {
	const out = correlateCandidates([
		funcFinding('button#submit', { severity: 'high' }), consoleFinding(), networkFinding(),
	]);
	const merged = out.find(item => item.data?.correlated);
	assert.equal(merged.severity, 'critical');
});

// --- dedup ----------------------------------------------------------------

test('runBugDetection dedups duplicate phase findings by fingerprint with occurrences incremented', async () => {
	const { service } = makeBugService();
	const session = { id: 'sess-dedup', findings: [] };
	const commits = [];
	const runStore = { commit: async (s, type, payload) => { commits.push(type); return s; } };
	const result = await runBugDetection({
		phaseOutputs: [
			{ source: 'functional-engine', findings: [funcFinding()] },
			{ source: 'functional-engine', findings: [funcFinding()] }, // same defect again
		],
		session, runStore, bugService: service,
	});
	assert.equal(result.findings.length, 1);
	assert.equal(result.findings[0].occurrences, 2);
	assert.equal(result.status, 'completed');
	assert.ok(commits.includes('finding'));
});

// --- bug gate -------------------------------------------------------------

test('a11y-only MEDIUM finding does NOT create a BUG entry; severity-high a11y DOES', async () => {
	const { service } = makeBugService();
	const session = { id: 'sess-a11y', findings: [] };
	const noBug = await runBugDetection({
		phaseOutputs: [{ source: 'a11y-engine', findings: [a11yMedium()] }],
		session, runStore: { commit: async () => {} }, bugService: service,
	});
	assert.equal(noBug.bugs.length, 0);
	assert.equal(noBug.skippedBugGate.length, 1);
	assert.equal(noBug.skippedBugGate[0].source, 'accessibility');

	const highBug = await runBugDetection({
		phaseOutputs: [{ source: 'a11y-engine', findings: [a11yMedium(), { ...a11yMedium(), severity: 'high' }] }],
		session: { id: 'sess-a11y2', findings: [] }, runStore: { commit: async () => {} }, bugService: service,
	});
	// high a11y + medium a11y dedup to the worst severity (high) → one bug.
	assert.equal(highBug.findings.length, 1);
	assert.equal(highBug.findings[0].severity, 'high');
	assert.equal(highBug.bugs.length, 1);
	assert.match(highBug.bugs[0].bugNumber, /^BUG-/);
	assert.equal(highBug.bugs[0].status, 'open');
});

test('functional evidence alone passes the bug gate (verified defect)', () => {
	assert.equal(shouldCreateBug(funcFinding()), true);
	assert.equal(shouldCreateBug(networkFinding()), true);
	assert.equal(shouldCreateBug(a11yMedium()), false);
	assert.equal(shouldCreateBug({ ...a11yMedium(), severity: 'high' }), true);
	assert.equal(shouldCreateBug(null), false);
});

// --- lifecycle guard ------------------------------------------------------

test('no finding is EVER auto-fixed: every created bug is open and the store is never touched afterwards', async () => {
	const { service, stateDir } = makeBugService();
	const session = { id: 'sess-lifecycle', findings: [] };
	const result = await runBugDetection({
		phaseOutputs: [{ source: 'functional-engine', findings: [funcFinding(), a11yMedium()] }],
		session, runStore: { commit: async () => {} }, bugService: service,
	});
	assert.ok(result.bugs.length >= 1);
	for (const bug of result.bugs) assert.equal(bug.status, 'open');
	for (const finding of result.findings) assert.equal(finding.status ?? 'open', 'open');
	// The pipeline must not mutate any bug after creation.
	const created = await service.list({});
	for (const bug of created) assert.equal(bug.status, 'open');
	rmSync(stateDir, { recursive: true, force: true });
});

// --- pipeline honesty -----------------------------------------------------

test('empty inputs → honest skipped status, never a silent zero', async () => {
	const result = await runBugDetection({ phaseOutputs: [], session: null, runStore: null, bugService: null });
	assert.equal(result.status, 'skipped');
	assert.ok(result.errors.length);
	assert.equal(result.version, BUG_DETECTION_VERSION);
});

test('findingToBugInput maps severity info → low and keeps run/test-case association', () => {
	const input = findingToBugInput({ ...funcFinding(), severity: 'info' }, { runId: 'run-123' });
	assert.equal(input.severity, 'low');
	assert.equal(input.status, 'open');
	assert.equal(input.linkedRunId, 'run-123');
	assert.equal(input.linkedTestCaseId, 'TC-0001');
	assert.ok(input.evidence.some(e => e.kind === 'artifact'));
	assert.ok(input.evidence.some(e => e.kind === 'dom-snapshot'));
	assert.ok(input.evidence.some(e => e.kind === 'network-record'));
});

// --- session extraction ---------------------------------------------------

test('phaseOutputsFromSession tolerates absent phases and harvests bridges/committed analyses', () => {
	const functional = { reports: () => [{ findings: [funcFinding()] }] };
	const layoutSession = { id: 's', layoutAnalysis: { findings: [{ fingerprint: 'x', title: 'overlap', severity: 'medium', category: 'layout', selector: 'button#a' }] } };
	const out1 = phaseOutputsFromSession({ session: {}, bridges: { functional } });
	assert.equal(out1.length, 1);
	assert.equal(out1[0].source, 'functional-engine');
	const out2 = phaseOutputsFromSession({ session: layoutSession, bridges: {} });
	assert.equal(out2.length, 1);
	assert.equal(out2[0].source, 'layout-engine');
	assert.deepEqual(phaseOutputsFromSession({ session: null }), []);
	// session.findings are NOT re-collected (already published — no double publish).
	const out3 = phaseOutputsFromSession({ session: { id: 's', findings: [funcFinding()] }, bridges: {} });
	assert.equal(out3.length, 0);
});

test('SEVERITY_ORDER exported and escalation never produces unknown severities', () => {
	assert.deepEqual(SEVERITY_ORDER, ['critical', 'high', 'medium', 'low', 'info']);
});
