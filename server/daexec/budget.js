/**
 * DAE F13 (#24691): execution budget scheduler — pure math, no I/O.
 *
 * The unified execution controller (daexec/controller.js) uses this to hit
 * the 5–7 minute target: one parent budget is split across the planned
 * child runs (mode × site), weighted by per-site complexity from the
 * persistent page inventory (DAE F1). Everything here is deterministic and
 * side-effect free so it is fully unit-testable and safe to call per child
 * launch.
 *
 * Honesty rules:
 *   - Allocations are MAXIMA, not a wall-clock guarantee (children within a
 *     site run sequentially; sites may overlap — the controller reports
 *     measured reality, never this math, as the actual duration).
 *   - A target too small for the per-child floor never throws: children get
 *     the floor and the result is flagged overcommitted so the report can
 *     say the target was unachievable instead of silently lying.
 */

import { pagePriority } from '../qa/crawlLoop.js';

/** Configurable band: 60s floor, 1h ceiling, 7-minute default target. */
export const BUDGET_MIN_MS = 60_000;
export const BUDGET_MAX_MS = 3_600_000;
export const DEFAULT_TARGET_MS = 420_000; // 7 minutes — the top of the 5–7 min band.

/** No child gets less than 60s of engine budget — a shorter slice cannot
 *  complete even the observe+publish stages honestly. */
export const MIN_CHILD_BUDGET_MS = 60_000;

/** Complexity weighting: pageCount pages of headroom add up to this much
 *  extra share. A site with >= COMPLEXITY_SATURATION_PAGES inventories pages
 *  gets the full 2x weight; smaller inventories scale linearly. Capped so a
 *  huge crawl cannot starve the other children. */
export const COMPLEXITY_SATURATION_PAGES = 50;

/**
 * DAE F13 Phase 2: per-run budget override, shared by all three engines.
 * A session-scoped budget (session.executionBudgetMs — set by the unified
 * execution controller from computeBudget) takes precedence over the
 * env-derived engine budget. Clamped to a 60s floor; NaN/negative/garbage
 * values fall back to the env budget so a bad value can never crash or
 * degenerate a run. `engineBudgetMs` is the env-derived budget (already in
 * ms); `session` is the run session (may be null/undefined).
 */
export function resolveRunBudgetMs(engineBudgetMs, session) {
	const override = Number(session?.executionBudgetMs);
	if (Number.isFinite(override) && override > 0) return Math.max(MIN_CHILD_BUDGET_MS, Math.round(override));
	const base = Number(engineBudgetMs);
	return Number.isFinite(base) && base > 0 ? Math.round(base) : DEFAULT_TARGET_MS;
}

/**
 * DAE F13 Phase 2: remaining budget on resume. Long budgets (>= 10 min)
 * keep the original 120s crash floor byte-for-byte — default standalone
 * runs are unchanged. Short budgets (the F13 5–7 minute class, from env or
 * the session override) resume with their EXACT remaining time plus a 60s
 * close-out allowance so a truncated run is never silently handed two
 * extra minutes — and never goes negative.
 */
export function remainingBudgetMs(budgetMs, elapsedBeforeMs = 0) {
	const budget = Number(budgetMs);
	const elapsed = Number.isFinite(Number(elapsedBeforeMs)) ? Math.max(0, Number(elapsedBeforeMs)) : 0;
	if (!Number.isFinite(budget) || budget <= 0) return MIN_CHILD_BUDGET_MS;
	return budget >= 600_000 ? Math.max(120_000, budget - elapsed) : Math.max(MIN_CHILD_BUDGET_MS, budget - elapsed);
}
export const MAX_COMPLEXITY_WEIGHT = 2;

const FALSY_STRINGS = new Set(['0', 'false', 'off', 'no', 'disabled']);

