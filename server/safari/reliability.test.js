/**
 * Safari DOM Intelligence Engine — Phase 14 · ticket #24101
 * Reliability: unified 12-category taxonomy, checkpoint/resume,
 * cleanup verification. SAF-DOM-1490..1511.
 *
 * All tests use labeled fakes — no WebDriver, no live Safari. Honesty
 * rules: unknown is never reported as clean; uncommitted checkpoints are
 * never reported as preserved; classification never guesses silently.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	SAFARI_RELIABILITY_TAXONOMY,
	classifySafariError,
	summarizeTaxonomy,
	createSafariCheckpointTracker,
	createSafariRunCleanupVerifier,
} from './reliability.js';
import { INSPECTION_ERROR_TYPE } from './inspectionErrorHandler.js';
import { SAFARI_ERROR_STATUS_MAP } from './errors.js';

// ---------------------------------------------------------------------------
// Taxonomy (REL-001)
// ---------------------------------------------------------------------------

test('SAF-DOM-1490: taxonomy has exactly the prompt §4 12 categories, frozen', () => {
	assert.equal(SAFARI_RELIABILITY_TAXONOMY.length, 12);
	assert.ok(Object.isFrozen(SAFARI_RELIABILITY_TAXONOMY));
	const expected = [
		'browser-infrastructure', 'safaridriver', 'browser-session', 'dom-inspection',
		'network-monitoring', 'permission', 'configuration', 'timeout',
		'resource-exhaustion', 'unsupported-capability', 'application-defect', 'partial-execution',
	];
	assert.deepEqual([...SAFARI_RELIABILITY_TAXONOMY], expected);
});

test('SAF-DOM-1491: every legacy Safari FAILURE status maps to exactly one taxonomy category', () => {
	for (const [status] of Object.entries(SAFARI_ERROR_STATUS_MAP)) {
		if (['initialized', 'ready_for_next_phase', 'partially_supported'].includes(status)) continue; // success statuses
		const { taxonomy, known } = classifySafariError({ ok: false, status, reason: 'unit' });
		assert.ok(known, `status ${status} should classify as known`);
		assert.ok(SAFARI_RELIABILITY_TAXONOMY.includes(taxonomy), `status ${status} mapped to "${taxonomy}" outside the taxonomy`);
	}
});

test('SAF-DOM-1492: result envelopes map by status first (connection_failed → browser-infrastructure)', () => {
	const r = classifySafariError({ ok: false, status: 'connection_failed', reason: 'ECONNREFUSED at 127.0.0.1:4444' });
	assert.equal(r.taxonomy, 'browser-infrastructure');
	assert.equal(r.known, true);
});

test('SAF-DOM-1493: session statuses map to browser-session (session_timeout, session_not_found)', () => {
	assert.equal(classifySafariError({ ok: false, status: 'session_timeout' }).taxonomy, 'browser-session');
	assert.equal(classifySafariError({ ok: false, status: 'session_not_found' }).taxonomy, 'browser-session');
});

test('SAF-DOM-1494: security_refused → permission; disabled → configuration', () => {
	assert.equal(classifySafariError({ ok: false, status: 'security_refused', reason: 'script trust refused' }).taxonomy, 'permission');
	assert.equal(classifySafariError({ ok: false, status: 'disabled', reason: 'kill switch' }).taxonomy, 'configuration');
});

test('SAF-DOM-1495: capability statuses map to unsupported-capability', () => {
	assert.equal(classifySafariError({ ok: false, status: 'capability_rejected' }).taxonomy, 'unsupported-capability');
	assert.equal(classifySafariError({ ok: false, status: 'capability_unavailable' }).taxonomy, 'unsupported-capability');
});

test('SAF-DOM-1496: resource_exhausted → resource-exhaustion; timeout statuses → timeout', () => {
	assert.equal(classifySafariError({ ok: false, status: 'resource_exhausted' }).taxonomy, 'resource-exhaustion');
	assert.equal(classifySafariError({ ok: false, status: 'command_timeout' }).taxonomy, 'timeout');
	assert.equal(classifySafariError({ ok: false, status: 'navigation_timeout' }).taxonomy, 'timeout');
});

test('SAF-DOM-1497: inspection error types map through INSPECTION_ERROR_TYPE (cross-origin-frame → unsupported-capability)', () => {
	assert.equal(classifySafariError({ type: INSPECTION_ERROR_TYPE.CROSS_ORIGIN_FRAME }).taxonomy, 'unsupported-capability');
	assert.equal(classifySafariError({ type: INSPECTION_ERROR_TYPE.NAVIGATION_TIMEOUT }).taxonomy, 'timeout');
	assert.equal(classifySafariError({ type: INSPECTION_ERROR_TYPE.STALE_FRAME_REFERENCE }).taxonomy, 'browser-session');
});

test('SAF-DOM-1498: thrown errors classify by message heuristics (safaridriver start failure)', () => {
	const r = classifySafariError(new Error('safaridriver could not be started on this host'));
	assert.equal(r.taxonomy, 'safaridriver');
	assert.equal(r.known, true);
});

test('SAF-DOM-1499: network-monitoring fragments classify in-page collector failures', () => {
	const r = classifySafariError(new Error('the __qaseNetMon collector drain failed'));
	assert.equal(r.taxonomy, 'network-monitoring');
});

test('SAF-DOM-1500: unclassifiable input is honest — taxonomy fallback flagged unknown', () => {
	const r = classifySafariError({ weird: true });
	assert.equal(r.taxonomy, 'dom-inspection');
	assert.equal(r.known, false);
	assert.ok(r.reason.length > 0);
});

test('SAF-DOM-1501: null/undefined error is honest, never a throw', () => {
	const r = classifySafariError(null);
	assert.equal(r.taxonomy, 'dom-inspection');
	assert.equal(r.known, false);
});

test('SAF-DOM-1502: summarizeTaxonomy counts categories and flags unknown classifications', () => {
	const s = summarizeTaxonomy([
		{ taxonomy: 'timeout', known: true },
		{ taxonomy: 'timeout', known: false },   // heuristic fallback — counts unknown
		{ taxonomy: 'browser-session', known: true },
		{ taxonomy: 'not-a-category', known: true }, // foreign — counts unknown, not a crash
	]);
	assert.equal(s.counts.timeout, 2);
	assert.equal(s.counts['browser-session'], 1);
	assert.equal(s.unknown, 2);
	assert.deepEqual([...s.categories].sort(), ['browser-session', 'timeout']);
});

// ---------------------------------------------------------------------------
// Checkpoint tracker (REL-002/003)
// ---------------------------------------------------------------------------

test('SAF-DOM-1503: committed checkpoints are preserved; uncommitted are honestly lost', () => {
	const tracker = createSafariCheckpointTracker({ runId: 'run-1' });
	tracker.record({ id: 'connect', committedAt: 't1', outputs: { sessionId: 's1' } });
	tracker.record({ id: 'capture', committedAt: null }); // store commit failed
	const plan = tracker.resumePlan({ interruption: { reason: 'timeout' } });
	assert.equal(plan.resumableFrom, 'connect');
	assert.deepEqual(plan.preservedStages.map(s => s.stageId), ['connect']);
	assert.deepEqual(plan.lostStages, ['capture']);
	assert.ok(plan.hint.includes('connect'));
});

test('SAF-DOM-1504: a run interrupted before ANY commit reports resumableFrom null — never fabricates', () => {
	const tracker = createSafariCheckpointTracker({ runId: 'run-2' });
	tracker.record({ id: 'connect', committedAt: null });
	const plan = tracker.resumePlan({});
	assert.equal(plan.resumableFrom, null);
	assert.ok(plan.hint.includes('start from the beginning'));
	assert.equal(plan.preservedStages.length, 0);
});

test('SAF-DOM-1505: empty tracker reports nothing preserved, no throw', () => {
	const tracker = createSafariCheckpointTracker({ runId: 'run-3' });
	const plan = tracker.resumePlan();
	assert.equal(plan.resumableFrom, null);
	assert.deepEqual(tracker.stats(), { total: 0, committed: 0 });
});

test('SAF-DOM-1506: checkpoint recording never throws on malformed stage input', () => {
	const tracker = createSafariCheckpointTracker({ runId: 'run-4' });
	const entry = tracker.record(null);
	assert.equal(entry.stageId, 'unknown-stage');
	assert.equal(entry.preserved, false);
});

// ---------------------------------------------------------------------------
// Cleanup verifier (REL-004/005)
// ---------------------------------------------------------------------------

test('SAF-DOM-1507: clean in-page + gone session + sweep → verdict clean', async () => {
	const verifier = createSafariRunCleanupVerifier({
		sessionManager: {
			sweepOrphaned: async () => ({ swept: 0, disabled: true }),
			getSession: () => null,
		},
	});
	const report = await verifier.verify({
		facade: { evaluate: async () => ({ ok: true, value: { residue: { injectedGlobals: {}, activeObservers: 0 } } }) },
		sessionId: 's1', cause: 'success',
	});
	assert.equal(report.verdict, 'clean');
	assert.equal(report.inPage.status, 'clean');
	assert.equal(report.backend.liveSessions, 'session-gone');
});

test('SAF-DOM-1508: leftover __qaseNetMon global → residue-found, never clean', async () => {
	const verifier = createSafariRunCleanupVerifier({ sessionManager: { sweepOrphaned: async () => ({ swept: 0 }) } });
	const report = await verifier.verify({
		facade: { evaluate: async () => ({ ok: true, value: { residue: { injectedGlobals: { __qaseNetMon: true }, activeObservers: 0 } } }) },
		sessionId: 's1', cause: 'failure',
	});
	assert.equal(report.verdict, 'residue-found');
	assert.equal(report.inPage.status, 'residue-found');
});

test('SAF-DOM-1509: no facade → in-page status unknown, never assumed clean', async () => {
	const verifier = createSafariRunCleanupVerifier({});
	const report = await verifier.verify({ facade: null, sessionId: 's1', cause: 'disconnect' });
	assert.equal(report.inPage.status, 'unknown');
	assert.ok(report.inPage.note.includes('never assumed clean'));
	assert.notEqual(report.verdict, 'clean');
});

test('SAF-DOM-1510: still-live session → session-leaked verdict', async () => {
	const verifier = createSafariRunCleanupVerifier({
		sessionManager: { sweepOrphaned: async () => ({ swept: 0 }), getSession: () => ({ id: 's1' }) },
	});
	const report = await verifier.verify({ facade: null, sessionId: 's1', cause: 'timeout' });
	assert.equal(report.verdict, 'session-leaked');
	assert.equal(report.backend.liveSessions, 'session-still-live');
});

test('SAF-DOM-1511: a throwing residue probe degrades to unknown, never clean and never a throw', async () => {
	const verifier = createSafariRunCleanupVerifier({});
	const report = await verifier.verify({
		facade: { evaluate: async () => { throw new Error('page closed'); } },
		sessionId: 's1', cause: 'cancel',
	});
	assert.equal(report.inPage.status, 'unknown');
	assert.ok(report.inPage.note.includes('probe failed'));
	assert.notEqual(report.verdict, 'clean');
});

// ---------------------------------------------------------------------------
// Wiring regression tests (#24101 round-2 fixes)
// ---------------------------------------------------------------------------

test('SAF-DOM-1512: markAllCommitted flips REAL tracker state (not copies) — resume plan acknowledges durability', () => {
	const tracker = createSafariCheckpointTracker({ runId: 'run-5' });
	tracker.record({ id: 'connect', committedAt: null });
	tracker.record({ id: 'capture', committedAt: null });
	assert.deepEqual(tracker.stats(), { total: 2, committed: 0 });
	assert.equal(tracker.resumePlan().resumableFrom, null);
	// The store commit lands:
	tracker.markAllCommitted();
	assert.deepEqual(tracker.stats(), { total: 2, committed: 2 });
	const plan = tracker.resumePlan({ interruption: { reason: 'ended' } });
	assert.equal(plan.resumableFrom, 'capture');
	assert.deepEqual(plan.preservedStages.map(s => s.stageId), ['connect', 'capture']);
	assert.equal(plan.lostStages.length, 0);
});

test('SAF-DOM-1513: interactionReport.buildReport emits the reliability block (round-1 WARN-1 regression lock)', async () => {
	const { createSafariInteractionReportService } = await import('./interactionReport.js');
	const { createSafariInteractionLog } = await import('./interactionLog.js');
	const logService = createSafariInteractionLog({ runId: 'r1', executionId: 'e1' });
	logService.record({ testCaseId: 'TC-1', status: 'Failed', reason: 'expected effect not observed', interactionType: 'button' });
	const service = createSafariInteractionReportService({});
	const report = service.buildReport({
		interactionRunId: 'ir-1', executionId: 'e1', runId: 'r1', pageUrl: 'https://app.test/',
		logService, startedAt: Date.now() - 5, finishedAt: Date.now(),
		reliability: summarizeTaxonomy([classifySafariError({ status: 'failed', reason: 'expected effect not observed' })]),
	});
	assert.ok(report.reliability, 'reliability block must be emitted on the report');
	assert.equal(report.reliability.counts['dom-inspection'], 1);
	assert.deepEqual(report.reliability.categories, ['dom-inspection']);
	// Malformed input degrades to null, never a crash:
	const report2 = service.buildReport({ interactionRunId: 'ir-2', logService, reliability: 'nope' });
	assert.equal(report2.reliability, null);
});

test('SAF-DOM-1514: cleanup verifier probeInPageResidue is exported and honest (pre-teardown seam)', async () => {
	const verifier = createSafariRunCleanupVerifier({});
	// No facade → unknown:
	const r1 = await verifier.probeInPageResidue(null);
	assert.equal(r1.status, 'unknown');
	// Clean page → clean:
	const r2 = await verifier.probeInPageResidue({ evaluate: async () => ({ ok: true, value: { residue: { injectedGlobals: {}, activeObservers: 0 } } }) });
	assert.equal(r2.status, 'clean');
	// Residue → found:
	const r3 = await verifier.probeInPageResidue({ evaluate: async () => ({ ok: true, value: { residue: { injectedGlobals: { __qaseInteractionErrors: true }, activeObservers: 0 } } }) });
	assert.equal(r3.status, 'residue-found');
	// Throwing probe → unknown:
	const r4 = await verifier.probeInPageResidue({ evaluate: async () => { throw new Error('driver quit'); } });
	assert.equal(r4.status, 'unknown');
});

test('SAF-DOM-1515: verify() accepts a pre-teardown inPageReport (residue probe split design)', async () => {
	const verifier = createSafariRunCleanupVerifier({
		sessionManager: { sweepOrphaned: async () => ({ swept: 0 }), getSession: () => null },
	});
	const report = await verifier.verify({
		facade: null, // driver already quit — facade useless
		sessionId: 's1', cause: 'success',
		inPageReport: { status: 'clean', residue: { injectedGlobals: {}, activeObservers: 0 }, note: 'probed pre-teardown while the page was live' },
	});
	assert.equal(report.inPage.status, 'clean');
	assert.equal(report.backend.liveSessions, 'session-gone');
	assert.equal(report.verdict, 'clean');
});



test('unresponsive Safari cleanup probe leaves an unknown result and permits teardown', { timeout: 2000 }, async () => {
	const verifier = createSafariRunCleanupVerifier({ probeTimeoutMs: 20 });
	const facade = { evaluate: () => new Promise(() => {}) };
	const probe = await verifier.probeInPageResidue(facade);
	assert.equal(probe.status, 'unknown');
	assert.match(probe.note, /timed out/);
	const report = await verifier.verify({ facade });
	assert.equal(report.inPage.status, 'unknown');
	assert.equal(report.verdict, 'unknown');
});
