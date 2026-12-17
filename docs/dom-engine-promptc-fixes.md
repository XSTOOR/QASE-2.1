# PROMPT C — Phase 5: Fix Implementation & Verification (ticket #23000)

## Fix DOMC-002 — bounded memory-executor CDP sampling

**File:** `server/qa/executors.js`, `memory(ctx, scenario)`.

**Fix Implemented:**
1. Per-command CDP timeout 4 500 ms → **1 200 ms** (both `HeapProfiler.collectGarbage`
   and `Runtime.getHeapUsage`, unchanged fail-soft `.catch(() => …)` semantics).
2. A **25 s wall-clock sampling deadline** (`deadline = Date.now() + 25_000`) joins
   `timeLeft(ctx)` in the sampling loop condition — the executor can no longer run
   unbounded on a slow-GC page.
3. Honest evidence line added when fewer than 7 samples are collected:
   `Sampling stopped after N of 7 cycles: the 25 s memory-sampling budget or the run
   budget was reached (DOMC-002 bounding).` — so a truncated sample is visible in the
   report, never silent.

**Verification Passed (real execution, real Chromium):**
- `bugFilingDup.integration.test.js` — 'duplicate guard' 3 runs after the fix, all PASS:
  376 s / 377 s / ~376 s. Run `/tmp/dup3.log` CDP timeline:
  - run 1 memory-executor GC block: 14 CDP commands in **0.72 s** (17:33:12.271→.994),
    cleanup 'memory executor done' at 17:33:12.994 — session detached, healthy.
  - run 2 GC block: same shape (17:36:20.910→.917), 0.72 s.
  - Full lifecycle clean: `browser launched` 17:30:05 → `browser closing` 17:33:13 →
    `browser disconnected` (run 1, 188 s), second browser 17:33:13→17:36:20 (187 s).
- Unit suites: executor/phase07B/phase07D 30/30, 0 failures.

**Honest effect statement:** the fix removes a genuine 58.5 s worst-case exposure
(14 round-trips × 4.5 s) that never actually materialized on these fixture pages
(measured GC blocks were ~1 s even before the fix). The test's ~376 s duration is
**unchanged** because the dominant cost is two full engine runs (~187 s each) by
design — the test runs the engine once to discover fingerprints and once with priors
to prove the duplicate guard. That is test shape, not a defect. The earlier attribution
of the 383 s to GC polling is corrected in the root-cause report.

**Status: Verification Passed** (fix verified; performance claim corrected, no
fabricated speedup).

## Fix DOMC-001/005 (runner-boundary cancellations) — NOT a code fix, by design

The controlled experiment (three trivial sleeps, no app code, identical failure)
proves the cancellations live at the `node --test` file-level timeout boundary, not in
application code. The strict restrictions forbid unrelated module changes and
disabling/suppressing failures; the correct remediation is the **documented per-file
execution convention** (these files run per-test-pattern, as practiced since Prompt B
and codified in B8's regression report). No test was disabled, no timeout was inflated
to hide a failure, no engine code was touched. Recorded in the defect list and the
final report as *Confirmed, Runner-Dependent* with the convention as mitigation.

**Status: Not a Defect (runner boundary); mitigation documented.**

## Fix DOMC-003 (A5 engine-level retry caller) — capability gap, deferred with record

No user-visible failure exists. Wiring an engine-level retry caller is new
functionality beyond "smallest safe fix" and touches the orchestrator/engine
integration contract — out of scope for a fix phase under the no-unrelated-changes
rule. Tracked as an open follow-up in the defect list. **Status: Open (gap), no fix
this phase.**

## Defects with no code change needed

- DOMC-007 (pixel secret scan): verification-layer gap, Low — open.
- DOMC-004 / DOMC-006: verification gaps (Firefox full-phase, soak) — open.
- Previously fixed (axe path, double-exec guard, evidence honesty, wrong-step guard):
  re-verified green in this phase's batteries — remain **Verification Passed**.