function clampNumber(value, min, max, fallback) {
	const parsed = typeof value === 'number' ? value : Number(value);
	if (!Number.isFinite(parsed)) return fallback;
	return Math.min(max, Math.max(min, parsed));
}

/**
 * Read the budget scheduler configuration from an env-like object.
 *
 *   QASE_EXECUTION_BUDGET_MS      target wall-clock for a unified execution
 *                                 (default 420_000 = 7 min, clamp 60_000–3_600_000).
 *   QASE_EXECUTION_ASYNC_CONTINUATION
 *                                 '0'/'false'/'off'/'no'/'disabled' disables
 *                                 background continuation of truncated work
 *                                 (default enabled).
 *
 * Malformed values never throw — they fall back to defaults, like the
 * engines' positive() reads.
 */
export function readBudgetConfig(env = process.env) {
	const raw = env?.QASE_EXECUTION_BUDGET_MS;
	// An explicitly empty string means "unset" (env-file convention), not zero.
	const unset = raw === undefined || raw === null || String(raw).trim() === '';
	const targetMs = unset ? DEFAULT_TARGET_MS : clampNumber(raw, BUDGET_MIN_MS, BUDGET_MAX_MS, DEFAULT_TARGET_MS);
	const rawContinuation = env?.QASE_EXECUTION_ASYNC_CONTINUATION;
	const asyncContinuation = rawContinuation === undefined || rawContinuation === null
		? true
		: !FALSY_STRINGS.has(String(rawContinuation).trim().toLowerCase());
	return { targetMs, asyncContinuation };
}

/**
 * Complexity weight for one child: 1 (unknown/empty inventory) up to
 * MAX_COMPLEXITY_WEIGHT (>= COMPLEXITY_SATURATION_PAGES pages).
 */
export function complexityWeight(pageCount) {
	const pages = Number(pageCount);
	if (!Number.isFinite(pages) || pages <= 0) return 1;
	const factor = Math.min(1, Math.max(0, pages / COMPLEXITY_SATURATION_PAGES));
	return 1 + factor * (MAX_COMPLEXITY_WEIGHT - 1);
}

/**
 * Split one execution target across the planned children.
 *
 * `children`: array of descriptors — at minimum `{ mode, siteOrigin }`;
 * each may carry `complexity` (page-inventory count) directly, otherwise
 * the `complexity` map (keyed by siteOrigin, or by `${mode}:${siteOrigin}`)
 * is consulted. Unknown → equal share.
 *
 * Returns the SAME descriptor objects (in order) each extended with
 * `budgetMs`, plus:
 *   - allocations: [{ mode, siteOrigin, engine?, device?, budgetMs }] mirror
 *     (combo fields pass through when the descriptors carry them, #24692)
 *   - sumMs: total allocated (may exceed targetMs when overcommitted)
 *   - overcommitted: true when floors pushed the sum past targetMs
 */
export function computeBudget({ targetMs, children = [], complexity } = {}) {
	const target = Number.isFinite(targetMs) && targetMs > 0 ? targetMs : DEFAULT_TARGET_MS;
	if (!Array.isArray(children) || children.length === 0) {
		return { children: [], allocations: [], sumMs: 0, overcommitted: false, targetMs: target };
	}
	const complexityFor = child => {
		if (child && typeof child.complexity === 'number' && Number.isFinite(child.complexity)) return child.complexity;
		if (complexity && typeof complexity === 'object') {
			const key = child?.siteOrigin;
			const bySite = complexity[key];
			if (Number.isFinite(bySite)) return bySite;
			const byPair = complexity[`${child?.mode}:${child?.siteOrigin}`];
			if (Number.isFinite(byPair)) return byPair;
		}
		return 0;
	};
	const weights = children.map(child => complexityWeight(complexityFor(child)));
	const totalWeight = weights.reduce((sum, weight) => sum + weight, 0) || 1;
	// Floor first, then the weighted share — a floor child may end up above
	// its share, which is exactly the overcommitted case we report honestly.
	let sumMs = 0;
	const allocations = children.map((child, index) => {
		const share = target * weights[index] / totalWeight;
		const budgetMs = Math.max(MIN_CHILD_BUDGET_MS, Math.round(share));
		sumMs += budgetMs;
		// DAE #24692: descriptors may carry engine/device (the fan-out combo
		// axis) — pass them through so the controller's composite lookup key
		// (mode:siteOrigin:engine:device) matches. Extra descriptor fields
		// (engine, device, complexity...) ride along harmlessly.
		return { mode: child?.mode, siteOrigin: child?.siteOrigin, ...(child?.engine !== undefined ? { engine: child.engine } : {}), ...(child?.device !== undefined ? { device: child.device } : {}), budgetMs };
	});
	const result = {
		children: children.map((child, index) => ({ ...child, budgetMs: allocations[index].budgetMs })),
		allocations,
		sumMs,
		overcommitted: sumMs > target,
		targetMs: target
	};
	return result;
}

