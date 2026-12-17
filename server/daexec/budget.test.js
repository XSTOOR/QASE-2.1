/**
 * DAE F13 (#24691) Phase 1 — budget scheduler unit tests.
 * Pure functions: allocation math, clamps, env parsing, truncation order.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	readBudgetConfig, computeBudget, complexityWeight, truncationOrder,
	sessionTruncatedByBudget, continuationDecision, openContinuationSlice, alreadyPublished,
	DEFAULT_TARGET_MS, BUDGET_MIN_MS, BUDGET_MAX_MS, MIN_CHILD_BUDGET_MS,
	COMPLEXITY_SATURATION_PAGES, MAX_COMPLEXITY_WEIGHT
} from './budget.js';

const CHILDREN = mode => ([
	{ mode: 'qa', siteOrigin: 'https://a.example' },
	{ mode: 'sqa', siteOrigin: 'https://a.example' },
	{ mode: 'founder', siteOrigin: 'https://a.example' }
].slice(0, mode ?? 3));

// --- readBudgetConfig -------------------------------------------------------

test('readBudgetConfig: defaults when env empty', () => {
	assert.deepEqual(readBudgetConfig({}), { targetMs: DEFAULT_TARGET_MS, asyncContinuation: true });
	assert.deepEqual(readBudgetConfig(undefined), { targetMs: DEFAULT_TARGET_MS, asyncContinuation: true });
	assert.equal(DEFAULT_TARGET_MS, 420_000);
});

test('readBudgetConfig: valid target honored', () => {
	assert.equal(readBudgetConfig({ QASE_EXECUTION_BUDGET_MS: '300000' }).targetMs, 300_000);
	assert.equal(readBudgetConfig({ QASE_EXECUTION_BUDGET_MS: 300000 }).targetMs, 300_000);
});

test('readBudgetConfig: out-of-range and garbage clamped, never thrown', () => {
	assert.equal(readBudgetConfig({ QASE_EXECUTION_BUDGET_MS: '-5' }).targetMs, BUDGET_MIN_MS);
	assert.equal(readBudgetConfig({ QASE_EXECUTION_BUDGET_MS: '999999999' }).targetMs, BUDGET_MAX_MS);
	assert.equal(readBudgetConfig({ QASE_EXECUTION_BUDGET_MS: 'abc' }).targetMs, DEFAULT_TARGET_MS);
	assert.equal(readBudgetConfig({ QASE_EXECUTION_BUDGET_MS: '' }).targetMs, DEFAULT_TARGET_MS);
	// 5-minute band is representable.
	assert.equal(readBudgetConfig({ QASE_EXECUTION_BUDGET_MS: '300000' }).targetMs, 300_000);
});

test('readBudgetConfig: async continuation off switches', () => {
	for (const value of ['0', 'false', 'off', 'no', 'disabled', 'FALSE']) {
		assert.equal(readBudgetConfig({ QASE_EXECUTION_ASYNC_CONTINUATION: value }).asyncContinuation, false, `value ${value}`);
	}
	assert.equal(readBudgetConfig({ QASE_EXECUTION_ASYNC_CONTINUATION: '1' }).asyncContinuation, true);
	assert.equal(readBudgetConfig({ QASE_EXECUTION_ASYNC_CONTINUATION: '' }).asyncContinuation, true);
	assert.equal(readBudgetConfig({}).asyncContinuation, true);
});

// --- computeBudget ----------------------------------------------------------

test('computeBudget: zero children → empty, no throw', () => {
	const result = computeBudget({ targetMs: 420_000, children: [] });
	assert.deepEqual(result.allocations, []);
	assert.equal(result.sumMs, 0);
	assert.equal(result.overcommitted, false);
});

test('computeBudget: non-array children → empty, no throw', () => {
	const result = computeBudget({ targetMs: 420_000, children: 'nope' });
	assert.deepEqual(result.allocations, []);
	assert.equal(result.sumMs, 0);
});

test('computeBudget: one child gets the whole target', () => {
	const result = computeBudget({ targetMs: 420_000, children: CHILDREN(1) });
	assert.equal(result.children[0].budgetMs, 420_000);
	assert.equal(result.sumMs, 420_000);
	assert.equal(result.overcommitted, false);
});

test('computeBudget: 3 equal children split the target within bounds', () => {
	const result = computeBudget({ targetMs: 420_000, children: CHILDREN(3) });
	assert.equal(result.children.length, 3);
	for (const child of result.children) {
		assert.ok(Number.isFinite(child.budgetMs));
		assert.ok(child.budgetMs >= MIN_CHILD_BUDGET_MS, 'floor');
		assert.ok(child.budgetMs <= 420_000, 'no child above target');
	}
	assert.ok(result.sumMs <= 420_000, 'sum within target');
	assert.equal(result.overcommitted, false);
	// Roughly equal thirds (140_000 each).
	assert.ok(result.children.every(child => Math.abs(child.budgetMs - 140_000) <= 1_000));
});

test('computeBudget: complexity weighting raises the complex child, capped', () => {
	const simple = { mode: 'qa', siteOrigin: 'https://a.example' };
	const complex = { mode: 'qa', siteOrigin: 'https://b.example', complexity: COMPLEXITY_SATURATION_PAGES };
	const result = computeBudget({ targetMs: 420_000, children: [simple, complex] });
	// weight 1 vs 2 → 1/3 vs 2/3 of target (returned copies, inputs untouched).
	assert.equal(result.children[1].budgetMs, Math.round(420_000 * 2 / 3));
	assert.equal(result.children[0].budgetMs, Math.round(420_000 * 1 / 3));
	assert.equal(complex.budgetMs, undefined, 'input not mutated');
	assert.ok(result.children[1].budgetMs > result.children[0].budgetMs);
	assert.ok(result.children[1].budgetMs / result.children[0].budgetMs <= MAX_COMPLEXITY_WEIGHT + 1e-9, 'ratio capped');
});

test('computeBudget: complexity map by siteOrigin and by mode:site', () => {
	const children = [
		{ mode: 'qa', siteOrigin: 'https://a.example' },
		{ mode: 'sqa', siteOrigin: 'https://b.example' }
	];
	const bySite = computeBudget({ targetMs: 420_000, children, complexity: { 'https://b.example': COMPLEXITY_SATURATION_PAGES } });
	assert.ok(bySite.children[1].budgetMs > bySite.children[0].budgetMs);
	const byPair = computeBudget({ targetMs: 420_000, children, complexity: { 'sqa:https://b.example': COMPLEXITY_SATURATION_PAGES } });
	assert.ok(byPair.children[1].budgetMs > byPair.children[0].budgetMs);
	// Unknown/zero complexity → equal split.
	const unknown = computeBudget({ targetMs: 420_000, children, complexity: { 'https://c.example': 99 } });
	assert.ok(Math.abs(unknown.children[0].budgetMs - unknown.children[1].budgetMs) <= 1);
});

test('computeBudget: tiny target below floor count → floors, flagged overcommitted, no NaN', () => {
	const result = computeBudget({ targetMs: 90_000, children: CHILDREN(3) });
	for (const child of result.children) assert.equal(child.budgetMs, MIN_CHILD_BUDGET_MS);
	assert.equal(result.sumMs, 180_000);
	assert.equal(result.overcommitted, true);
	assert.ok(result.children.every(child => Number.isFinite(child.budgetMs)));
});

test('computeBudget: malformed target falls back to default', () => {
	assert.equal(computeBudget({ targetMs: NaN, children: CHILDREN(2) }).targetMs, DEFAULT_TARGET_MS);
	assert.equal(computeBudget({ targetMs: 'garbage', children: CHILDREN(2) }).targetMs, DEFAULT_TARGET_MS);
	assert.equal(computeBudget({}).targetMs, DEFAULT_TARGET_MS);
});

test('complexityWeight: boundaries', () => {
	assert.equal(complexityWeight(0), 1);
	assert.equal(complexityWeight(undefined), 1);
	assert.equal(complexityWeight(NaN), 1);
	assert.equal(complexityWeight(COMPLEXITY_SATURATION_PAGES), MAX_COMPLEXITY_WEIGHT);
	assert.equal(complexityWeight(9999), MAX_COMPLEXITY_WEIGHT);
	assert.ok(complexityWeight(25) > 1 && complexityWeight(25) < MAX_COMPLEXITY_WEIGHT);
	assert.equal(complexityWeight(-10), 1);
});

// --- truncationOrder --------------------------------------------------------

test('truncationOrder: empty and single pass through', () => {
	assert.deepEqual(truncationOrder([]), []);
	assert.deepEqual(truncationOrder(['https://x.test/']), ['https://x.test/']);
	assert.deepEqual(truncationOrder(undefined), []);
});

test('truncationOrder: auth and forms first, remaining last, ties stable', () => {
	const urls = [
		'https://x.test/about',
		'https://x.test/login',
		'https://x.test/',
		'https://x.test/feedback',
		'https://x.test/api/health',
		'https://x.test/pricing'
	];
	const ordered = truncationOrder(urls);
	assert.equal(ordered[0], 'https://x.test/login');
	assert.equal(ordered[1], 'https://x.test/feedback');
	assert.equal(ordered[2], 'https://x.test/');
	assert.ok(ordered.indexOf('https://x.test/about') > ordered.indexOf('https://x.test/'));
	assert.ok(ordered.indexOf('https://x.test/api/health') > ordered.indexOf('https://x.test/feedback'));
	assert.equal(ordered.length, urls.length);
	// 'about' and 'pricing' both bucket 'remaining' → original relative order kept.
	assert.ok(ordered.indexOf('https://x.test/about') < ordered.indexOf('https://x.test/pricing'));
});

test('truncationOrder: garbage urls do not crash', () => {
	const ordered = truncationOrder(['not-a-url', 'https://x.test/login']);
	assert.equal(ordered[0], 'https://x.test/login');
	assert.equal(ordered.length, 2);
});

test('truncationOrder: does not mutate the input array', () => {
	const urls = ['https://x.test/pricing', 'https://x.test/login'];
	const copy = [...urls];
	truncationOrder(urls);
	assert.deepEqual(urls, copy);
});

// DAE F13 Phase 4 — sessionTruncatedByBudget / continuationDecision.

test('sessionTruncatedByBudget: detects TIME-budget limitations in each engine state', () => {
	assert.equal(sessionTruncatedByBudget({ hybrid: { limitations: [{ phase: 'execute', message: 'Execute was skipped because the run time budget was reached.' }] } }), true);
	assert.equal(sessionTruncatedByBudget({ hybrid: { limitations: [{ phase: 'execute', message: 'The remaining planned scenarios did not run: the run time budget ended.' }] } }), true);
	assert.equal(sessionTruncatedByBudget({ sqa: { limitations: [{ phase: 'test', message: '5 requirements could not be tested in the time available: 2.1, 2.2.' }] } }), true);
	assert.equal(sessionTruncatedByBudget({ founder: { limitations: [{ phase: 'journeys', message: '3 journeys not walked in the time available.' }] } }), true);
	assert.equal(sessionTruncatedByBudget({ sqa: { limitations: [{ phase: 'test', message: 'Assessment stages were skipped because the run time budget ended.' }] } }), true);
	assert.equal(sessionTruncatedByBudget({ founder: { limitations: [{ phase: 'journeys', message: 'Review stages were skipped because the run time budget ended.' }] } }), true);
	// Non-time limitations → false. Critically: the PAGE budget (crawl cap)
	// and the CALL budget (reasoner cap) are ordinary limits, NOT time
	// truncation — matching them caused spurious continuations (round 3).
	assert.equal(sessionTruncatedByBudget({ hybrid: { limitations: [{ phase: 'discover', message: 'Crawl priority loop stopped at the page budget with 5 discovered page(s) not yet audited.' }] } }), false);
	assert.equal(sessionTruncatedByBudget({ hybrid: { limitations: [{ phase: 'execute', message: 'AI journey "checkout" was not run: the reasoning-model call budget is nearly used (3/10).' }] } }), false);
	assert.equal(sessionTruncatedByBudget({ hybrid: { limitations: [{ phase: 'execute', message: 'AI visual review was unavailable (reasoning model error: call budget 3/10 reached).' }] } }), false);
	assert.equal(sessionTruncatedByBudget({ hybrid: { limitations: [{ phase: 'execute', message: 'Execute did not complete: network error' }] } }), false);
	// Consumed-by-continuation limitations no longer count (completion exit).
	assert.equal(sessionTruncatedByBudget({ hybrid: { limitations: [{ phase: 'execute', message: 'Execute was skipped because the run time budget was reached.', consumedByContinuation: true }] } }), false);
	// Absent shapes → false, never a throw.
	assert.equal(sessionTruncatedByBudget(null), false);
	assert.equal(sessionTruncatedByBudget({}), false);
	assert.equal(sessionTruncatedByBudget({ hybrid: { limitations: 'garbage' } }), false);
});

test('continuationDecision: bounded, gated by config, budget passed through', () => {
	// Happy path: truncated + continuation enabled → continues, same budget.
	let decision = continuationDecision({ truncated: true, continuation: true, attempt: 1, budgetMs: 105_000 });
	assert.deepEqual(decision, { continues: true, budgetMs: 105_000 });
	// Bounded: attempt 4 (MAX_CONTINUATIONS=3) → stops.
	decision = continuationDecision({ truncated: true, continuation: true, attempt: 4, budgetMs: 105_000 });
	assert.equal(decision.continues, false);
	// Attempt 3 (the last allowed) → continues.
	decision = continuationDecision({ truncated: true, continuation: true, attempt: 3, budgetMs: 105_000 });
	assert.equal(decision.continues, true);
	// Continuation disabled via env → never continues.
	decision = continuationDecision({ truncated: true, continuation: false, attempt: 1, budgetMs: 105_000 });
	assert.equal(decision.continues, false);
	// Not truncated → no continuation (a clean child is never relaunched).
	decision = continuationDecision({ truncated: false, continuation: true, attempt: 1, budgetMs: 105_000 });
	assert.equal(decision.continues, false);
	// Garbage budget → null, never NaN.
	decision = continuationDecision({ truncated: true, continuation: true, attempt: 1, budgetMs: 'junk' });
	assert.deepEqual(decision, { continues: true, budgetMs: null });
});

// --- DAE F13 round-4 (reviewer FAIL 1 & 2): the continuation must resume
// the queued work, not re-publish --------------------------------------------
//
// Round-4 reviewer findings: (1) QA's execute stage ends 'done' when the
// budget expires MID-LOOP, so the stage guard blocked the re-queued
// scenarios on relaunch — the continuation only re-ran triage/publish and
// appended duplicate-UUID findings; (2) SQA/Founder mark unrun stages
// 'skipped' with detail 'Not reached', which the reopen matcher ignored —
// those modes resumed NOTHING. These tests pin the reopen semantics.

test('openContinuationSlice round-4: QA mid-execute exhaustion reopens the done execute stage (reviewer FAIL 1)', () => {
	// The REAL mid-execute truncation shape: the execute loop broke on the
	// deadline, the stage body returned its summary, stage() marked it DONE.
	const qaSession = {
		id: 'qa-mid', mode: 'qa',
		report: { partial: true },
		hybrid: {
			elapsedMs: 300_000,
			phases: {
				observe: { status: 'done' },
				execute: { status: 'done', detail: '2 scenarios run (1 passed, 1 with possible issues)' }
			},
			plan: { scenarios: [
				{ id: 's1', state: 'passed' },
				{ id: 's2', state: 'not_executed', reason: 'The run time budget ended before this scenario ran.' },
				{ id: 's3', state: 'not_executed', reason: 'The run time budget ended before this scenario ran.' }
			] },
			limitations: [{ phase: 'execute', message: 'The remaining planned scenarios did not run: the run time budget ended.' }]
		}
	};
	openContinuationSlice(qaSession);
	// The re-queued scenarios are pending AND the execute stage is reopened —
	// the stage guard no longer blocks the relaunch from running them.
	assert.equal(qaSession.hybrid.phases.execute.status, 'pending', 'done execute stage reopened when scenarios were re-queued');
	assert.equal(qaSession.hybrid.plan.scenarios[1].state, 'pending');
	assert.equal(qaSession.hybrid.plan.scenarios[2].state, 'pending');
	// Next truncation check sees a consumed marker (completion exit holds).
	assert.equal(sessionTruncatedByBudget(qaSession), false);
});

test('openContinuationSlice round-4: a fully-done execute stage with NO re-queued scenarios stays done', () => {
	const qaSession = {
		id: 'qa-clean', mode: 'qa',
		report: { partial: true },
		hybrid: {
			phases: { observe: { status: 'done' }, execute: { status: 'done', detail: 'all scenarios run' } },
			plan: { scenarios: [{ id: 's1', state: 'passed' }] },
			limitations: [{ phase: 'execute', message: 'The remaining planned scenarios did not run: the run time budget ended.' }]
		}
	};
	openContinuationSlice(qaSession);
	// Nothing was re-queued → the done stage is never reopened (no spurious
	// re-run of completed work).
	assert.equal(qaSession.hybrid.phases.execute.status, 'done');
});

test('openContinuationSlice round-4: SQA/Founder "Not reached" stages reopen when a live time-budget marker exists (reviewer FAIL 2)', () => {
	const sqaSession = {
		id: 'sqa-1', mode: 'sqa',
		report: { partial: true },
		sqa: {
			elapsedMs: 200_000,
			phases: {
				open: { status: 'done' },
				signin: { status: 'done' },
				identify: { status: 'done' },
				research: { status: 'skipped', detail: 'Not reached' },
				requirements: { status: 'skipped', detail: 'Not reached' }
			},
			limitations: [{ phase: 'research', message: 'Assessment stages were skipped because the run time budget ended; the report covers the work completed until then.', affectsCoverage: true }]
		}
	};
	openContinuationSlice(sqaSession);
	assert.equal(sqaSession.sqa.phases.research.status, 'pending', '"Not reached" budget-skipped stage reopened');
	assert.equal(sqaSession.sqa.phases.requirements.status, 'pending', '"Not reached" budget-skipped stage reopened');
	// Done stages stay done.
	assert.equal(sqaSession.sqa.phases.open.status, 'done');

	// WITHOUT a live time-budget marker, 'Not reached' stays closed (the
	// truncation cause is unknown — user stop, error — never reopened).
	const quiet = {
		id: 'sqa-2', mode: 'sqa',
		report: { partial: true },
		sqa: {
			phases: { research: { status: 'skipped', detail: 'Not reached' } },
			limitations: [{ message: 'Something unrelated happened.' }]
		}
	};
	openContinuationSlice(quiet);
	assert.equal(quiet.sqa.phases.research.status, 'skipped', 'no live marker → Not reached stays closed');

	// With only a CONSUMED marker (already continued once) → stays closed.
	const consumed = {
		id: 'sqa-3', mode: 'sqa',
		report: { partial: true },
		sqa: {
			phases: { research: { status: 'skipped', detail: 'Not reached' } },
			limitations: [{ message: 'Assessment stages were skipped because the run time budget ended; the report covers the work completed until then.', consumedByContinuation: true }]
		}
	};
	openContinuationSlice(consumed);
	assert.equal(consumed.sqa.phases.research.status, 'skipped', 'consumed marker → Not reached stays closed');

	// User-stopped detail is NEVER reopened even with a live marker present
	// (a stop is a stop — the engines gate the marker on !stopped(), but this
	// is defense in depth).
	const stoppedShape = {
		id: 'sqa-4', mode: 'sqa',
		report: { partial: true },
		sqa: {
			phases: { research: { status: 'skipped', detail: 'Stopped by user' } },
			limitations: [{ message: 'Assessment stages were skipped because the run time budget ended; the report covers the work completed until then.' }]
		}
	};
	openContinuationSlice(stoppedShape);
	assert.equal(stoppedShape.sqa.phases.research.status, 'skipped', 'user-stopped stage never reopened');
});

test('openContinuationSlice round-4: QA "Not reached" stages are NOT reopened by the SQA rule (mode separation)', () => {
	// QA's close-out also writes 'Not reached' for stages never entered, but
	// QA truncation detection uses the plan remainder + budget-detail stage
	// skip paths — applying the SQA 'Not reached' rule to QA would reopen
	// stages skipped for OTHER reasons. The hybrid shape passes notReached: false.
	const qaSession = {
		id: 'qa-nr', mode: 'qa',
		report: { partial: true },
		hybrid: {
			phases: { discover: { status: 'skipped', detail: 'Not reached' } },
			limitations: [{ message: 'The remaining planned scenarios did not run: the run time budget ended.' }]
		}
	};
	openContinuationSlice(qaSession);
	assert.equal(qaSession.hybrid.phases.discover.status, 'skipped', 'QA Not-reached stage not reopened by the SQA rule');
});

// --- DAE F13 round-4 (reviewer FAIL 1, duplicate findings): relaunch
// triage must not re-publish candidates the truncated slice already
// published ---------------------------------------------------------------
test('alreadyPublished: fingerprint match → already published; fresh candidate → not (DAE F13 #24691)', () => {
	const published = [{ id: 'f1', fingerprint: 'abc123', title: 'Broken nav', selector: '#nav', url: 'https://a.example/' }];
	assert.equal(alreadyPublished({ fingerprint: 'abc123' }, published), true, 'same fingerprint already published');
	assert.equal(alreadyPublished({ fingerprint: 'xyz789' }, published), false, 'fresh fingerprint not published');
	assert.equal(alreadyPublished({ fingerprint: 'abc123' }, []), false, 'nothing published yet');
	assert.equal(alreadyPublished({ fingerprint: 'abc123' }, null), false, 'null findings list');
	assert.equal(alreadyPublished(null, published), false, 'null candidate never matches');
});

test('alreadyPublished: fingerprint-less legacy candidates fall back to the structural match', () => {
	const published = [{ title: 'Broken nav', selector: '#nav', url: 'https://a.example/' }];
	assert.equal(alreadyPublished({ title: 'Broken nav', selector: '#nav', url: 'https://a.example/' }, published), true, 'structural triple matches');
	assert.equal(alreadyPublished({ title: 'Broken nav', selector: '#nav', url: 'https://other.example/' }, published), false, 'different URL → different finding');
	assert.equal(alreadyPublished({ title: 'Other title', selector: '#nav', url: 'https://a.example/' }, published), false, 'different title → different finding');
});
