# PROMPT C — Phase 3: Root-Cause Analysis & Cross-Module Investigation (ticket #22998)

Branch: MANOJ @ 1d9e3df. Analysis areas A–I per the program brief. Every conclusion below is
backed by a named experiment; nothing is inferred from temporal proximity alone.

---

## DOMC-001 / DOMC-005 — full-file test-run cancellations

### Area B (test-runner boundary) — ROOT CAUSE CONFIRMED BY CONTROLLED EXPERIMENT

The two "hangs" are **not application defects**. Reproduction matrix (all runs in /tmp,
deleted afterwards):

| Experiment | Shape | Result |
|---|---|---|
| 1 trivial test sleeping 320 s | plain timeout 400 harness cap | **PASS** (320 s) — a single long test is fine |
| 3 trivial tests × 180 s each (540 s total) | no app code, no browser, no CDP | **EXACT full-file failure**: `✖ file (399901 ms) — 'Promise resolution is still pending but the event loop has already resolved'`, `cancelled 1` |
| unref'd-timer idle promise, alone | 25 s idle | PASS — not a cancellation trigger by itself |

Experiment 2 is decisive: three `setTimeout` sleeps with **zero application code** produce
the byte-identical failure signature (file-level error at the harness cap, one test
cancelled, all others pass). The mechanism: `node --test` v24 tears the whole test file
down when cumulative file duration hits the harness cap (`timeout`/default 300 s used in
our battery). The cancelled test is merely the one in flight when the cap fires; it is
**not** the slowest or failing test. Every engine/adaptive test passes individually
(9/9 and 12/12 in C2), every run ends `status: done`, and CDP session logs show complete
cleanup (`session.manager-closed`, `browser.disconnected`) on every path.

**Conclusion:** runner-boundary timeout budget vs multi-minute aggregate honest runtimes
(engine 15.8 min, adaptive 22 min). The engine is exonerated. This is the same class of
issue as the pre-existing documented convention: these files were already executed
per-pattern in B8. Root-cause status: **Confirmed, Environment/Runner-Dependent.**

### Area I (evidence/reporting)
No misreported evidence: no test was marked failed; the cancelled state is visible in
output. No suppression, no disabled tests.

## DOMC-002 — bugFilingDup ~383 s single-test duration

### CORRECTED root cause after deeper CDP timestamp analysis (C5 verification)

The initial attribution to GC polling was **partially wrong** and is corrected here, per the
program's no-hidden-failures rule. Measured timeline (run `/tmp/dup3.log`, real Chromium):

| Segment | Duration | Evidence |
|---|---|---|
| browser launch → run 1 close (one full engine run) | **188 s** | health.status 'browser launched' 17:30:05 → 'browser closing' 17:33:13 |
| run 2 (second full engine run) | **187 s** | 17:33:13 → 17:36:20 |
| memory executor GC block, run 1 | **0.72 s** | 14 CDP commands 17:33:12.271→.994, 'memory executor done' cleanup |
| launch → first CDP session | **~125 s** | first cdp.session.creating at 17:32:12 |

The test duration (~376–383 s) is therefore **two full engine runs back-to-back (~187 s each)**
— the test structurally performs two complete `runQaEngine` invocations by design (fingerprint
discovery run + duplicate-guard run). The GC polling (the original DOMC-002 suspect) was
measured at only ~1 s in this run and is NOT the dominant cost; the dominant cost is the
engine's honest full-run wall time, which is largely **silent** (no log lines) observe-stage
work: first page open + settle + feature inspection + overlay dismissal + crawl + executors.
No deadlock, no leak — teardown is clean on every run (`memory executor done`, sessions
detached, `browser.disconnected`, browser closed).

**DOMC-002 status: Reproduced as SLOW; dominant cause = 2× full engine runs (by design);
contributing cause (now fixed): unbounded-worst-case CDP GC timeouts.**

### Fix applied (smallest safe fix, C5)

`server/qa/executors.js` memory executor:
- per-command CDP `timeoutMs` 4500 → **1200 ms** (fail-soft, as before);
- a **25 s wall-clock sampling deadline** joins `timeLeft(ctx)` in the loop condition;
- honest evidence line when fewer than 7 samples are taken
  (`Sampling stopped after N of 7 cycles … (DOMC-002 bounding)`).

The fix is real but its effect on THIS test is small (~1 s of 376 s) — recorded honestly.
The earlier belief that GC polling dominated the 383 s is corrected: it did not; the two
back-to-back full runs do. Worst-case protection is still worth having: before the fix, a
slow-GC page could stretch the executor to 58.5 s+; now it cannot.