/**
 * DAE F13 Phase 4: detect a budget-truncated child from its live session.
 *
 * The matcher is TIME-budget-specific by construction (reviewer round-3
 * FAIL: a bare 'budget' substring also matched the crawl page budget and
 * the reasoner CALL budget — ordinary caps, not time truncation — causing
 * spurious continuations on completely healthy runs). It matches exactly:
 *   - QA: 'run time budget was reached' / 'run time budget ended' /
 *     'stopped at the time budget' (crawl deadline) / 'out of time'
 *   - SQA: 'could not be tested in the time available'
 *   - Founder: 'not walked in the time available'
 * and explicitly NOT 'page budget', 'call budget', 'out of time before its
 * first step' (journey-level), or reasoner-unavailable messages.
 * Only QA/SQA/Founder session shapes are inspected; anything else → false
 * (never a false continuation).
 */
const TIME_BUDGET_PATTERNS = [
	/run time budget (?:was reached|ended)/i,
	/stopped at the time budget/i,
	/could not be tested in the time available/i,
	/not walked in the time available/i
];
const NON_TIME_BUDGET = [/page budget/i, /call budget/i, /reasoning model was unavailable/i];

function isTimeBudgetLimitation(message) {
	if (typeof message !== 'string') return false;
	if (NON_TIME_BUDGET.some(pattern => pattern.test(message))) return false;
	return TIME_BUDGET_PATTERNS.some(pattern => pattern.test(message));
}

export function sessionTruncatedByBudget(session) {
	const limitations = session?.hybrid?.limitations ?? session?.sqa?.limitations ?? session?.founder?.limitations;
	if (!Array.isArray(limitations)) return false;
	return limitations.some(item => !item?.consumedByContinuation && isTimeBudgetLimitation(item?.message));
}

/**
 * DAE F13 round-3 / #24692: the exact predicate the SQA, Founder and QA
 * engines apply at their report stage to decide whether the TIME-budget
 * marker ("…stages were skipped because the run time budget ended…") is
 * emitted. Extracted so the engine call sites stay one-liners and the
 * marker condition is unit-testable without a >60s real run (the budget
 * floors — MIN_CHILD_BUDGET_MS 60s, the 120s long-budget resume floor —
 * mean a fast run can never reach a past budgetEnd any other way).
 *
 * `now` is injectable for tests; engines pass nothing and use Date.now().
 * A run stopped by the user never claims budget truncation — callers
 * already gate on !stopped(), the helper double-checks via `stopped`.
 */
export function budgetReportReached(input) {
	if (!input || typeof input !== 'object') return false;
	const { started, budgetMs, pausedMs = 0, now = Date.now(), stopped = false } = input;
	const start = Number(started);
	const budget = Number(budgetMs);
	if (!Number.isFinite(start) || !Number.isFinite(budget)) return false;
	if (stopped) return false;
	return now >= start + budget + (Number.isFinite(Number(pausedMs)) ? Math.max(0, Number(pausedMs)) : 0);
}

