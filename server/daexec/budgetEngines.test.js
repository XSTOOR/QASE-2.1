/**
 * DAE F13 (#24691) — engine budget seams and TIME-budget limitation markers.
 *
 * Two complementary sections:
 *
 * 1. Phase-2 engine-seam tests (clamps, override, resume floor): the three
 *    engines' QASE_*_MAX_MINUTES min clamps lowered to 5, the shared
 *    session.executionBudgetMs override (resolveRunBudgetMs, 60s floor) and
 *    the resume floor split (remainingBudgetMs — long budgets keep the 120s
 *    crash floor, short budgets resume with exact remaining time). Restored
 *    after the round-3 rewrite replaced them (reviewer round-5 WARN).
 *
 * 2. Round-3/#24692 predicate-level marker tests: the exact predicates the
 *    engines call at their close-outs —
 *    - budgetReportReached({started, budgetMs, pausedMs, stopped, now}) —
 *      the SQA/Founder report-stage predicate;
 *    - notRunIsBudgetCloseOut(notRun) + budgetRemainderMessage(count) —
 *      the QA close-out predicate and its pluralized message.
 *
 * Why predicate-level for the markers rather than driving the real engines:
 * the budget floors (MIN_CHILD_BUDGET_MS 60s, the 120s long-budget resume
 * floor) make a fast run unable to reach a past budgetEnd any other way —
 * an exhausted budget in a short test is unreachable, so the honest way to
 * cover the marker condition is to unit-test the exact predicate the
 * engines call, with injected `now`. The engines' wiring (one-line call
 * sites) is covered by app.test.js / daexec suites; the QA remainder
 * marker's shape is additionally covered against the detector below.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { engineOptions as qaOptions, runQaEngine } from '../qa/engine.js';
import { engineOptions as sqaOptions, runSqaEngine } from '../sqa/engine.js';
import { engineOptions as founderOptions, runFounderEngine } from '../founder/engine.js';
import { resolveRunBudgetMs, remainingBudgetMs, budgetReportReached, notRunIsBudgetCloseOut, budgetRemainderMessage, sessionTruncatedByBudget } from './budget.js';

test('budgetReportReached: true exactly when the report stage is reached after budget end (DAE F13 #24691 / #24692)', () => {
	const started = 1_000_000;
	const budgetMs = 60_000;
	// `now` one tick before budget end → false; one tick after → true.
	assert.equal(budgetReportReached({ started, budgetMs, now: started + budgetMs - 1 }), false);
	assert.equal(budgetReportReached({ started, budgetMs, now: started + budgetMs }), true);
	assert.equal(budgetReportReached({ started, budgetMs, now: started + budgetMs + 1 }), true);
	// Paused time extends the budget end.
	assert.equal(budgetReportReached({ started, budgetMs, pausedMs: 30_000, now: started + budgetMs }), false);
	assert.equal(budgetReportReached({ started, budgetMs, pausedMs: 30_000, now: started + budgetMs + 30_000 }), true);
	// Negative pausedMs is clamped, never shortens the budget.
	assert.equal(budgetReportReached({ started, budgetMs, pausedMs: -30_000, now: started + budgetMs }), true);
});

test('budgetReportReached: a user-stopped run never claims budget truncation (no false positive)', () => {
	const started = 1_000_000;
	// Stopped after budget end — the SQA/Founder engines pass stopped()
	// through; a stop is a stop, not budget truncation.
	assert.equal(budgetReportReached({ started, budgetMs: 60_000, now: started + 120_000, stopped: true }), false);
	// Invalid inputs degrade to false (never claim truncation on garbage).
	assert.equal(budgetReportReached({ started: NaN, budgetMs: 60_000 }), false);
	assert.equal(budgetReportReached({ started: 1_000, budgetMs: NaN }), false);
	assert.equal(budgetReportReached(undefined), false);
	assert.equal(budgetReportReached(null), false);
});

test('notRunIsBudgetCloseOut + budgetRemainderMessage: QA close-out predicate and pluralized marker (DAE F13 #24691 / #24692)', () => {
	const reason = 'The run time budget ended before this scenario ran.';
	const notRun = [
		{ id: 'page_audit:/', title: 'Page audits — /', state: 'not_executed', reason },
		{ id: 'forms:/login', title: 'Forms — /login', state: 'not_executed', reason: 'Skipped: not needed.' }
	];
	assert.equal(notRunIsBudgetCloseOut(notRun), true);
	assert.equal(budgetRemainderMessage(notRun.length), 'The remaining planned scenarios did not run: the run time budget ended.');
	// Singular.
	assert.equal(budgetRemainderMessage(1), 'The remaining planned scenario did not run: the run time budget ended.');
	// Generic not-run reasons do NOT count as budget close-out.
	const generic = [{ id: 'a', state: 'not_executed', reason: 'Stopped by the owner before this scenario ran.' }];
	assert.equal(notRunIsBudgetCloseOut(generic), false);
	// Invalid / empty input.
	assert.equal(notRunIsBudgetCloseOut([]), false);
	assert.equal(notRunIsBudgetCloseOut(undefined), false);
	assert.equal(budgetRemainderMessage(0), undefined);
	assert.equal(budgetRemainderMessage(-1), undefined);
	assert.equal(budgetRemainderMessage(undefined), undefined);
});

test('sessionTruncatedByBudget recognizes the three engine marker shapes (detector contract)', () => {
	// SQA / Founder report-stage marker.
	assert.equal(sessionTruncatedByBudget({ sqa: { limitations: [{ message: 'Assessment stages were skipped because the run time budget ended; the report covers the work completed until then.', affectsCoverage: true }] } }), true);
	assert.equal(sessionTruncatedByBudget({ founder: { limitations: [{ message: 'Review stages were skipped because the run time budget ended; the report covers the work completed until then.', affectsCoverage: true }] } }), true);
	// QA remainder marker.
	assert.equal(sessionTruncatedByBudget({ hybrid: { limitations: [{ message: 'The remaining planned scenarios did not run: the run time budget ended.', affectsCoverage: true }] } }), true);
	// Consumed by a continuation slice → no longer counts as truncated.
	assert.equal(sessionTruncatedByBudget({ hybrid: { limitations: [{ message: 'The remaining planned scenarios did not run: the run time budget ended.', affectsCoverage: true, consumedByContinuation: true }] } }), false);
	// Generic limitations never fire the detector.
	assert.equal(sessionTruncatedByBudget({ hybrid: { limitations: [{ message: '2 planned scenarios did not run (…).', affectsCoverage: true }] } }), false);
});
// --- DAE F13 Phase-2 engine-seam tests (restored from the e0655df
// version after the round-3 rewrite replaced them — reviewer round-5
// WARN; kept alongside the #24692 predicate tests, nothing deleted) ---

const FLOOR_MS = 60_000;


// --- clamp reduction (env-only path) ----------------------------------------

test('qa: default budget stays 25 min', () => {
	assert.equal(qaOptions({}).budgetMs, 25 * 60_000);
});

test('qa: QASE_QA_MAX_MINUTES=5 now honored (was clamped to 25)', () => {
	assert.equal(qaOptions({ QASE_QA_MAX_MINUTES: '5' }).budgetMs, 300_000);
	assert.equal(qaOptions({ QASE_QA_MAX_MINUTES: 5 }).budgetMs, 300_000);
});

test('qa: clamp boundaries — 4.9 floors to 5, 6 works, 120.1 caps at 120', () => {
	assert.equal(qaOptions({ QASE_QA_MAX_MINUTES: '4.9' }).budgetMs, 300_000);
	assert.equal(qaOptions({ QASE_QA_MAX_MINUTES: '6' }).budgetMs, 360_000);
	assert.equal(qaOptions({ QASE_QA_MAX_MINUTES: '120.1' }).budgetMs, 120 * 60_000);
});

test('sqa: default stays 30, min clamp lowered to 5', () => {
	assert.equal(sqaOptions({}).budgetMs, 30 * 60_000);
	assert.equal(sqaOptions({ QASE_SQA_MAX_MINUTES: '5' }).budgetMs, 300_000);
	assert.equal(sqaOptions({ QASE_SQA_MAX_MINUTES: '4' }).budgetMs, 300_000);
});

test('founder: default stays 30, min clamp lowered to 5', () => {
	assert.equal(founderOptions({}).budgetMs, 30 * 60_000);
	assert.equal(founderOptions({ QASE_FOUNDER_MAX_MINUTES: '7' }).budgetMs, 420_000);
	assert.equal(founderOptions({ QASE_FOUNDER_MAX_MINUTES: '3' }).budgetMs, 300_000);
});

// --- resolveRunBudgetMs: session override semantics (shared by all engines) --

test('resolveRunBudgetMs: session budget wins over env budget, 60s floor', () => {
	for (const envBudget of [25 * 60_000, 30 * 60_000, 300_000]) {
		assert.equal(resolveRunBudgetMs(envBudget, { executionBudgetMs: 300_000 }), 300_000);
		assert.equal(resolveRunBudgetMs(envBudget, { executionBudgetMs: '420000' }), 420_000);
		assert.equal(resolveRunBudgetMs(envBudget, { executionBudgetMs: 1_000 }), FLOOR_MS);
		assert.equal(resolveRunBudgetMs(envBudget, { executionBudgetMs: 30_000 }), FLOOR_MS);
		// Absent / garbage / NaN / negative → env default, never crash.
		assert.equal(resolveRunBudgetMs(envBudget, {}), envBudget);
		assert.equal(resolveRunBudgetMs(envBudget, null), envBudget);
		assert.equal(resolveRunBudgetMs(envBudget, undefined), envBudget);
		assert.equal(resolveRunBudgetMs(envBudget, { executionBudgetMs: 'garbage' }), envBudget);
		assert.equal(resolveRunBudgetMs(envBudget, { executionBudgetMs: NaN }), envBudget);
		assert.equal(resolveRunBudgetMs(envBudget, { executionBudgetMs: -5 }), envBudget);
	}
});

test('resolveRunBudgetMs: degenerate env budget falls back to the default target', () => {
	assert.equal(resolveRunBudgetMs(NaN, {}), 420_000);
	assert.equal(resolveRunBudgetMs(-1, {}), 420_000);
});

// --- remainingBudgetMs: the resume floor ------------------------------------

test('remainingBudgetMs: long budget keeps the 120s crash floor (unchanged)', () => {
	// 25-min default budget, 24.5 min elapsed → the original behavior, 120_000.
	assert.equal(remainingBudgetMs(1_500_000, 1_470_000), 120_000);
	// Fresh long run: full budget.
	assert.equal(remainingBudgetMs(1_500_000, 0), 1_500_000);
	// 10-min budget is still "long": exact remaining, floored at 120s only if lower.
	assert.equal(remainingBudgetMs(600_000, 500_000), 120_000);
});

test('remainingBudgetMs: short budget resumes with exact remaining, never inflated to 120s', () => {
	// 6-min budget: remaining 60s honored, not bumped to 120s.
	assert.equal(remainingBudgetMs(360_000, 300_000), 60_000);
	// 5-min budget: remaining 60s honored.
	assert.equal(remainingBudgetMs(300_000, 240_000), 60_000);
	// 90s budget: remaining 30s → 60s close-out allowance.
	assert.equal(remainingBudgetMs(90_000, 60_000), 60_000);
	// Fully / over-elapsed short budget: 60s close-out, never negative.
	assert.equal(remainingBudgetMs(300_000, 300_000), 60_000);
	assert.equal(remainingBudgetMs(300_000, 400_000), 60_000);
});

test('remainingBudgetMs: garbage inputs never crash', () => {
	assert.equal(remainingBudgetMs(NaN, 100), 60_000);
	assert.equal(remainingBudgetMs(-5, 100), 60_000);
	assert.equal(remainingBudgetMs(300_000, 'garbage'), 300_000);
	assert.equal(remainingBudgetMs(300_000, -50), 300_000);
});

// --- the real override path: engines complete normally with a budget override --
// A session without a targetUrl exits via the awaiting_input path AFTER the
// options block (including the override) executes — proving the override is
// on every engine's hot path without crashing, and the guard order is intact.

function stubRunStore() {
	const calls = [];
	return {
		calls,
		addMessage: async msg => { calls.push(['message', msg]); },
		setStatus: async (session, status, detail) => { calls.push(['status', status, detail]); session.status = status; },
		commit: async (session, event, payload) => { calls.push(['commit', event]); }
	};
}

test('qa: runQaEngine with executionBudgetMs present completes the early-exit path cleanly', async () => {
	const session = { id: 's1', mode: 'qa', executionBudgetMs: 300_000 };
	await runQaEngine({ session, runStore: stubRunStore(), record: {}, signal: undefined, env: {} });
	assert.equal(session.status, 'awaiting_input');
});

test('sqa: runSqaEngine with executionBudgetMs present completes the early-exit path cleanly', async () => {
	const session = { id: 's2', mode: 'sqa', executionBudgetMs: 420_000 };
	await runSqaEngine({ session, runStore: stubRunStore(), record: {}, signal: undefined, env: {} });
	assert.equal(session.status, 'awaiting_input');
});

test('founder: runFounderEngine with executionBudgetMs present completes the early-exit path cleanly', async () => {
	const session = { id: 's3', mode: 'founder', executionBudgetMs: 420_000 };
	await runFounderEngine({ session, runStore: stubRunStore(), record: {}, signal: undefined, env: {} });
	assert.equal(session.status, 'awaiting_input');
});

test('qa: garbage executionBudgetMs also completes cleanly (no crash)', async () => {
	const session = { id: 's4', mode: 'qa', executionBudgetMs: 'not-a-number' };
	await runQaEngine({ session, runStore: stubRunStore(), record: {}, signal: undefined, env: {} });
	assert.equal(session.status, 'awaiting_input');
});

// --- end of file ---