### Area F/D (backend + browser/CDP connectivity) — original analysis

> SUPERSEDED by the corrected analysis above: the 4 500 ms worst case was real (58.5 s
> possible per page) but never actually materialized in the observed runs — measured GC
> blocks were ~1 s. The 383 s test is two full engine runs by design. The fix is retained
> as bounded-worst-case protection, with an honest statement of its small measured effect.

The cost driver is **CDP GC/heap polling in the memory executor** —
`server/qa/executors.js:258-267`:

```js
const sample = async () => {
  await cdp.sendCommand(page, 'HeapProfiler.collectGarbage', {}, { timeoutMs: 4500 }).catch(() => {});
  return (await cdp.sendCommand(page, 'Runtime.getHeapUsage', {}, { timeoutMs: 4500 }).catch(() => ({ usedSize: 0 }))).usedSize;
};
... 7 samples (initial + 6 iterations), each with 2 round-trips
```

Worst-case arithmetic: 14 round-trips × 4 500 ms = **58.5 s per page**, and the loop
repeats `ctx.browser.goto(page, url, log, { quietMs: 300 })` reloads + `click({timeout:1500})`
×6, plus evidence collection. Teardown is verified healthy (sessions detached, browser
closed, no leak, no deadlock) — C1/C2 logs. **Root cause: performance defect —
unbounded-worst-case polling with slow GC on fixture pages.** Not a stability defect.
Smallest safe fix candidate for C5: lower `timeoutMs` / add inter-sample budget cap via
`timeLeft(ctx)` — already partially present; the 4 500 ms timeout dominates. Status:
**Confirmed.**

### DOMC-003 — A5 engine-level retry (no production caller)

### Area A (module integration)
Verified by inspection + phaseB5 evidence: orchestrator retry path exists and is tested
(DOM-E2E-025/027); the QA engine never invokes it. No user-visible failure — a capability
gap, correctly surfaced as a limitation rather than hidden. Status: **Confirmed (gap).**

## DOMC-007 — pixel secret scan

### Area H (evidence/reporting)
No exposure observed in any artifact; the missing piece is an OCR sweep of screenshot
pixels. Low priority, not a live failure. Status: **Not a live defect.**

## DOMC-004 / DOMC-006 — Firefox full-phase & soak

Verification gaps only (Areas B/F). No failure to analyze. Recorded as open items.

## Cross-module data-flow investigation (all areas)

- **A module integration:** Prompt A selection → matrixService → runRepository →
  orchestrator registry → engine bridges — verified end-to-end in phaseB2 E2E
  (real HTTP + real Chromium); migration 057 persisted; per-pattern module selection
  tests 21/21.
- **B browser/CDP connectivity:** browser.js lifecycle + cdp.js session manager logs
  show balanced create/detach on every run observed in C1/C2. The one `unref`'d
  frame-timer (browser.js:653) is the live-frame publisher interval — `stopFrames()`
  clears it in `close()`; not implicated in any observed failure.
- **C DOM inspection/snapshots:** 363 dom tests 0 fail; snapshot engine integrity
  verified in phaseB5/B6.
- **D CSS/accessibility:** 187 layout/a11y/security tests 0 fail (B8).
- **E functional/dynamic:** 509 dynamic+functional+runtime tests 0 fail (B8).
- **F network/runtime:** runtime diagnostics green; bugFiling slowness traced to
  executors.js GC polling (above).
- **G AI test generation:** scenario-generation review flows verified in S4 E2E
  (16-step real HTTP) + domTestGen security 16/16.
- **H backend/API/DB:** 155 postgres tests 0 fail; migrations 059/060 renumbering
  verified in #22994.
- **I evidence/reporting:** B7 security map + B9/B10 reports; no fabrication found;
  the one prior honesty bug (evidence-store) was fixed and re-verified in Prompt B.

## Priority classification (input to C4)

| Defect | Severity | Priority | Rationale |
|---|---|---|---|
| DOMC-002 GC polling duration | Medium | **High** | 383 s per test directly slows every full battery; smallest safe fix is bounded |
| DOMC-001/005 runner cap | Low | Medium | Runner/harness boundary, not app code; fix = per-file split or raised harness budget — needs care to not "disable failing tests" (they are not failing) |
| DOMC-003 retry caller | Low | Medium | Capability gap, no live failure |
| DOMC-007 pixel scan | Low | Low | Verification-layer gap |
| DOMC-004/006 | — | Low | Verification gaps, not defects |

No Critical defects exist. No High-severity application bugs exist. The only fix-worthy
application-code defect is DOMC-002's polling budget.