/**
 * DAE F13 round-3 / #24692: the QA close-out remainder marker text —
 * emitted when not-run scenarios carry the budget reason. Pluralization
 * mirrors the engine call site exactly.
 */
export function budgetRemainderMessage(notRunCount) {
	const count = Number(notRunCount);
	if (!Number.isInteger(count) || count < 1) return undefined;
	return `${count === 1 ? 'The remaining planned scenario did' : 'The remaining planned scenarios did'} not run: the run time budget ended.`;
}

/**
 * DAE F13 round-3 / #24692: the QA close-out predicate — true when any
 * not-run scenario carries the time-budget reason. The engine applies
 * this to its notRun list before emitting the remainder marker.
 */
export function notRunIsBudgetCloseOut(notRun) {
	return Array.isArray(notRun) && notRun.some(item => typeof item?.reason === 'string' && /run time budget ended/i.test(item.reason));
}


/**
 * DAE F13 Phase 4: open a fresh continuation slice on a truncated child's
 * session so the engine relaunch does REAL work instead of short-circuiting.
 *
 * Two contracts must hold:
 *
 * 1. POSTGRES IDENTITY. The unified execution path is postgres-only, and the
 *    postgres runStore enforces object identity on commit —
 *    `sessions.get(session.id) !== session` throws ("Cannot persist a run
 *    outside the selected tenant and project"). A continuation therefore
 *    MUST mutate the registered session object IN PLACE, never hand the
 *    engine a copy (reviewer round-2 FAIL 1: a copy errored every
 *    continuation on the production path).
 *
 * 2. REAL RESUME. On truncation the engines' honest close-out TERMINALIZES
 *    the remaining work: QA's closeOutPlan marks pending scenarios
 *    not_executed (terminal — nextScenario skips them), stages are marked
 *    skipped and the stage guards skip them again on re-entry. Without
 *    re-queueing, the relaunch would only re-run triage/publish and append
 *    duplicate findings (reviewer round-2 FAIL 2). This reset:
 *      - archives the published partial report (never destroyed) and clears
 *        the entry guards: session.report (qa/sqa), founder.finalizedAt;
 *      - re-queues ONLY the budget-closed remainder: scenarios whose reason
 *        is the budget close-out message go back to 'pending' with a
 *        continuation marker (the engine's own recoverInterrupted semantics
 *        for interrupted work); stages skipped by budget go back to 'pending'
 *        so the stage guards run them again. User-stopped and errored
 *        outcomes are NEVER reopened — a stopped run stays stopped.
 */
const BUDGET_CLOSEOUT = 'run time budget ended';
const BUDGET_STAGE_DETAIL = /[Bb]udget/;

