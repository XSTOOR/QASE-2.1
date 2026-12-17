/**
 * Phase 12 T2/T3 — dom_engine executor tests.
 * Verifies the EXECUTORS.dom_engine contract against the T1 orchestrator:
 * honest statuses, candidate() normalization, audit-artifact persistence,
 * module failure isolation surfacing in evidence, deadline break, and the
 * real snapshot module's behavior on a stubbed page.
 *
 * Injection seam: domModulesFor({ modules: [...] }) — tests NEVER mutate
 * the shared AVAILABLE_DOM_MODULES registry (T3 invariant).
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EXECUTORS } from '../executors.js';
import { domModulesFor, AVAILABLE_DOM_MODULES } from './modules.js';
import { mergeCandidates } from '../findings.js';

const RUNS_BROWSER = process.env.QASE_RUN_BROWSER_TESTS === '1';

function ctxFor(overrides = {}) {
	return {
		browser: { cdp: null },
		profile: { name: 'desktop' },
		open: async () => ({ page: { evaluate: async () => { throw new Error('no page'); }, close: async () => {} }, log: { mainResponse: { status: 200, headers: {} } } }),
		fetchImpl: null,
		deadline: Date.now() + 30_000,
		signal: null,
		save: () => {},
		model: { page: () => null },
		signedIn: false,
		isSignInPage: () => false,
		isLoginUrl: () => false,
		origin: 'https://x/',
		start: 'https://x/',
		signedInUrl: null,
		reauthenticate: () => {},
		domEngine: true,
		domCoverage: {},
		a11yProjectId: 'p1',
		a11yRunId: 'r1',
		saveArtifact: null,
		...overrides
	};
}

test('registry: only real modules are exported, descriptors well-formed', () => {
	assert.equal(AVAILABLE_DOM_MODULES.length, 2, 'T3+T4 registry = snapshot + css_layout');
	assert.ok(AVAILABLE_DOM_MODULES.some(m => m.id === 'snapshot'));
	assert.ok(AVAILABLE_DOM_MODULES.some(m => m.id === 'css_layout'));
	assert.ok(AVAILABLE_DOM_MODULES.every(m => m && typeof m.id === 'string' && typeof m.run === 'function'), 'descriptors well-formed');
	// Injection seam returns the throwaway list, not the production registry.
	const injected = [{ id: 'x', requires: [], run: async () => ({ status: 'completed' }) }];
	assert.equal(domModulesFor({ modules: injected })[0], injected[0]);
	assert.equal(domModulesFor({ modules: injected }).length, 1);
});

test('dom_engine executor: real modules complete with honest metrics and a persisted artifact', async () => {
	// Both T3 (snapshot) and T4 (css_layout) run: the stub page provides the
	// snapshot raw structure AND layout facts (no tiny targets, no overflow).
	const raw = {
		url: 'https://x/p1',
		elementCount: 2,
		maxDepth: 2,
		elements: ['div|1|0|id,,|x|||2', 'button|2|1|id,,|y|button||0'],
		interactiveCount: 1,
		formCount: 0
	};
	const layout = {
		touchTargets: [],
		horizontalOverflow: [],
		metrics: { viewportWidth: 1280, viewportHeight: 800, scrollWidth: 1280, pageOverflowsViewport: false, viewport: '1280x800' }
	};
	let evaluateCalls = 0;
	const ctx = ctxFor();
	ctx.open = async () => ({ page: {
		// The snapshot module and the css_layout module each evaluate once —
		// first call = snapshot, second = layout facts.
		evaluate: async () => (evaluateCalls++ === 0 ? raw : layout),
		close: async () => {}
	}, log: {} });
	const persisted = [];
	ctx.saveArtifact = async (text, fileName) => { persisted.push({ text, fileName }); return 'A'; };
	const result = await EXECUTORS.dom_engine(ctx, { id: 's1', targets: ['https://x/p1'] });
	assert.equal(result.tested, 1);
	assert.equal(result.candidates.length, 0, 'clean page → no findings');
	assert.equal(persisted.length, 1, 'audit artifact persisted');
	const record = JSON.parse(persisted[0].text);
	assert.equal(record.status, 'completed');
	assert.equal(record.modules.snapshot, 'completed');
	assert.equal(record.modules.css_layout, 'completed');
	assert.equal(record.metrics.snapshot.elementCount, 2, 'real snapshot metrics from the page');
	assert.ok(record.metrics.snapshot.structuralDigest.length === 24);
	assert.equal(record.metrics.css_layout.viewport, '1280x800', 'real layout metrics from the page');
	assert.equal(record.metrics.css_layout.smallTouchTargetCount, 0);
	assert.ok(result.evidence.some(l => /DOM Engine on .*completed/.test(l)), `status: ${result.evidence[0]}`);
});

test('dom_engine executor: module failure isolates — failed module recorded, page run completes, evidence honest', async () => {
	const ctx = ctxFor();
	const persisted = [];
	ctx.saveArtifact = async (text, fileName) => { persisted.push({ text, fileName }); return 'A'; };
	ctx.domCoverage = { modules: [
		{ id: 'probe_ok', requires: [], optional: [], run: async c => ({ status: 'completed', candidates: [{ source: 'a11y', detector: 'a11y.probe.demo', category: 'accessibility', severity: 'low', confidence: 0.5, title: 'Probe finding', url: c.url, actual: 'x', expected: 'y', evidence: 'probe', data: { key: 'probe-demo-1', classification: 'informational', wcag: [] } }] }) },
		{ id: 'probe_fail', requires: [], optional: [], run: async () => { throw new Error('probe exploded'); } }
	] };
	const result = await EXECUTORS.dom_engine(ctx, { id: 's1', targets: ['https://x/p1'] });
	assert.equal(result.tested, 1);
	assert.equal(result.candidates.length, 1);
	const c = result.candidates[0];
	assert.ok(typeof c.fingerprint === 'string' && c.fingerprint.length === 24, 'candidate()-normalized (QA fingerprint)');
	assert.ok(result.evidence.some(l => /DOM Engine on .*partially-completed/.test(l)), `aggregate honest: ${result.evidence[0]}`);
	assert.ok(result.evidence.some(l => /probe_fail.*NOT completed \(failed\): probe exploded/.test(l)), `failure surfaced: ${result.evidence.find(l => /probe_fail/.test(l))}`);
	const record = JSON.parse(persisted[0].text);
	assert.equal(record.modules.probe_ok, 'completed');
	assert.equal(record.modules.probe_fail, 'failed');
	assert.ok(/probe exploded/.test(record.reasons.probe_fail));
	assert.equal(record.runId, 'r1');
	assert.equal(record.projectId, 'p1');
	assert.ok(persisted[0].fileName.startsWith('dom-engine-') && persisted[0].fileName.endsWith('.json'), `name: ${persisted[0].fileName}`);
});

test('dom_engine executor: distinct module findings stay distinct after mergeCandidates', async () => {
	const ctx = ctxFor();
	ctx.domCoverage = { modules: [
		{ id: 'probe2', requires: [], run: async c => ({ status: 'completed', candidates: [1, 2].map(n => ({ source: 'a11y', detector: 'a11y.probe.rule', category: 'accessibility', severity: 'low', confidence: 0.5, title: `Probe ${n}`, url: c.url, actual: 'x', expected: 'y', evidence: 'probe', data: { key: `probe-distinct-${n}`, classification: 'informational', wcag: [] } })) }) }
	] };
	const result = await EXECUTORS.dom_engine(ctx, { id: 's1', targets: ['https://x/p1'] });
	assert.equal(result.candidates.length, 2);
	assert.equal(mergeCandidates(result.candidates).length, 2, 'distinct DOM defects do not collapse (candidate() wrap guard)');
});

test('dom_engine executor: deadline exhausted before any page → tested 0, notApplicable set, nothing persisted', async () => {
	const ctx = ctxFor({ deadline: Date.now() - 1 });
	const persisted = [];
	ctx.saveArtifact = async (text, fileName) => { persisted.push({ text, fileName }); return 'A'; };
	const result = await EXECUTORS.dom_engine(ctx, { id: 's1', targets: ['https://x/p1', 'https://x/p2'] });
	assert.equal(result.tested, 0);
	assert.equal(result.candidates.length, 0);
	assert.equal(persisted.length, 0);
	assert.equal(result.notApplicable, 'No pages could be processed by the DOM Engine.');
});

test('dom_engine executor: artifact-cap (saveArtifact returns null) is reported in evidence, run still honest', async () => {
	const ctx = ctxFor();
	ctx.saveArtifact = async () => null;
	ctx.domCoverage = { modules: [{ id: 'probe3', requires: [], run: async () => ({ status: 'completed' }) }] };
	const result = await EXECUTORS.dom_engine(ctx, { id: 's1', targets: ['https://x/p1'] });
	assert.equal(result.tested, 1);
	assert.ok(result.evidence.some(l => /could not be persisted/.test(l)), `cap reported: ${result.evidence.find(l => /persisted/.test(l))}`);
});

test('dom_engine executor: empty module list (coverage excludes everything) → skipped run, honest evidence', async () => {
	const ctx = ctxFor();
	const persisted = [];
	ctx.saveArtifact = async (text, fileName) => { persisted.push({ text, fileName }); return 'A'; };
	ctx.domCoverage = { modules: [] };
	const result = await EXECUTORS.dom_engine(ctx, { id: 's1', targets: ['https://x/p1'] });
	assert.equal(result.tested, 1, 'the page was processed by the orchestrator');
	assert.equal(result.candidates.length, 0);
	assert.equal(persisted.length, 0, 'skipped run persists no audit artifact');
	assert.ok(result.evidence.some(l => /DOM Engine on .*skipped/.test(l)), `evidence: ${result.evidence.join(' | ')}`);
	assert.equal(result.notApplicable, undefined, 'pages WERE processed — notApplicable only when none could be');
});

test('dom_engine executor: coverage moduleIds filter the registry; reasons surface in evidence', async () => {
	const raw = {
		url: 'https://x/p1', elementCount: 2, maxDepth: 2,
		elements: ['div|1|0|id,,|x|||2', 'button|2|1|id,,|y|button||0'],
		interactiveCount: 1, formCount: 0
	};
	const ctx = ctxFor();
	ctx.open = async () => ({ page: { evaluate: async () => raw, close: async () => {} }, log: {} });
	// T5 wiring shape: moduleIds only (css_layout excluded), reasons present.
	ctx.domCoverage = { moduleIds: ['snapshot'] };
	ctx.domCoverageReasons = ["DOM module 'snapshot' selected by coverage: ui-consistency.", "DOM module 'css_layout' excluded: none of ui-consistency, accessibility selected."];
	const persisted = [];
	ctx.saveArtifact = async (text, fileName) => { persisted.push({ text, fileName }); return 'A'; };
	const result = await EXECUTORS.dom_engine(ctx, { id: 's1', targets: ['https://x/p1'] });
	assert.equal(result.tested, 1);
	// Coverage reasons surfaced once, never silent.
	assert.ok(result.evidence.some(l => /DOM Engine coverage: .*'snapshot' selected/.test(l)), 'reason surfaced');
	assert.ok(result.evidence.some(l => /DOM Engine coverage: .*'css_layout' excluded/.test(l)), 'exclusion surfaced');
	const record = JSON.parse(persisted[0].text);
	assert.equal(record.modules.snapshot, 'completed');
	assert.equal(record.modules.css_layout, undefined, 'css_layout not run — excluded by coverage');
	assert.equal(Object.keys(record.modules).length, 1, 'only the covered module ran');
});

test('dom_engine executor: empty moduleIds → skipped run (honest evidence)', async () => {
	const ctx = ctxFor();
	const persisted = [];
	ctx.saveArtifact = async (text, fileName) => { persisted.push({ text, fileName }); return 'A'; };
	ctx.domCoverage = { moduleIds: [] };
	const result = await EXECUTORS.dom_engine(ctx, { id: 's1', targets: ['https://x/p1'] });
	assert.equal(result.tested, 1);
	assert.equal(result.candidates.length, 0);
	assert.equal(persisted.length, 0, 'skipped run persists nothing');
	assert.ok(result.evidence.some(l => /DOM Engine on .*skipped/.test(l)), 'honest skipped status');
});

// ---- T6: live progress + run/evidence association -------------------------------------------------

test('dom_engine executor: module lifecycle events forwarded to ctx.domModuleEvent (real events only)', async () => {
	const ctx = ctxFor();
	const persisted = [];
	ctx.saveArtifact = async (text, fileName) => { persisted.push({ text, fileName }); return 'A'; };
	ctx.domCoverage = { modules: [
		{ id: 'probe_ok', requires: [], run: async () => ({ status: 'completed' }) },
		{ id: 'probe_fail', requires: [], run: async () => { throw new Error('boom'); } }
	] };
	const events = [];
	ctx.domModuleEvent = (moduleId, state, extra = {}) => events.push({ moduleId, state, reason: extra.reason, url: extra.url });
	const result = await EXECUTORS.dom_engine(ctx, { id: 's1', targets: ['https://x/p1'] });
	assert.equal(result.tested, 1);
	// Sequence: per module initializing → running → ONE terminal state; plus the audit-recorded note.
	const okSeq = events.filter(e => e.moduleId === 'probe_ok').map(e => e.state);
	assert.deepEqual(okSeq, ['initializing', 'running', 'completed'], 'ok module lifecycle');
	const failSeq = events.filter(e => e.moduleId === 'probe_fail').map(e => e.state);
	assert.deepEqual(failSeq, ['initializing', 'running', 'failed'], 'failed module lifecycle — exactly one terminal event');
	const failedEvent = events.find(e => e.moduleId === 'probe_fail' && e.state === 'failed');
	assert.ok(/boom/.test(failedEvent.reason ?? ''), `failure reason forwarded: ${failedEvent.reason}`);
	assert.equal(failedEvent.url, 'https://x/p1', 'url association on every event');
	// The audit-recorded note rides the same channel with the artifact id —
	// ONLY on successful persistence (no synthetic 'recorded' on failure).
	const audit = events.find(e => e.moduleId === 'audit' && e.state === 'recorded');
	assert.ok(audit, 'audit-recorded event present');
	assert.ok(/artifact A/.test(audit.reason ?? ''), `audit reason: ${audit.reason}`);
	// No 'pending' state is ever emitted (synthetic or replayed values banned).
	assert.ok(events.every(e => e.state !== 'pending'), 'no synthetic pending events');
});

test('dom_engine executor: skipped dependency emits terminal skipped event with reason', async () => {
	const ctx = ctxFor();
	ctx.saveArtifact = async () => null;
	ctx.domCoverage = { modules: [
		{ id: 'dep_base', requires: [], run: async () => { throw new Error('base down'); } },
		{ id: 'dep_child', requires: ['dep_base'], run: async () => ({ status: 'completed' }) }
	] };
	const events = [];
	ctx.domModuleEvent = (moduleId, state, extra = {}) => events.push({ moduleId, state, reason: extra.reason });
	await EXECUTORS.dom_engine(ctx, { id: 's1', targets: ['https://x/p1'] });
	const child = events.find(e => e.moduleId === 'dep_child' && e.state === 'skipped');
	assert.ok(child, 'skipped terminal event for the dependent module');
	assert.ok(/required module/.test(child.reason ?? ''), `dependency reason: ${child.reason}`);
	// The dependent module NEVER ran — no initializing/running events for it.
	assert.ok(!events.some(e => e.moduleId === 'dep_child' && ['initializing', 'running'].includes(e.state)), 'skipped module never started');
});

test('dom_engine executor: cancellation mid-module reports cancelled, completed modules stay completed', async () => {
	const ctx = ctxFor();
	const events = [];
	const controller = new AbortController();
	ctx.signal = controller.signal;
	ctx.saveArtifact = async () => null;
	let aborted = false;
	ctx.domCoverage = { modules: [
		{ id: 'first_ok', requires: [], run: async () => ({ status: 'completed' }) },
		{ id: 'mid', requires: [], run: async () => {
			// Abort while this module is in flight.
			controller.abort();
			aborted = true;
			return { status: 'completed' }; // finished after the abort — must NOT count as completed
		} },
		{ id: 'never_runs', requires: [], run: async () => ({ status: 'completed' }) }
	] };
	ctx.domModuleEvent = (moduleId, state, extra = {}) => events.push({ moduleId, state, reason: extra.reason });
	const result = await EXECUTORS.dom_engine(ctx, { id: 's1', targets: ['https://x/p1'] });
	assert.ok(aborted, 'abort fired mid-module');
	// saveArtifact returns null (cap) in this test — statuses verified from the
	// orchestrator semantics asserted via events: completed-before-abort stays
	// completed, mid and later modules are cancelled (never completed).
	const midStates = events.filter(e => e.moduleId === 'mid').map(e => e.state);
	assert.deepEqual(midStates, ['initializing', 'running', 'cancelled'], 'finished-after-abort is cancelled, never completed');
	const neverStates = events.filter(e => e.moduleId === 'never_runs').map(e => e.state);
	assert.deepEqual(neverStates, ['cancelled'], 'not-yet-started module is cancelled without starting');
	const firstStates = events.filter(e => e.moduleId === 'first_ok').map(e => e.state);
	assert.deepEqual(firstStates, ['initializing', 'running', 'completed'], 'completed before abort stays completed');
	// The page-run aggregate evidence line reports the honest cancelled mix.
	assert.ok(result.evidence.some(l => /DOM Engine on .*cancelled/.test(l)), `aggregate: ${result.evidence.find(l => /DOM Engine on/.test(l))}`);
	assert.ok(result.evidence.some(l => /DOM module mid .*NOT completed \(cancelled\)/.test(l)), 'non-completion surfaced');
});

test('dom_engine executor: audit persistence failure degrades the reported page status honestly', async () => {
	const ctx = ctxFor();
	const events = [];
	ctx.domModuleEvent = (moduleId, state, extra = {}) => events.push({ moduleId, state, reason: extra.reason });
	// A failing saveArtifact with REAL modules completing — the scan worked,
	// its durable record did not. The page run must report partially-completed.
	ctx.open = async () => ({ page: { evaluate: async () => ({ touchTargets: [], horizontalOverflow: [], metrics: { viewport: '1280x800', viewportWidth: 1280, viewportHeight: 800, scrollWidth: 1280, pageOverflowsViewport: false } }), close: async () => {} }, log: {} });
	ctx.saveArtifact = async () => { throw new Error('disk full'); };
	ctx.domCoverage = { moduleIds: ['css_layout'] };
	const result = await EXECUTORS.dom_engine(ctx, { id: 's1', targets: ['https://x/p1'] });
	assert.equal(result.tested, 1);
	assert.ok(result.evidence.some(l => /could not be persisted.*disk full/.test(l)), `persistence failure in evidence: ${result.evidence.join(' | ')}`);
	assert.ok(result.evidence.some(l => /DOM Engine on .*partially-completed/.test(l)), 'reported status degraded to partially-completed — never silently completed');
});
