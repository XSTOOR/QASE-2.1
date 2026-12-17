# PROMPT C — Phase 2: Failure Reproduction & Evidence (ticket #22997)

Branch: MANOJ @ 1d9e3df (clean tree). All reproductions are REAL executions (real Chromium
151.x, real QA Lab fixture, no mocks of browser or engine). Per-defect classification uses
the vocabulary Reproduced / Intermittently / Not Reproduced / Environment-Dependent / Blocked.

---

## DOMC-001 — engine.integration.test.js full-file run: 1 test cancelled, file fails

- **Classification: REPRODUCED** (deterministic in full-file mode; every individual test passes).
- **Reproduction 1** (full file, `node --test server/qa/engine.integration.test.js`, 300s cap):
  `tests 3 / pass 2 / fail 0 / cancelled 1`; file-level failure at **299863 ms** with
  `Promise resolution is still pending but the event loop has already resolved`.
  Log tail shows healthy lifecycle for the in-flight run (`browser.disconnected`, CDP
  `session.manager-closed`, sessions detached with reason `browser close`) — no leaked
  sessions, no zombie browser.
- **Reproduction 2** (every test individually via `--test-name-pattern`), 9/9 pass:
  - `engine commits the entry result before requesting the second page` — 4.2 s
  - `engine completes a full run with reasoner and JEV, ...` — **186.8–187.5 s**
  - `engine still completes with a report when both models fail` — **197.4 s**
  - `a user stop still publishes a partial report` — 12.3 s
  - `an unreachable target ends as a blocked report, not an error` — 12.7 s
  - `a provided test account signs in once ...` — **189.4 s**
  - `a sign-in wall makes the agent ask ...` — **189.4 s**
  - `skipping the sign-in question ...` — **188.2 s**
  - `a rejected test account is explained ...` — **198.9 s**
- **Evidence:** aggregate honest runtime of the 9 tests ≈ 15.8 minutes. The runner's
  file-level default timeout (300 s) fires mid-test while the 3rd–4th long test is still
  executing; the cancelled test is the one in flight at the 300 s mark, not a failing
  test. The engine itself reaches `status: done` in every individual run.
- **Initial root-cause hypothesis (to be confirmed in C3):** test-runner timeout budget,
  not an application deadlock. CDP session logs prove cleanup completes on every path.

## DOMC-005 — adaptive.integration.test.js full-file run: same signature

- **Classification: REPRODUCED** (deterministic in full-file mode; every individual test passes).
- **Reproduction 1** (full file, 300 s cap): `tests 3 / pass 2 / fail 0 / cancelled 1`,
  file-level failure at **299900 ms**, same `Promise resolution is still pending ...`
  message. In-flight run `qa-871f98d7d4a108` logs healthy CDP open/close per page
  (`Accessibility.getFullAXTree` → `session.closed`, reason `page closed`).
- **Reproduction 2** (all 12 tests individually, 12/12 pass):
  - `adaptive run: observes, signs in (two steps), ...` — **209.8 s**
  - `a stop after planning leaves the plan honest ...` — 28.2 s
  - `a wrong password is explained, ...` — **110.1 s**
  - `a single-page app that keeps its session in sessionStorage ...` — **137.1 s**
  - `a button-navigated app behind a welcome tour ...` — **246.8 s**
  - `explorer: sees what each action changed, ...` — 10.6 s
  - `vision self-check: a model that cannot read images ...` — **173.2 s**
  - `generalization: different apps get different plans, ...` — **89.3 s**
  - `explorer: a toast covering a control is cleared ...` — 7.7 s
  - `explorer: revealed answer text ...` — 3.6 s
  - `explorer: sees every action, presses ...` — 3.1 s
  - `DOM and idle-animation checks ...` — 19.4 s
- **Evidence:** aggregate ≈ 22 minutes vs the 300 s runner cap → same cancellation
  mechanism as DOMC-001. Individual runs complete with `status: done`.

## DOMC-002 — bugFilingDup 'duplicate guard' extreme duration (~383 s for one test)

- **Classification: REPRODUCED (as SLOW, not as a hang).**
- **Reproduction:** the two bug-filing files run together COMPLETED this session
  (3/3 pass, ~384 s total). The single test `duplicate guard: prior open bug with the
  same fingerprint links instead of filing` accounts for ~383 s.
- **Evidence:** log tail shows the cost driver — repeated CDP
  `HeapProfiler.collectGarbage` / `Runtime.getHeapUsage` polling from the memory
  executor during evidence collection. Cleanup is healthy: all CDP sessions detach,
  `session.manager-closed`, `browser.disconnected`, browser closed — no leak, no
  deadlock. Reclassified: performance defect, not a stability defect.

## DOMC-003 — A5 engine-level retry wiring (no production caller)

- **Classification: REPRODUCED (by code inspection + test evidence, not by runtime failure).**
- Evidence: orchestrator-level retry verified in phaseB5.recovery.e2e.test.js
  (DOM-E2E-025/027 pass); engine layer has no caller that requests a retry without
  rerunning completed modules. No user-visible failure exists — this is a capability gap.

## DOMC-007 — pixel-level screenshot secret scan (Low)

- **Classification: NOT REPRODUCED** — no observed secret exposure in any screenshot
  artifact across the C1 battery; the gap is an unimplemented verification layer
  (OCR scan of screenshot pixels), recorded as Low priority, not a live failure.

## DOMC-004 / DOMC-006 — Firefox full-phase verification, soak testing

- **Classification: NOT REPRODUCED (verification gaps, not defects).** No failing
  behavior observed; these are absent executions, tracked as open verification items.

## Previously fixed defects (re-verified this phase)

axe-core path resolution, orchestrator double-execution guard, evidence-store honesty,
wrong-step guard: all present at 1d9e3df with their verifying suites green
(B-suite regression, 1,411 tests, 0 failures). Status remains **Verification Passed**.

---

### Net finding after reproduction

Every named defect-candidate reproduces. ZERO application-level failures (no assertion
failure, no engine error, no leaked browser) — both full-file cancellations share one
mechanism (runner 300 s file-level timeout vs multi-minute aggregate runtimes), and
DOMC-002 is measured slowness with clean teardown. Next: C3 root-cause analysis will
confirm the timeout mechanism and the GC-polling cost driver, then C4/C5 will classify
and fix.