export function openContinuationSlice(session) {
	if (!session || typeof session !== 'object') return session;
	const needsSlice = session.report !== undefined || session.founder?.finalizedAt;
	if (!needsSlice) return session;
	// 1. Entry guards — in place, same object identity.
	let archived = false;
	if (session.hybrid && session.report !== undefined) {
		session.hybrid.archivedReport = session.report;
		archived = true;
	} else if (session.sqa && session.report !== undefined) {
		session.sqa.archivedReport = session.report;
		archived = true;
	} else if (session.founder && session.report !== undefined) {
		session.founder.archivedReport = session.report;
		archived = true;
	}
	// Unknown engine shape with a report: archive on the session itself —
	// never destroy a published report.
	if (!archived && session.report !== undefined) session.archivedReport = session.report;
	delete session.report;
	if (session.founder?.finalizedAt) {
		session.founder.archivedReport = session.founder.report;
		delete session.founder.finalizedAt;
	}
	// 2. Re-queue the budget-closed remainder.
	const requeued = requeueBudgetClosed(session.hybrid?.plan) + requeueBudgetClosed(session.sqa?.plan);
	reopenBudgetSkippedStages(session.hybrid?.phases, session.hybrid?.limitations, { notReached: false });
	reopenBudgetSkippedStages(session.sqa?.phases, session.sqa?.limitations, { notReached: true });
	reopenBudgetSkippedStages(session.founder?.phases, session.founder?.limitations, { notReached: true });
	// DAE F13 round-4 (reviewer FAIL 1): QA's execute stage is marked DONE
	// when the budget expires MID-LOOP (the loop breaks, the stage body
	// returns its summary) — the stage guard then blocks the re-queued
	// scenarios on relaunch, so the continuation only re-ran triage/publish.
	// Reopen execute when (and only when) the slice re-queued scenarios into
	// it — nextScenario() picks them up and the loop runs the remainder.
	if (requeued > 0 && session.hybrid?.phases?.execute?.status === 'done') {
		session.hybrid.phases.execute.status = 'pending';
	}
	// 3. Completion exit (reviewer round-3 FAIL: without this, every
	//    detected-truncated child burned all 3 continuations re-running the
	//    unguarded triage/publish tail — re-verifying candidates and
	//    re-publishing duplicate-marked findings). The engine close-out
	//    limitation that triggered this slice is resolved: the work it
	//    covered is re-queued above and will run on the relaunch. Marking
	//    the limitations consumed makes the NEXT truncation check speak
	//    only about what THIS relaunch leaves undone — the loop exits when
	//    a relaunch completes its slice within budget, and fires again only
	//    on a fresh, still-live time-budget limitation.
	consumeTimeBudgetLimitations(session.hybrid?.limitations);
	consumeTimeBudgetLimitations(session.sqa?.limitations);
	consumeTimeBudgetLimitations(session.founder?.limitations);
	return session;
}

/** Time-budget limitations that have been consumed by this continuation
 *  slice (their work is re-queued) — annotate, never delete: the run's
 *  honest history keeps the truncation record. */
function consumeTimeBudgetLimitations(limitations) {
	if (!Array.isArray(limitations)) return;
	for (const item of limitations) {
		if (item && isTimeBudgetLimitation(item.message) && !item.consumedByContinuation) item.consumedByContinuation = true;
	}
}

/** Scenarios closed out with the budget message go back to pending.
 *  Returns the number re-queued (0 when the plan shape is unknown). */
function requeueBudgetClosed(plan) {
	const scenarios = plan?.scenarios;
	if (!Array.isArray(scenarios)) return 0;
	let count = 0;
	for (const scenario of scenarios) {
		if (scenario?.state === 'not_executed' && typeof scenario.reason === 'string' && scenario.reason.toLowerCase().includes(BUDGET_CLOSEOUT)) {
			scenario.state = 'pending';
			scenario.reason = undefined;
			scenario.continuation = (scenario.continuation ?? 0) + 1;
			count++;
		}
	}
	return count;
}

/** Stage entries skipped because of budget go back to pending; a bare
 *  { status: 'skipped', detail } without a budget detail stays closed.
 *
 * DAE F13 round-4 (reviewer FAIL 2): SQA/Founder mark unrun stages
 * 'skipped' with detail 'Not reached' — the close-out always writes that
 * detail regardless of WHY the stage was missed. The relaunch then blocks
 * them again (the stage guard skips 'skipped'), so those modes never
 * resumed ANY work. When the run's limitations carry a live time-budget
 * marker (the truncation detector's evidence — the same sessionTruncatedByBudget
 * shape), a 'Not reached' stage is budget-truncated work: reopen it so the
 * relaunch actually runs it. User-stopped runs never carry a live
 * time-budget marker (the engines gate the marker on !stopped()), so they
 * are never reopened by this rule. QA does not use 'Not reached' semantics
 * for budget truncation (its remainder re-queue path covers it), so
 * options.notReached is false for the hybrid engine shape. */
function reopenBudgetSkippedStages(phases, limitations, { notReached = false } = {}) {
	if (!phases || typeof phases !== 'object') return 0;
	const hasLiveTimeBudgetLimitation = Array.isArray(limitations)
		&& limitations.some(item => !item?.consumedByContinuation && isTimeBudgetLimitation(item?.message));
	let count = 0;
	for (const [id, phase] of Object.entries(phases)) {
		if (phase?.status === 'skipped' && String(phase.detail ?? '').match(BUDGET_STAGE_DETAIL)) {
			phase.status = 'pending';
			count++;
		} else if (notReached && hasLiveTimeBudgetLimitation && phase?.status === 'skipped' && String(phase.detail ?? '').trim() === 'Not reached') {
			phase.status = 'pending';
			count++;
		}
	}
	return count;
}

/**
 * DAE F13 round-4 (reviewer FAIL 1, duplicate findings): continuation
 * relaunches re-enter triage over the ACCUMULATED candidate list, so
 * candidates already published by the truncated slice re-verify and
 * re-publish with FRESH UUIDs — duplicate findings in the same run.
 *
 * The QA publish loop skips any candidate whose fingerprint was already
 * published on this session (fingerprint is the Phase 11 B structural key);
 * fingerprint-less legacy candidates fall back to a structural
 * title+selector+url match. `findings` is the session's already-published
 * list (session.findings — may be null/undefined).
 */
export function alreadyPublished(item, findings) {
	if (!item || typeof item !== 'object') return false;
	const published = Array.isArray(findings) ? findings : [];
	if (item.fingerprint) return published.some(f => f?.fingerprint === item.fingerprint);
	return published.some(f => f?.title === item.title && f?.selector === item.selector && f?.url === item.url);
}

/**
 * DAE F13 Phase 4: bounded continuation plan for a truncated child.
 * Relaunches the SAME session (the engines resume from state.elapsedMs with
 * remaining-budget math — no re-crawl of done stages) through the same
 * launcher, at most `maxContinuations` times. Deterministic and pure: the
 * controller drives the actual relaunch; this decides whether/when to.
 *
 * Returns { continues: boolean, budgetMs } — the continuation budget is the
 * SAME allocation (the resume path subtracts already-elapsed time; a longer
 * continuation would exceed the execution target silently, which the
 * honest-budget rule forbids).
 */
export function continuationDecision({ truncated, continuation, attempt = 1, maxContinuations = MAX_CONTINUATIONS, budgetMs }) {
	const attemptNumber = Number.isFinite(Number(attempt)) && attempt >= 1 ? Math.floor(attempt) : 1;
	return {
		continues: Boolean(truncated && continuation && attemptNumber <= maxContinuations),
		budgetMs: Number.isFinite(Number(budgetMs)) ? Math.round(budgetMs) : null
	};
}

/** Continuation retries per child — bounded so a wedged site cannot loop. */
export const MAX_CONTINUATIONS = 3;

/**
 * Truncation ordering for budget-cut coverage: when a run must stop early,
 * keep the pages crawlLoop (DAE F5) already values highest — auth and forms
 * journeys first, homepage/business next, api-health, then the rest.
 *
 * Returns the SAME urls in priority order (highest first, stable for ties).
 * Reuses PRIORITY_BUCKETS so the scheduler and the crawl loop can never
 * disagree about what matters.
 */
export function truncationOrder(urls = []) {
	if (!Array.isArray(urls) || urls.length <= 1) return [...(urls ?? [])];
	const scored = urls.map((url, index) => {
		const pathname = (() => { try { return new URL(String(url), 'http://budget.invalid').pathname; } catch { return String(url); } })();
		const { bucket, weight } = pagePriority(pathname);
		return { url, bucket, weight, index };
	});
	scored.sort((a, b) => (b.weight - a.weight) || (a.index - b.index));
	return scored.map(entry => entry.url);
}
